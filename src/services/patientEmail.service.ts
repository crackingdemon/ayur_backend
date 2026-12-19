import type { RequestContext } from '../auth/context';
import type { TenantTx } from '../lib/tenantDb';
import { audit, diffFields } from '../lib/audit';
import { BadRequestError, ConflictError, NotFoundError } from '../lib/errors';
import { mailAvailableFor, mailSettings } from '../lib/mail';
import { clockTime, renderAppointmentEmail, renderTestEmail, type AppointmentEmailKind } from './emailContent';
import { kickMailWorker, sendQueuedNow } from './mailWorker';
import { loadVisit } from './visit.rules';

/**
 * Appointment emails to patients, and online-consultation meeting links.
 *
 * Who gets what:
 *  - A confirmation is queued when an appointment is booked with "email the patient" on.
 *  - After that, every change the patient should know about (new time, cancelled, back on,
 *    new Vaidya, online/in person) is emailed automatically: patients only hear about
 *    appointments they were told about.
 *  - Nothing is sent unless the server has email set up for the clinic (MAIL_ORG_IDS) and
 *    the clinic has patient emails switched on.
 * Rows are written inside the caller's transaction, so an email exists only if the change
 * it describes was saved; the mail worker sends them after commit.
 */

export type EmailOutcome =
  | { status: 'queued'; id: string; to: string }
  /** The server does not email this clinic's patients. */
  | { status: 'unavailable' }
  /** The clinic has patient emails switched off. */
  | { status: 'off' }
  /** The patient has no email address. */
  | { status: 'no-email' }
  /** Booked without emailing the patient, so changes are not emailed either. */
  | { status: 'not-requested' }
  /** The appointment is already over. */
  | { status: 'past' };

interface ClinicEmail {
  name: string;
  emailPatients: boolean;
  meetingLink: string | null;
}

/** The clinic's own row, read through the caller's membership (Organization is not clinic-scoped). */
async function clinicEmail(ctx: RequestContext, db: TenantTx): Promise<ClinicEmail> {
  const member = await db.organizationMember.findUnique({
    where: { userId_organizationId: { userId: ctx.userId, organizationId: ctx.organizationId } },
    select: { organization: { select: { name: true, emailPatients: true, meetingLink: true } } },
  });
  if (!member) throw new NotFoundError('Clinic');
  return member.organization;
}

/** The video room of a Vaidya's online consultations: their own, else the clinic's. */
export function effectiveMeetingLink(doctorLink: string | null | undefined, clinicLink: string | null | undefined): string | null {
  return doctorLink || clinicLink || null;
}

export async function queueAppointmentEmail(
  ctx: RequestContext,
  tx: TenantTx,
  visitId: string,
  kind: AppointmentEmailKind,
  opts: { requested?: boolean; previousStart?: Date } = {},
): Promise<EmailOutcome> {
  if (!mailAvailableFor(ctx.organizationId)) return { status: 'unavailable' };
  const clinic = await clinicEmail(ctx, tx);
  if (!clinic.emailPatients) return { status: 'off' };

  const visit = await tx.visit.findUnique({
    where: { id: visitId },
    select: {
      id: true,
      date: true,
      duration: true,
      doctor: true,
      isOnline: true,
      patient: { select: { name: true, patientCode: true, email: true } },
      facility: { select: { name: true, address: true, phone: true } },
      doctorMember: { select: { meetingLink: true } },
    },
  });
  if (!visit) throw new NotFoundError('Visit');
  const to = visit.patient.email?.trim().toLowerCase();
  if (!to) return { status: 'no-email' };

  const earlier = await tx.emailOutbox.count({ where: { visitId } });
  if (!opts.requested && earlier === 0) return { status: 'not-requested' };

  const end = new Date(visit.date.getTime() + visit.duration * 60_000);
  if (end.getTime() <= Date.now()) return { status: 'past' };

  // A newer email about the same appointment replaces one that has not gone out yet.
  await tx.emailOutbox.updateMany({ where: { visitId, status: 'Pending' }, data: { status: 'Superseded' } });

  const settings = mailSettings();
  const content = renderAppointmentEmail({
    kind,
    clinicName: clinic.name,
    branch: visit.facility,
    patient: { name: visit.patient.name, patientCode: visit.patient.patientCode },
    doctorName: visit.doctor,
    start: visit.date,
    durationMinutes: visit.duration,
    timeZone: ctx.timezone,
    isOnline: visit.isOnline,
    meetingLink: effectiveMeetingLink(visit.doctorMember?.meetingLink, clinic.meetingLink),
    replyTo: settings.replyTo ?? null,
    previousStart: opts.previousStart,
    visitId,
    sequence: earlier,
  });

  const row = await tx.emailOutbox.create({
    data: {
      organizationId: ctx.organizationId,
      visitId,
      kind: `appointment.${kind}`,
      toEmail: to,
      toName: visit.patient.name,
      cc: settings.cc.filter((c) => c !== to),
      replyTo: settings.replyTo ?? null,
      fromName: settings.fromName ?? clinic.name,
      subject: content.subject,
      html: content.html,
      text: content.text,
      ics: content.ics,
      nextAttemptAt: new Date(),
      expiresAt: end,
      createdById: ctx.userId,
    },
    select: { id: true },
  });
  return { status: 'queued', id: row.id, to };
}

/** Sends after the caller's transaction has committed. */
export function afterCommit(outcome: EmailOutcome | undefined): void {
  if (outcome?.status === 'queued') kickMailWorker();
}

/**
 * Online consultations of one clinic share its meeting link (unless a Vaidya has their own),
 * so two of them on the same link must not overlap. Bookings that take a link queue on one
 * lock per clinic, so two desks cannot take the same room for the same time.
 */
export async function assertMeetingLinkFree(
  ctx: RequestContext,
  tx: TenantTx,
  input: { visitId?: string; doctorId: string | null; start: Date; durationMinutes: number; allowShared?: boolean },
): Promise<void> {
  if (input.allowShared) return;
  const clinic = await clinicEmail(ctx, tx);
  const doctor = input.doctorId
    ? await tx.organizationMember.findUnique({
        where: { userId_organizationId: { userId: input.doctorId, organizationId: ctx.organizationId } },
        select: { meetingLink: true },
      })
    : null;
  const link = effectiveMeetingLink(doctor?.meetingLink, clinic.meetingLink);
  if (!link) return;

  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`meeting-link:${ctx.organizationId}`}))`;
  const start = input.start.getTime();
  const end = start + input.durationMinutes * 60_000;
  const nearby = await tx.visit.findMany({
    where: {
      isOnline: true,
      status: { not: 'Cancelled' },
      ...(input.visitId ? { id: { not: input.visitId } } : {}),
      date: { lt: new Date(end), gt: new Date(start - 24 * 3_600_000) },
    },
    select: { id: true, date: true, duration: true, doctor: true, doctorMember: { select: { meetingLink: true } } },
    orderBy: { date: 'asc' },
  });
  const clashes = nearby.filter(
    (v) => v.date.getTime() + v.duration * 60_000 > start && effectiveMeetingLink(v.doctorMember?.meetingLink, clinic.meetingLink) === link,
  );
  if (clashes.length === 0) return;

  const first = clashes[0];
  const firstEnd = new Date(first.date.getTime() + first.duration * 60_000);
  throw new ConflictError(
    `The meeting link is already taken then: ${first.doctor} has an online consultation ${clockTime(first.date, ctx.timezone)}–${clockTime(firstEnd, ctx.timezone)}. ` +
      'Pick another time, or give each Vaidya their own meeting link (Settings → Staff).',
    'MEETING_LINK_BUSY',
    {
      canConfirm: true,
      conflicts: clashes.map((c) => ({ id: c.id, date: c.date, duration: c.duration, doctor: c.doctor })),
    },
  );
}

// ── Appointment email history and resend ─────────────────────────────────────

const historySelect = {
  id: true,
  kind: true,
  toEmail: true,
  cc: true,
  subject: true,
  status: true,
  attempts: true,
  lastError: true,
  createdAt: true,
  sentAt: true,
} as const;

export async function listVisitEmails(ctx: RequestContext, visitId: string) {
  await loadVisit(ctx, ctx.db, visitId);
  return ctx.db.emailOutbox.findMany({ where: { visitId }, orderBy: { createdAt: 'desc' }, take: 50, select: historySelect });
}

const NOT_QUEUED: Record<Exclude<EmailOutcome['status'], 'queued'>, [string, string]> = {
  unavailable: ['Email is not set up for this clinic.', 'EMAIL_UNAVAILABLE'],
  off: ['Patient emails are switched off. Turn them on in Settings → Patient emails.', 'EMAIL_OFF'],
  'no-email': ['This patient has no email address. Add it on their profile first.', 'PATIENT_NO_EMAIL'],
  'not-requested': ['Nothing to send.', 'EMAIL_NOT_REQUESTED'],
  past: ['This appointment is already over.', 'APPOINTMENT_OVER'],
};

/** Send the patient the current details again (or the cancellation, for a cancelled one). */
export async function resendVisitEmail(ctx: RequestContext, visitId: string) {
  const outcome = await ctx.db.$transaction(async (tx) => {
    const visit = await loadVisit(ctx, tx, visitId);
    if (visit.status === 'Completed') throw new BadRequestError('This visit is already completed.', 'APPOINTMENT_OVER');
    const kind: AppointmentEmailKind = visit.status === 'Cancelled' ? 'cancelled' : 'confirmed';
    const result = await queueAppointmentEmail(ctx, tx, visitId, kind, { requested: true });
    if (result.status !== 'queued') {
      const [msg, code] = NOT_QUEUED[result.status];
      throw new BadRequestError(msg, code);
    }
    await audit(ctx, { action: 'appointment.email', entityType: 'Visit', entityId: visitId, facilityId: visit.facilityId, metadata: { kind, to: result.to } }, tx);
    return result;
  });
  afterCommit(outcome);
  return outcome;
}

// ── Clinic settings ──────────────────────────────────────────────────────────

export async function getEmailSettings(ctx: RequestContext) {
  const clinic = await clinicEmail(ctx, ctx.db);
  const available = mailAvailableFor(ctx.organizationId);
  const s = mailSettings();
  return {
    /** The server can email this clinic's patients. */
    available,
    /** Patient emails are on (available and switched on). */
    enabled: available && clinic.emailPatients,
    switchedOn: clinic.emailPatients,
    meetingLink: clinic.meetingLink,
    sender: available && s.from ? { address: s.from, name: s.fromName ?? clinic.name } : null,
    replyTo: available ? s.replyTo ?? null : null,
    cc: available ? s.cc : [],
  };
}

export async function updateEmailSettings(ctx: RequestContext, data: { emailPatients?: boolean; meetingLink?: string | null }) {
  if (data.emailPatients && !mailAvailableFor(ctx.organizationId)) {
    throw new BadRequestError('Email is not set up for this clinic on the server.', 'EMAIL_UNAVAILABLE');
  }
  await ctx.db.$transaction(async (tx) => {
    const before = await clinicEmail(ctx, tx);
    // Through the member relation, so the write is pinned to this clinic.
    await tx.organizationMember.update({
      where: { userId_organizationId: { userId: ctx.userId, organizationId: ctx.organizationId } },
      data: { organization: { update: data } },
    });
    await audit(
      ctx,
      {
        action: 'organization.patient-emails',
        entityType: 'Organization',
        entityId: ctx.organizationId,
        changes: diffFields(before as unknown as Record<string, unknown>, data as Record<string, unknown>, ['emailPatients', 'meetingLink']),
      },
      tx,
    );
  });
  return getEmailSettings(ctx);
}

const TESTS_PER_HOUR = 10;

/** Sends a test email now and reports what happened. */
export async function sendTestEmail(ctx: RequestContext, to?: string) {
  if (!mailAvailableFor(ctx.organizationId)) throw new BadRequestError('Email is not set up for this clinic on the server.', 'EMAIL_UNAVAILABLE');
  const user = await ctx.db.organizationMember.findUnique({
    where: { userId_organizationId: { userId: ctx.userId, organizationId: ctx.organizationId } },
    select: { user: { select: { email: true } } },
  });
  const address = (to ?? user?.user.email ?? '').trim().toLowerCase();
  if (!address) throw new BadRequestError('Enter an address to send the test to.', 'EMAIL_REQUIRED');
  const lastHour = await ctx.db.emailOutbox.count({ where: { kind: 'test', createdAt: { gte: new Date(Date.now() - 3_600_000) } } });
  if (lastHour >= TESTS_PER_HOUR) {
    throw new BadRequestError(`At most ${TESTS_PER_HOUR} test emails an hour. Please try again later.`, 'TOO_MANY_TEST_EMAILS');
  }

  const clinic = await clinicEmail(ctx, ctx.db);
  const s = mailSettings();
  const content = renderTestEmail({ clinicName: clinic.name, sentBy: ctx.userName, meetingLink: clinic.meetingLink, timeZone: ctx.timezone });
  const row = await ctx.db.$transaction(async (tx) => {
    const created = await tx.emailOutbox.create({
      data: {
        organizationId: ctx.organizationId,
        kind: 'test',
        toEmail: address,
        cc: s.cc.filter((c) => c !== address),
        replyTo: s.replyTo ?? null,
        fromName: s.fromName ?? clinic.name,
        subject: content.subject,
        html: content.html,
        text: content.text,
        ics: content.ics,
        nextAttemptAt: new Date(),
        createdById: ctx.userId,
      },
      select: { id: true },
    });
    await audit(ctx, { action: 'organization.test-email', entityType: 'Organization', entityId: ctx.organizationId, metadata: { to: address } }, tx);
    return created;
  });
  const result = await sendQueuedNow(row.id);
  return { id: result.id, to: result.toEmail, cc: result.cc, status: result.status, error: result.lastError };
}

/** The clinic's recent patient emails, newest first (Settings). */
export async function listRecentEmails(ctx: RequestContext, limit = 30) {
  return ctx.db.emailOutbox.findMany({
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: {
      ...historySelect,
      visitId: true,
      visit: { select: { date: true, patient: { select: { name: true, patientCode: true } } } },
    },
  });
}
