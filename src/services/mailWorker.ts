import type { EmailOutbox } from '@prisma/client';
import { env } from '../config/env';
import { prisma } from '../lib/prisma';
import { MailError, mailAvailableFor, mailSettings, mailTransport, type OutgoingMail } from '../lib/mail';
import { logger } from '../utils/logger';

/**
 * Sends the emails queued in EmailOutbox. System-level (all clinics), so it uses the base
 * client; it only ever sends rows that clinic code queued.
 *
 *  - A row is claimed with FOR UPDATE SKIP LOCKED, so two senders never take the same email.
 *  - A sender that dies mid-send leaves the row "Sending" with a lock that expires; the row is
 *    then retried (at-least-once: the patient may, rarely, get the same email twice).
 *  - Temporary failures retry with growing gaps (about 8 hours in all), then the row is Failed.
 *  - Nothing is sent after the appointment is over.
 *
 * All times in SQL are UTC wall-clock (the columns are timestamp without time zone, as Prisma
 * writes them), so the database session's time zone never matters.
 */

const BATCH = 10;
/** Minutes before each retry; after the last one the email is marked Failed. */
const RETRY_MINUTES = [1, 2, 5, 15, 30, 60, 120, 240];
const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;
const LOCK_MINUTES = 2;
const POLL_MS = 30_000;

let running: Promise<void> | null = null;
let rerun = false;
let timer: NodeJS.Timeout | null = null;
/** Send right after a change is saved (off in tests, which drain by hand). */
let autoSend = env.mail.worker;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Ask for a send soon (after the caller's transaction has committed). Cheap when nothing is due. */
export function kickMailWorker(): void {
  if (!autoSend || !mailTransport()) return;
  setImmediate(() => {
    drainMailOutbox().catch((err) => logger.error('Mail worker run failed', { error: message(err) }));
  });
}

/** Sends everything that is due. Calls during a run join it (and make it look once more). */
export function drainMailOutbox(): Promise<void> {
  if (running) {
    rerun = true;
    return running;
  }
  running = (async () => {
    try {
      do {
        rerun = false;
        await releaseStaleLocks();
        while ((await sendBatch()) === BATCH) {
          /* more are due */
        }
      } while (rerun);
    } finally {
      running = null;
    }
  })();
  return running;
}

async function releaseStaleLocks(): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "EmailOutbox" SET "status" = 'Pending', "lockedUntil" = NULL, "updatedAt" = (now() AT TIME ZONE 'UTC')
    WHERE "status" = 'Sending' AND "lockedUntil" < (now() AT TIME ZONE 'UTC')`;
}

/** Claims due rows (optionally one row by id) and returns their ids. */
async function claim(limit: number, id?: string): Promise<string[]> {
  const rows = id
    ? await prisma.$queryRaw<{ id: string }[]>`
        UPDATE "EmailOutbox"
        SET "status" = 'Sending', "attempts" = "attempts" + 1,
            "lockedUntil" = (now() AT TIME ZONE 'UTC') + make_interval(mins => ${LOCK_MINUTES}::int), "updatedAt" = (now() AT TIME ZONE 'UTC')
        WHERE "id" IN (
          SELECT "id" FROM "EmailOutbox" WHERE "id" = ${id} AND "status" = 'Pending'
          FOR UPDATE SKIP LOCKED)
        RETURNING "id"`
    : await prisma.$queryRaw<{ id: string }[]>`
        UPDATE "EmailOutbox"
        SET "status" = 'Sending', "attempts" = "attempts" + 1,
            "lockedUntil" = (now() AT TIME ZONE 'UTC') + make_interval(mins => ${LOCK_MINUTES}::int), "updatedAt" = (now() AT TIME ZONE 'UTC')
        WHERE "id" IN (
          SELECT "id" FROM "EmailOutbox"
          WHERE "status" = 'Pending' AND "nextAttemptAt" <= (now() AT TIME ZONE 'UTC')
          ORDER BY "nextAttemptAt"
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED)
        RETURNING "id"`;
  return rows.map((r) => r.id);
}

async function sendBatch(): Promise<number> {
  const ids = await claim(BATCH);
  if (ids.length === 0) return 0;
  const rows = await prisma.emailOutbox.findMany({ where: { id: { in: ids } } });
  for (const row of rows) await deliver(row);
  return ids.length;
}

async function deliver(row: EmailOutbox): Promise<void> {
  const transport = mailTransport();
  const settings = mailSettings();
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
    return fail(row, 'Not sent: the appointment was already over.');
  }
  if (!transport || !settings.from || !mailAvailableFor(row.organizationId)) {
    return fail(row, 'Not sent: email is not set up for this clinic on the server.');
  }

  const mail: OutgoingMail = {
    from: { address: settings.from, name: row.fromName },
    to: { address: row.toEmail, name: row.toName },
    cc: row.cc,
    replyTo: row.replyTo,
    subject: row.subject,
    html: row.html,
    text: row.text,
    reference: row.id,
  };
  const attachments = row.ics
    ? [{ name: row.kind === 'test' ? 'test-invite.ics' : 'invite.ics', mimeType: 'text/calendar', content: Buffer.from(row.ics, 'utf8').toString('base64') }]
    : undefined;

  let failure: unknown;
  try {
    const { ref } = await transport.send({ ...mail, attachments });
    return sent(row, ref, null);
  } catch (err) {
    failure = err;
  }

  // The calendar file may be what was refused; the appointment details matter more, so try without it.
  if (attachments && failure instanceof MailError && failure.permanent) {
    try {
      const { ref } = await transport.send(mail);
      return sent(row, ref, `Sent without the calendar file. ${failure.message}`);
    } catch (err) {
      failure = err;
      await prisma.emailOutbox.update({ where: { id: row.id }, data: { ics: null } });
    }
  }

  const permanent = failure instanceof MailError && failure.permanent;
  if (permanent || row.attempts >= MAX_ATTEMPTS) return fail(row, message(failure));
  const minutes = RETRY_MINUTES[row.attempts - 1] ?? RETRY_MINUTES[RETRY_MINUTES.length - 1];
  await prisma.$executeRaw`
    UPDATE "EmailOutbox"
    SET "status" = 'Pending', "lockedUntil" = NULL, "lastError" = ${message(failure).slice(0, 1000)},
        "nextAttemptAt" = (now() AT TIME ZONE 'UTC') + make_interval(mins => ${minutes}::int), "updatedAt" = (now() AT TIME ZONE 'UTC')
    WHERE "id" = ${row.id} AND "status" = 'Sending'`;
  logger.warn('Email not sent yet, will retry', { emailId: row.id, kind: row.kind, attempts: row.attempts, retryInMinutes: minutes, error: message(failure) });
}

async function sent(row: EmailOutbox, ref: string | undefined, note: string | null): Promise<void> {
  await prisma.emailOutbox.update({
    where: { id: row.id },
    data: { status: 'Sent', sentAt: new Date(), providerRef: ref ?? null, lastError: note ? note.slice(0, 1000) : null, lockedUntil: null },
  });
  logger.info('Email sent', { emailId: row.id, kind: row.kind, attempts: row.attempts, ...(note ? { note } : {}) });
}

async function fail(row: EmailOutbox, reason: string): Promise<void> {
  await prisma.emailOutbox.update({ where: { id: row.id }, data: { status: 'Failed', lastError: reason.slice(0, 1000), lockedUntil: null } });
  logger.warn('Email failed', { emailId: row.id, kind: row.kind, attempts: row.attempts, error: reason });
}

/**
 * Sends one queued email now and waits for the outcome (the "Send test email" button).
 * If the background sender has already taken it, waits for that send instead.
 */
export async function sendQueuedNow(id: string, waitMs = 30_000): Promise<EmailOutbox> {
  const [claimed] = await claim(1, id);
  if (claimed) {
    const row = await prisma.emailOutbox.findUniqueOrThrow({ where: { id } });
    await deliver(row);
  }
  const until = Date.now() + waitMs;
  for (;;) {
    const row = await prisma.emailOutbox.findUniqueOrThrow({ where: { id } });
    if ((row.status !== 'Pending' && row.status !== 'Sending') || Date.now() > until) return row;
    // A temporary failure is retried later by the background sender; report it now.
    if (row.status === 'Pending' && row.attempts > 0) return row;
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** Starts the background sender (index.ts). */
export function startMailWorker(): void {
  const available = Boolean(mailTransport() && mailSettings().from);
  logger.info(available ? 'Patient emails: on' : 'Patient emails: off (no ZEPTOMAIL_TOKEN/MAIL_FROM)', {
    clinics: mailSettings().orgIds.length,
    copies: mailSettings().cc.length,
  });
  if (!available || !env.mail.worker || timer) return;
  autoSend = true;
  timer = setInterval(() => kickMailWorker(), POLL_MS);
  timer.unref();
  kickMailWorker();
}

export function stopMailWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Tests only. */
export function setAutoSendForTests(on: boolean): void {
  autoSend = on;
}
