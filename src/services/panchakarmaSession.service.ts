import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/context';
import { canAccessFacility, facilityScope } from '../auth/context';
import type { TenantTx } from '../lib/tenantDb';
import { audit } from '../lib/audit';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../lib/errors';
import { addDays, isDateString, minutesToHHMM, todayInZone } from '../lib/time';
import {
  MAX_DAYS,
  MAX_SESSIONS_PER_DAY,
  dateOnly,
  loadTreatment,
  lock,
  resolveSessions,
  syncDayStatus,
  treatmentLock,
  type SessionSpec,
} from './panchakarma.service';

/**
 * Therapy sessions: the individual therapies of a course day (Abhyanga at 9:00
 * in Room 1 with Anitha, then Swedana, …).
 *
 *   Pending ──start──▶ InProgress ──▶ Completed
 *      │                    │
 *      └──────────▶ Missed ◀┘          (Completed / Missed can be undone → Pending)
 *
 * Scheduling (time, therapist, room) is allowed while the course is Planned or
 * Active; starting, finishing and recording only while it is Active. Every
 * change takes the course's advisory lock; scheduling additionally takes a
 * per-clinic, per-date lock, so two people booking the same therapist or room
 * for the same time are serialised and the second one sees the first booking.
 *
 * Clashes (therapist, assistant, room or patient already busy at that time) and
 * a therapist whose gender differs from the patient's are returned as warnings
 * (409 SCHEDULE_WARNING); the caller may book anyway with `force`, which is
 * recorded in the audit log.
 */

export const SESSION_STATUSES = ['Pending', 'InProgress', 'Completed', 'Missed'] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];
const OPEN = new Set<string>(['Pending', 'InProgress']);

const ALLOWED: Record<SessionStatus, readonly SessionStatus[]> = {
  Pending: ['InProgress', 'Completed', 'Missed'],
  InProgress: ['Completed', 'Missed', 'Pending'],
  Completed: ['Pending'],
  Missed: ['Pending'],
};

export interface ScheduleInput {
  startMinute?: number | null;
  durationMinutes?: number;
  therapistId?: string | null;
  assistantId?: string | null;
  roomId?: string | null;
  material?: string | null;
  /** Book even though there are clash / gender warnings. */
  force?: boolean;
}

export interface RecordInput {
  bpBefore?: string | null;
  bpAfter?: string | null;
  pulseBefore?: number | null;
  pulseAfter?: number | null;
  weightKg?: number | null;
  doseMl?: number | null;
  vegaCount?: number | null;
  observations?: string | null;
  reaction?: string | null;
}

const RECORD_FIELDS = ['bpBefore', 'bpAfter', 'pulseBefore', 'pulseAfter', 'weightKg', 'doseMl', 'vegaCount', 'observations', 'reaction'] as const;
const SCHEDULE_FIELDS = ['startMinute', 'durationMinutes', 'therapistId', 'assistantId', 'roomId'] as const;

type Treatment = Awaited<ReturnType<typeof loadTreatment>>;
type Session = Treatment['days'][number]['sessions'][number];

export interface ScheduleWarning {
  code: 'PATIENT_BUSY' | 'THERAPIST_BUSY' | 'ROOM_BUSY' | 'GENDER_MISMATCH';
  message: string;
}

const hhmm = (m: number) => minutesToHHMM(m);
const span = (start: number, duration: number) => `${hhmm(start)}–${hhmm(start + duration)}`;

/** Patients' gender is free text in older records ("M", "female", …). */
function normGender(g: string | null | undefined): 'Male' | 'Female' | null {
  if (!g) return null;
  if (/^m/i.test(g)) return 'Male';
  if (/^f/i.test(g)) return 'Female';
  return null;
}

function findSession(t: Treatment, sessionId: string) {
  for (const day of t.days) {
    const session = day.sessions.find((s) => s.id === sessionId);
    if (session) return { day, session };
  }
  throw new NotFoundError('Session');
}

function assertOpenCourse(t: Treatment, action: string) {
  if (t.status !== 'Planned' && t.status !== 'Active') {
    throw new ConflictError(`This treatment is ${t.status.toLowerCase()}; ${action}.`, 'TREATMENT_CLOSED');
  }
}

function assertActiveCourse(t: Treatment) {
  if (t.status === 'Planned') throw new ConflictError('Start the treatment before marking its sessions.', 'NOT_STARTED');
  assertOpenCourse(t, 'its sessions can no longer be changed');
}

const recordData = (input: RecordInput) => {
  const data: Record<string, unknown> = {};
  for (const f of RECORD_FIELDS) {
    const v = input[f];
    if (v === undefined) continue;
    data[f] = typeof v === 'string' ? v.trim() || null : v;
  }
  return data as Prisma.PanchakarmaSessionUncheckedUpdateManyInput;
};

const hasRecord = (s: Pick<Session, (typeof RECORD_FIELDS)[number]>) => RECORD_FIELDS.some((f) => s[f] !== null && s[f] !== undefined);

const sessionSnapshot = (s: Partial<Session> & { name: string }) => ({
  name: s.name,
  startMinute: s.startMinute ?? null,
  durationMinutes: s.durationMinutes ?? null,
  therapistId: s.therapistId ?? null,
  assistantId: s.assistantId ?? null,
  roomId: s.roomId ?? null,
  material: s.material ?? null,
});

// ─── Scheduling checks ──────────────────────────────────────────────────────

interface Slot {
  date: Date;
  startMinute: number;
  durationMinutes: number;
  therapistIds: string[];
  roomId: string | null;
  patientId: string;
  excludeSessionId?: string;
}

/** Sessions on the same date that overlap the slot and share its patient, a therapist or the room. */
async function clashWarnings(tx: TenantTx, slot: Slot): Promise<ScheduleWarning[]> {
  const end = slot.startMinute + slot.durationMinutes;
  const or: Prisma.PanchakarmaSessionWhereInput[] = [{ treatment: { patientId: slot.patientId } }];
  if (slot.therapistIds.length) or.push({ therapistId: { in: slot.therapistIds } }, { assistantId: { in: slot.therapistIds } });
  if (slot.roomId) or.push({ roomId: slot.roomId });
  const others = await tx.panchakarmaSession.findMany({
    where: {
      ...(slot.excludeSessionId ? { id: { not: slot.excludeSessionId } } : {}),
      startMinute: { not: null },
      day: { date: slot.date },
      AND: [
        { OR: or },
        // What happened blocks the slot; what is still to come blocks it only while its course
        // runs (a course completed early or cancelled no longer holds its future bookings).
        {
          OR: [
            { status: 'Completed', treatment: { status: { not: 'Cancelled' } } },
            { status: { in: ['Pending', 'InProgress'] }, treatment: { status: { in: ['Planned', 'Active'] } } },
          ],
        },
      ],
    },
    select: {
      name: true,
      startMinute: true,
      durationMinutes: true,
      therapistId: true,
      assistantId: true,
      roomId: true,
      treatment: { select: { patientId: true, patient: { select: { name: true } } } },
      therapist: { select: { id: true, name: true } },
      assistant: { select: { id: true, name: true } },
      room: { select: { name: true } },
    },
  });
  const warnings: ScheduleWarning[] = [];
  for (const o of others) {
    const oStart = o.startMinute!;
    if (!(oStart < end && slot.startMinute < oStart + o.durationMinutes)) continue;
    const when = span(oStart, o.durationMinutes);
    const who = o.treatment.patient.name;
    if (o.treatment.patientId === slot.patientId) {
      warnings.push({ code: 'PATIENT_BUSY', message: `${who} already has ${o.name} at ${when}.` });
    }
    for (const t of [o.therapist, o.assistant]) {
      if (t && slot.therapistIds.includes(t.id)) {
        warnings.push({ code: 'THERAPIST_BUSY', message: `${t.name} is with ${who} (${o.name}) at ${when}.` });
      }
    }
    if (slot.roomId && o.roomId === slot.roomId) {
      warnings.push({ code: 'ROOM_BUSY', message: `${o.room?.name ?? 'The room'} is booked for ${who} (${o.name}) at ${when}.` });
    }
  }
  return warnings;
}

/**
 * Validates a session's new schedule and returns warnings. Hard errors (unknown
 * or archived therapist, wrong branch, no date, past midnight) are thrown.
 */
async function checkSchedule(
  ctx: RequestContext,
  tx: TenantTx,
  t: Treatment,
  day: Treatment['days'][number],
  before: Pick<Session, 'therapistId' | 'assistantId' | 'roomId'> | null,
  next: { startMinute: number | null; durationMinutes: number; therapistId: string | null; assistantId: string | null; roomId: string | null },
  excludeSessionId?: string,
): Promise<ScheduleWarning[]> {
  if (next.assistantId && !next.therapistId) throw new BadRequestError('Choose the main therapist before an assistant.', 'ASSISTANT_ONLY');
  if (next.assistantId && next.assistantId === next.therapistId) throw new BadRequestError('The assistant must be a different therapist.', 'SAME_THERAPIST');
  if (next.startMinute !== null && next.startMinute + next.durationMinutes > 24 * 60) {
    throw new BadRequestError('A session must end by midnight.', 'BAD_TIME');
  }

  const staffIds = [next.therapistId, next.assistantId].filter((x): x is string => Boolean(x));
  const staff = staffIds.length ? await tx.therapist.findMany({ where: { id: { in: staffIds } } }) : [];
  for (const id of staffIds) {
    const th = staff.find((x) => x.id === id);
    if (!th) throw new BadRequestError('That therapist does not exist in this clinic.', 'INVALID_THERAPIST');
    const unchanged = id === before?.therapistId || id === before?.assistantId;
    if (!th.active && !unchanged) throw new ConflictError(`${th.name} is archived and can no longer be booked.`, 'THERAPIST_ARCHIVED');
    if (th.facilityId && t.facilityId && th.facilityId !== t.facilityId) {
      throw new ConflictError(`${th.name} works at another branch.`, 'THERAPIST_OTHER_BRANCH');
    }
  }
  if (next.roomId) {
    const room = await tx.therapyRoom.findUnique({ where: { id: next.roomId } });
    if (!room) throw new BadRequestError('That room does not exist in this clinic.', 'INVALID_ROOM');
    if (!room.active && room.id !== before?.roomId) throw new ConflictError(`${room.name} is archived and can no longer be booked.`, 'ROOM_ARCHIVED');
    if (t.facilityId && room.facilityId !== t.facilityId) throw new ConflictError(`${room.name} is at another branch.`, 'ROOM_OTHER_BRANCH');
  }

  const warnings: ScheduleWarning[] = [];
  const patientGender = normGender(t.patient.gender);
  for (const th of staff) {
    const g = normGender(th.gender);
    if (patientGender && g && g !== patientGender && th.id !== before?.therapistId && th.id !== before?.assistantId) {
      warnings.push({ code: 'GENDER_MISMATCH', message: `${th.name} is ${g.toLowerCase()}; ${t.patient.name} is ${patientGender.toLowerCase()}.` });
    }
  }

  if (next.startMinute === null) return warnings;
  if (!day.date) throw new ConflictError('Set the start date of this course before giving its sessions a time.', 'NO_DATE');
  // Serialise bookings for this date across all courses of the clinic.
  await lock(tx, `therapy-schedule:${ctx.organizationId}:${day.date.toISOString().slice(0, 10)}`);
  warnings.push(
    ...(await clashWarnings(tx, {
      date: day.date,
      startMinute: next.startMinute,
      durationMinutes: next.durationMinutes,
      therapistIds: staffIds,
      roomId: next.roomId,
      patientId: t.patientId,
      excludeSessionId,
    })),
  );
  return warnings;
}

function throwIfWarnings(warnings: ScheduleWarning[], force: boolean | undefined) {
  if (!warnings.length || force) return;
  throw new ConflictError(warnings.map((w) => w.message).join(' '), 'SCHEDULE_WARNING', { warnings });
}

// ─── Sessions ───────────────────────────────────────────────────────────────

/** Adds a therapy to one day of a course, optionally already scheduled. */
export async function addSession(ctx: RequestContext, treatmentId: string, dayId: string, input: SessionSpec & ScheduleInput) {
  return ctx.db.$transaction(async (tx) => {
    await treatmentLock(ctx, tx, treatmentId);
    const t = await loadTreatment(ctx, tx, treatmentId);
    assertOpenCourse(t, 'therapies can no longer be added');
    const day = t.days.find((d) => d.id === dayId);
    if (!day) throw new NotFoundError('Treatment day');
    if (day.status !== 'Pending') {
      throw new ConflictError(`Day ${day.dayNumber} is already marked ${day.status.toLowerCase()}. Undo it first to add a therapy.`, 'DAY_CLOSED');
    }
    if (day.sessions.length >= MAX_SESSIONS_PER_DAY) {
      throw new BadRequestError(`Day ${day.dayNumber} already has ${MAX_SESSIONS_PER_DAY} therapies.`, 'TOO_MANY_SESSIONS');
    }
    const [plan] = await resolveSessions(tx, [{ therapyId: input.therapyId, name: input.name, durationMinutes: input.durationMinutes, material: input.material }]);
    const next = {
      startMinute: input.startMinute ?? null,
      durationMinutes: plan.durationMinutes,
      therapistId: input.therapistId ?? null,
      assistantId: input.assistantId ?? null,
      roomId: input.roomId ?? null,
    };
    const warnings = await checkSchedule(ctx, tx, t, day, null, next);
    throwIfWarnings(warnings, input.force);

    const sortOrder = Math.max(-1, ...day.sessions.map((s) => s.sortOrder)) + 1;
    const created = await tx.panchakarmaSession.create({
      data: { organizationId: ctx.organizationId, treatmentId, dayId, sortOrder, ...plan, ...next },
    });
    await audit(
      ctx,
      {
        action: 'panchakarma.session.add',
        entityType: 'PanchakarmaTreatment',
        entityId: treatmentId,
        facilityId: t.facilityId,
        changes: { after: { dayNumber: day.dayNumber, sessionId: created.id, ...sessionSnapshot(created) } },
        metadata: warnings.length ? { forced: true, warnings: warnings.map((w) => w.message) } : undefined,
      },
      tx,
    );
    return loadTreatment(ctx, tx, treatmentId);
  });
}

/** Changes a session's time / therapist / room / material and its record (vitals, observations). */
export async function updateSession(ctx: RequestContext, treatmentId: string, sessionId: string, input: ScheduleInput & RecordInput) {
  return ctx.db.$transaction(async (tx) => {
    await treatmentLock(ctx, tx, treatmentId);
    const t = await loadTreatment(ctx, tx, treatmentId);
    assertOpenCourse(t, 'its sessions can no longer be changed');
    const { day, session } = findSession(t, sessionId);

    const scheduleChanged = SCHEDULE_FIELDS.some((f) => input[f] !== undefined && input[f] !== session[f]);
    const record = recordData(input);
    const recording = Object.keys(record).length > 0;
    if (recording && t.status !== 'Active') throw new ConflictError('Start the treatment before recording its sessions.', 'NOT_STARTED');

    let warnings: ScheduleWarning[] = [];
    if (scheduleChanged) {
      if (!OPEN.has(session.status)) {
        throw new ConflictError('This session is already marked done or missed. Undo that first to change its time, therapist or room.', 'SESSION_CLOSED');
      }
      const next = {
        startMinute: input.startMinute !== undefined ? input.startMinute : session.startMinute,
        durationMinutes: input.durationMinutes ?? session.durationMinutes,
        therapistId: input.therapistId !== undefined ? input.therapistId : session.therapistId,
        assistantId: input.assistantId !== undefined ? input.assistantId : session.assistantId,
        roomId: input.roomId !== undefined ? input.roomId : session.roomId,
      };
      // Removing the main therapist also removes the assistant.
      if (!next.therapistId) next.assistantId = null;
      warnings = await checkSchedule(ctx, tx, t, day, session, next, session.id);
      throwIfWarnings(warnings, input.force);
      Object.assign(record, next);
    }
    if (input.material !== undefined) (record as Record<string, unknown>).material = input.material?.trim() || null;
    if (!Object.keys(record).length) return t;

    const result = await tx.panchakarmaSession.updateMany({ where: { id: sessionId, treatmentId, status: session.status }, data: record });
    if (result.count === 0) throw new ConflictError('This session was changed by someone else. Reload and try again.', 'WRITE_CONFLICT');

    const changedKeys = Object.keys(record) as (keyof Session)[];
    await audit(
      ctx,
      {
        action: 'panchakarma.session.update',
        entityType: 'PanchakarmaTreatment',
        entityId: treatmentId,
        facilityId: t.facilityId,
        changes: {
          before: { dayNumber: day.dayNumber, sessionId, ...Object.fromEntries(changedKeys.map((k) => [k, session[k] ?? null])) },
          after: { dayNumber: day.dayNumber, sessionId, ...record },
        },
        metadata: warnings.length ? { forced: true, warnings: warnings.map((w) => w.message) } : undefined,
      },
      tx,
    );
    return loadTreatment(ctx, tx, treatmentId);
  });
}

/** Start / finish / miss / undo a session (optionally saving its record at the same time). */
export async function setSessionStatus(ctx: RequestContext, treatmentId: string, sessionId: string, input: { status: SessionStatus } & RecordInput) {
  return ctx.db.$transaction(async (tx) => {
    await treatmentLock(ctx, tx, treatmentId);
    const t = await loadTreatment(ctx, tx, treatmentId);
    assertActiveCourse(t);
    const { day, session } = findSession(t, sessionId);
    const from = session.status as SessionStatus;
    const to = input.status;
    const record = recordData(input);
    if (from === to && !Object.keys(record).length) return t;
    if (from !== to && !ALLOWED[from].includes(to)) {
      throw new ConflictError(`A ${from === 'InProgress' ? 'running' : from.toLowerCase()} session cannot be marked ${to === 'InProgress' ? 'started' : to.toLowerCase()}.`, 'BAD_TRANSITION');
    }

    const now = new Date();
    const data: Prisma.PanchakarmaSessionUncheckedUpdateManyInput = { ...record };
    if (from !== to) {
      data.status = to;
      if (to === 'InProgress') Object.assign(data, { startedAt: now, completedAt: null, completedById: null, completedBy: null });
      if (to === 'Completed') Object.assign(data, { completedAt: now, completedById: ctx.userId, completedBy: ctx.userName });
      if (to === 'Pending' || to === 'Missed') Object.assign(data, { startedAt: null, completedAt: null, completedById: null, completedBy: null });
    }
    const result = await tx.panchakarmaSession.updateMany({ where: { id: sessionId, treatmentId, status: from }, data });
    if (result.count === 0) throw new ConflictError('This session was changed by someone else. Reload and try again.', 'WRITE_CONFLICT');
    await syncDayStatus(tx, day.id);

    await audit(
      ctx,
      {
        action: 'panchakarma.session.status',
        entityType: 'PanchakarmaTreatment',
        entityId: treatmentId,
        facilityId: t.facilityId,
        changes: { before: { dayNumber: day.dayNumber, sessionId, name: session.name, status: from }, after: { dayNumber: day.dayNumber, sessionId, status: to, ...record } },
      },
      tx,
    );
    return loadTreatment(ctx, tx, treatmentId);
  });
}

/** Removes a therapy that has not happened yet. Done / recorded sessions are kept (mark them missed instead). */
export async function removeSession(ctx: RequestContext, treatmentId: string, sessionId: string) {
  return ctx.db.$transaction(async (tx) => {
    await treatmentLock(ctx, tx, treatmentId);
    const t = await loadTreatment(ctx, tx, treatmentId);
    assertOpenCourse(t, 'its therapies can no longer be changed');
    const { day, session } = findSession(t, sessionId);
    if (session.status !== 'Pending' || hasRecord(session)) {
      throw new ConflictError('This session has already started or has notes recorded, so it is kept. Mark it missed instead.', 'SESSION_HAS_RECORD');
    }
    const result = await tx.panchakarmaSession.deleteMany({ where: { id: sessionId, treatmentId, status: 'Pending' } });
    if (result.count === 0) throw new ConflictError('This session was changed by someone else. Reload and try again.', 'WRITE_CONFLICT');
    await syncDayStatus(tx, day.id);
    await audit(
      ctx,
      {
        action: 'panchakarma.session.remove',
        entityType: 'PanchakarmaTreatment',
        entityId: treatmentId,
        facilityId: t.facilityId,
        changes: { before: { dayNumber: day.dayNumber, sessionId, ...sessionSnapshot(session) } },
      },
      tx,
    );
    return loadTreatment(ctx, tx, treatmentId);
  });
}

// ─── Changing the days of a running course ──────────────────────────────────

type Day = Treatment['days'][number];

const isoDate = (d: Date) => d.toISOString().slice(0, 10);

/** Day N falls on start date + N − 1; a course without a start date has no dates yet. */
const dateFor = (t: Treatment, dayNumber: number) => (t.startDate ? dateOnly(addDays(isoDate(t.startDate), dayNumber - 1)) : null);

/** Days that move when a day is inserted or removed must not have started: they get new dates. */
function assertMovable(days: Day[], action: string) {
  for (const d of days) {
    if (d.status !== 'Pending' || d.sessions.some((s) => s.status !== 'Pending')) {
      throw new ConflictError(
        `Day ${d.dayNumber} has already been ${d.status === 'Pending' ? 'started' : `marked ${d.status.toLowerCase()}`}, so ${action}. Days can only move while they have not started.`,
        'LATER_DAY_STARTED',
      );
    }
  }
}

/**
 * Renumbers (and re-dates) `days` by `delta` (+1 or −1). Rows are moved in an
 * order that never collides with the (treatmentId, dayNumber) unique index.
 */
async function shiftDays(tx: TenantTx, t: Treatment, days: Day[], delta: 1 | -1) {
  const ordered = [...days].sort((a, b) => (delta > 0 ? b.dayNumber - a.dayNumber : a.dayNumber - b.dayNumber));
  for (const d of ordered) {
    const dayNumber = d.dayNumber + delta;
    const result = await tx.panchakarmaDay.updateMany({
      where: { id: d.id, treatmentId: t.id, status: 'Pending' },
      data: { dayNumber, date: dateFor(t, dayNumber) },
    });
    if (result.count === 0) throw new ConflictError('This treatment was changed by someone else. Reload and try again.', 'WRITE_CONFLICT');
  }
}

/**
 * After days moved to new dates, their booked sessions may now clash with
 * other patients' bookings on those dates. Dates are locked in ascending order.
 */
function movedClashWarnings(ctx: RequestContext, tx: TenantTx, t: Treatment, days: Day[], delta: 1 | -1) {
  return bookedClashWarnings(ctx, tx, t, days, (d) => ({ dayNumber: d.dayNumber + delta, date: dateFor(t, d.dayNumber + delta) }));
}

/** Clash warnings for every booked session of `days` placed on the date `place` gives it (run after the move is written). */
async function bookedClashWarnings(
  ctx: RequestContext,
  tx: TenantTx,
  t: Treatment,
  days: Day[],
  place: (d: Day) => { dayNumber: number; date: Date | null },
): Promise<ScheduleWarning[]> {
  const warnings: ScheduleWarning[] = [];
  const seen = new Set<string>();
  for (const d of [...days].sort((a, b) => a.dayNumber - b.dayNumber)) {
    const booked = d.sessions.filter((s) => s.startMinute !== null && OPEN.has(s.status));
    const { dayNumber, date } = place(d);
    if (!booked.length || !date) continue;
    await lock(tx, `therapy-schedule:${ctx.organizationId}:${isoDate(date)}`);
    for (const s of booked) {
      const found = await clashWarnings(tx, {
        date,
        startMinute: s.startMinute!,
        durationMinutes: s.durationMinutes,
        therapistIds: [s.therapistId, s.assistantId].filter((x): x is string => Boolean(x)),
        roomId: s.roomId,
        patientId: t.patientId,
        excludeSessionId: s.id,
      });
      for (const w of found) {
        const message = `Day ${dayNumber} (${s.name}): ${w.message}`;
        if (!seen.has(message)) warnings.push({ code: w.code, message });
        seen.add(message);
      }
    }
  }
  return warnings;
}

/**
 * Planned → Active. The day dates follow from the real start date. If that differs
 * from the planned start, booked sessions move with their days; clashes on the new
 * dates come back as warnings unless `force`.
 */
export async function startTreatment(ctx: RequestContext, id: string, input: { startDate?: string; force?: boolean }) {
  const today = todayInZone(ctx.timezone);
  const startDate = input.startDate ?? today;
  if (!isDateString(startDate)) throw new BadRequestError('Start date must be YYYY-MM-DD.', 'BAD_DATE');
  if (startDate > today) throw new BadRequestError('A treatment cannot be started on a future date. Start it on the day it begins.', 'START_IN_FUTURE');

  return ctx.db.$transaction(async (tx) => {
    await treatmentLock(ctx, tx, id);
    const t = await loadTreatment(ctx, tx, id);
    if (t.status !== 'Planned') {
      throw new ConflictError(
        t.status === 'Active' ? 'This treatment has already started.' : `This treatment is ${t.status.toLowerCase()}.`,
        t.status === 'Active' ? 'ALREADY_STARTED' : 'TREATMENT_CLOSED',
      );
    }
    const updated = await tx.panchakarmaTreatment.updateMany({
      where: { id, status: 'Planned' },
      data: { status: 'Active', startDate: dateOnly(startDate), startedAt: new Date() },
    });
    if (updated.count === 0) throw new ConflictError('This treatment was changed by someone else.', 'WRITE_CONFLICT');
    for (const d of t.days) {
      await tx.panchakarmaDay.updateMany({ where: { id: d.id, treatmentId: id }, data: { date: dateOnly(addDays(startDate, d.dayNumber - 1)) } });
    }
    const planned = t.startDate ? isoDate(t.startDate) : null;
    const warnings =
      planned && planned !== startDate
        ? await bookedClashWarnings(ctx, tx, t, t.days, (d) => ({ dayNumber: d.dayNumber, date: dateOnly(addDays(startDate, d.dayNumber - 1)) }))
        : [];
    throwIfWarnings(warnings, input.force);
    await audit(
      ctx,
      {
        action: 'panchakarma.start',
        entityType: 'PanchakarmaTreatment',
        entityId: id,
        facilityId: t.facilityId,
        changes: { before: { status: 'Planned', plannedStart: planned }, after: { status: 'Active', startDate } },
        metadata: warnings.length ? { forced: true, warnings: warnings.map((w) => w.message) } : undefined,
      },
      tx,
    );
    return loadTreatment(ctx, tx, id);
  });
}

export interface InsertDayInput {
  /** The new day goes after this day (0 = before day 1). */
  afterDayNumber: number;
  /** Copy this day's plan and therapies (not their times or staff). */
  copyFromDayId?: string;
  plan?: string | null;
  force?: boolean;
}

/**
 * Inserts a day in the middle of a course (e.g. an extra Snehapana day before
 * Virechana). Later days move one day on, with their bookings; any clash on
 * their new dates comes back as a warning unless `force`.
 */
export async function insertDay(ctx: RequestContext, treatmentId: string, input: InsertDayInput) {
  return ctx.db.$transaction(async (tx) => {
    await treatmentLock(ctx, tx, treatmentId);
    const t = await loadTreatment(ctx, tx, treatmentId);
    assertOpenCourse(t, 'days can no longer be added');
    const last = Math.max(0, ...t.days.map((d) => d.dayNumber));
    if (input.afterDayNumber > last) throw new BadRequestError(`This course has ${last} days.`, 'BAD_DAY');
    if (last + 1 > MAX_DAYS) throw new BadRequestError(`A treatment lasts at most ${MAX_DAYS} days.`, 'BAD_DAYS');
    const source = input.copyFromDayId ? t.days.find((d) => d.id === input.copyFromDayId) : null;
    if (input.copyFromDayId && !source) throw new NotFoundError('Treatment day');

    const later = t.days.filter((d) => d.dayNumber > input.afterDayNumber);
    assertMovable(later, 'a day cannot be inserted before it');
    await shiftDays(tx, t, later, 1);

    const dayNumber = input.afterDayNumber + 1;
    const plan = input.plan !== undefined ? input.plan?.trim() || null : (source?.plan ?? null);
    const created = await tx.panchakarmaDay.create({
      data: { organizationId: ctx.organizationId, treatmentId, dayNumber, plan, date: dateFor(t, dayNumber) },
    });
    const copied = [...(source?.sessions ?? [])].sort((a, b) => a.sortOrder - b.sortOrder);
    if (copied.length) {
      await tx.panchakarmaSession.createMany({
        data: copied.map((s, i) => ({
          organizationId: ctx.organizationId,
          treatmentId,
          dayId: created.id,
          sortOrder: i,
          therapyId: s.therapyId,
          name: s.name,
          phase: s.phase,
          material: s.material,
          durationMinutes: s.durationMinutes,
        })),
      });
    }
    const totalDays = last + 1;
    const updated = await tx.panchakarmaTreatment.updateMany({ where: { id: treatmentId, status: t.status }, data: { totalDays } });
    if (updated.count === 0) throw new ConflictError('This treatment was changed by someone else. Reload and try again.', 'WRITE_CONFLICT');

    const warnings = await movedClashWarnings(ctx, tx, t, later, 1);
    throwIfWarnings(warnings, input.force);

    await audit(
      ctx,
      {
        action: 'panchakarma.day.insert',
        entityType: 'PanchakarmaTreatment',
        entityId: treatmentId,
        facilityId: t.facilityId,
        changes: {
          before: { totalDays: t.totalDays },
          after: { totalDays, dayNumber, plan, copiedFromDay: source?.dayNumber ?? null, therapies: copied.map((s) => s.name), daysMoved: later.length },
        },
        metadata: warnings.length ? { forced: true, warnings: warnings.map((w) => w.message) } : undefined,
      },
      tx,
    );
    return loadTreatment(ctx, tx, treatmentId);
  });
}

/**
 * Takes a day that has not started out of the course (with its therapies).
 * Later days move one day earlier, with their bookings. A course keeps at
 * least one day.
 */
export async function removeDay(ctx: RequestContext, treatmentId: string, dayId: string, input: { force?: boolean }) {
  return ctx.db.$transaction(async (tx) => {
    await treatmentLock(ctx, tx, treatmentId);
    const t = await loadTreatment(ctx, tx, treatmentId);
    assertOpenCourse(t, 'its days can no longer be changed');
    const day = t.days.find((d) => d.id === dayId);
    if (!day) throw new NotFoundError('Treatment day');
    if (t.days.length <= 1) throw new BadRequestError('A course needs at least one day. Cancel the course instead.', 'LAST_DAY');
    if (day.status !== 'Pending' || day.sessions.some((s) => s.status !== 'Pending' || hasRecord(s))) {
      throw new ConflictError(`Day ${day.dayNumber} has already started or has notes recorded, so it is kept. Mark it missed instead.`, 'DAY_HAS_RECORD');
    }
    if (day.notes) throw new ConflictError(`Day ${day.dayNumber} has notes recorded, so it is kept. Mark it missed instead.`, 'DAY_HAS_RECORD');
    const later = t.days.filter((d) => d.dayNumber > day.dayNumber);
    assertMovable(later, 'an earlier day cannot be removed');

    await tx.panchakarmaSession.deleteMany({ where: { dayId, treatmentId } });
    const deleted = await tx.panchakarmaDay.deleteMany({ where: { id: dayId, treatmentId, status: 'Pending' } });
    if (deleted.count === 0) throw new ConflictError('This day was changed by someone else. Reload and try again.', 'WRITE_CONFLICT');
    await shiftDays(tx, t, later, -1);
    const totalDays = t.days.length - 1;
    const updated = await tx.panchakarmaTreatment.updateMany({ where: { id: treatmentId, status: t.status }, data: { totalDays } });
    if (updated.count === 0) throw new ConflictError('This treatment was changed by someone else. Reload and try again.', 'WRITE_CONFLICT');

    const warnings = await movedClashWarnings(ctx, tx, t, later, -1);
    throwIfWarnings(warnings, input.force);

    await audit(
      ctx,
      {
        action: 'panchakarma.day.remove',
        entityType: 'PanchakarmaTreatment',
        entityId: treatmentId,
        facilityId: t.facilityId,
        changes: {
          before: { totalDays: t.totalDays, dayNumber: day.dayNumber, plan: day.plan, therapies: day.sessions.map((s) => s.name) },
          after: { totalDays, daysMoved: later.length },
        },
        metadata: warnings.length ? { forced: true, warnings: warnings.map((w) => w.message) } : undefined,
      },
      tx,
    );
    return loadTreatment(ctx, tx, treatmentId);
  });
}

const sameTherapy = (a: Session, b: Session) =>
  a.therapyId && b.therapyId ? a.therapyId === b.therapyId : a.name.trim().toLowerCase() === b.name.trim().toLowerCase();
const unscheduled = (s: Session) => s.status === 'Pending' && s.startMinute === null && !s.therapistId && !s.assistantId && !s.roomId;

/**
 * "Same time on the remaining days": copies a session's time, therapist,
 * assistant and room to the same therapy on every later day where it is not
 * scheduled yet. Days already scheduled are left alone and counted as skipped.
 * Clashes on any of those dates come back as warnings unless `force`.
 */
export async function repeatSchedule(ctx: RequestContext, treatmentId: string, sessionId: string, input: { force?: boolean }) {
  return ctx.db.$transaction(async (tx) => {
    await treatmentLock(ctx, tx, treatmentId);
    const t = await loadTreatment(ctx, tx, treatmentId);
    assertOpenCourse(t, 'its sessions can no longer be changed');
    const { day, session } = findSession(t, sessionId);
    if (session.startMinute === null && !session.therapistId && !session.roomId) {
      throw new BadRequestError('Give this session a time, therapist or room first.', 'NOTHING_TO_REPEAT');
    }

    const targets: { day: Day; session: Session }[] = [];
    let skipped = 0;
    for (const d of t.days) {
      if (d.dayNumber <= day.dayNumber) continue;
      const matches = d.sessions.filter((s) => sameTherapy(s, session));
      if (!matches.length) continue;
      const free = d.status === 'Pending' && (d.date || session.startMinute === null) ? matches.find(unscheduled) : undefined;
      if (free) targets.push({ day: d, session: free });
      else skipped++;
    }

    const warnings: ScheduleWarning[] = [];
    for (const target of targets) {
      const next = {
        startMinute: session.startMinute,
        durationMinutes: target.session.durationMinutes,
        therapistId: session.therapistId,
        assistantId: session.therapistId ? session.assistantId : null,
        roomId: session.roomId,
      };
      const found = await checkSchedule(ctx, tx, t, target.day, target.session, next, target.session.id);
      // The therapist's gender was already accepted when the first session was booked.
      for (const w of found) if (w.code !== 'GENDER_MISMATCH') warnings.push({ code: w.code, message: `Day ${target.day.dayNumber}: ${w.message}` });
    }
    throwIfWarnings(warnings, input.force);

    for (const target of targets) {
      const result = await tx.panchakarmaSession.updateMany({
        where: { id: target.session.id, treatmentId, status: 'Pending', startMinute: null, therapistId: null, assistantId: null, roomId: null },
        data: {
          startMinute: session.startMinute,
          therapistId: session.therapistId,
          assistantId: session.therapistId ? session.assistantId : null,
          roomId: session.roomId,
        },
      });
      if (result.count === 0) throw new ConflictError('This course was changed by someone else. Reload and try again.', 'WRITE_CONFLICT');
    }

    if (targets.length) {
      await audit(
        ctx,
        {
          action: 'panchakarma.session.repeat',
          entityType: 'PanchakarmaTreatment',
          entityId: treatmentId,
          facilityId: t.facilityId,
          changes: {
            after: {
              from: { dayNumber: day.dayNumber, sessionId, name: session.name },
              days: targets.map((x) => x.day.dayNumber),
              startMinute: session.startMinute,
              therapistId: session.therapistId,
              assistantId: session.therapistId ? session.assistantId : null,
              roomId: session.roomId,
            },
          },
          metadata: warnings.length ? { forced: true, warnings: warnings.map((w) => w.message) } : undefined,
        },
        tx,
      );
    }
    return {
      treatment: targets.length ? await loadTreatment(ctx, tx, treatmentId) : t,
      applied: targets.map((x) => x.day.dayNumber),
      skipped,
    };
  });
}

// ─── Daily schedule ─────────────────────────────────────────────────────────

const scheduleInclude = {
  sessions: {
    orderBy: [{ startMinute: { sort: 'asc', nulls: 'last' } }, { sortOrder: 'asc' }],
    include: {
      therapist: { select: { id: true, name: true, gender: true } },
      assistant: { select: { id: true, name: true, gender: true } },
      room: { select: { id: true, name: true } },
    },
  },
  treatment: {
    select: {
      id: true,
      name: true,
      status: true,
      totalDays: true,
      facilityId: true,
      facility: { select: { id: true, name: true } },
      patient: { select: { id: true, patientCode: true, name: true, age: true, gender: true, phone: true } },
    },
  },
} satisfies Prisma.PanchakarmaDayInclude;

/**
 * Every course day falling on `date` (courses not started yet included, so the
 * day can be planned ahead), with its sessions. Sessions that overlap another
 * one sharing a therapist, room or patient are flagged in `clashes`.
 */
export async function getSchedule(ctx: RequestContext, q: { date: string; facilityId?: string }) {
  if (q.facilityId && !canAccessFacility(ctx, q.facilityId)) throw new ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
  const treatmentWhere: Prisma.PanchakarmaTreatmentWhereInput = {
    AND: [facilityScope(ctx) as Prisma.PanchakarmaTreatmentWhereInput, ...(q.facilityId ? [{ facilityId: q.facilityId }] : [])],
  };
  const days = await ctx.db.panchakarmaDay.findMany({
    where: {
      date: dateOnly(q.date),
      treatment: treatmentWhere,
      // Running courses show every day; a completed course only the days that happened.
      OR: [{ treatment: { status: { in: ['Planned', 'Active'] } } }, { treatment: { status: 'Completed' }, status: { not: 'Pending' } }],
    },
    include: scheduleInclude,
    orderBy: [{ treatment: { patient: { name: 'asc' } } }, { dayNumber: 'asc' }],
  });

  const flat = days.flatMap((d) => d.sessions.map((s) => ({ s, patientId: d.treatment.patient.id, patientName: d.treatment.patient.name })));
  const clashes = new Map<string, string[]>();
  const add = (id: string, msg: string) => clashes.set(id, [...(clashes.get(id) ?? []), msg]);
  for (let i = 0; i < flat.length; i++) {
    const a = flat[i];
    if (a.s.startMinute === null || a.s.status === 'Missed') continue;
    for (let j = i + 1; j < flat.length; j++) {
      const b = flat[j];
      if (b.s.startMinute === null || b.s.status === 'Missed') continue;
      const overlap = a.s.startMinute < b.s.startMinute + b.s.durationMinutes && b.s.startMinute < a.s.startMinute + a.s.durationMinutes;
      if (!overlap) continue;
      // Name the other booking: the other patient, or (for one patient's own overlap) the other therapy.
      const samePatient = a.patientId === b.patientId;
      const otherOfA = samePatient ? b.s.name : `${b.patientName} (${b.s.name})`;
      const otherOfB = samePatient ? a.s.name : `${a.patientName} (${a.s.name})`;
      const staffA = [a.s.therapistId, a.s.assistantId].filter(Boolean);
      const shared = [b.s.therapist, b.s.assistant].filter((x) => x && staffA.includes(x.id));
      for (const th of shared) {
        add(a.s.id, `${th!.name} also with ${otherOfA}`);
        add(b.s.id, `${th!.name} also with ${otherOfB}`);
      }
      if (a.s.roomId && a.s.roomId === b.s.roomId) {
        add(a.s.id, `${a.s.room?.name ?? 'Room'} also booked for ${otherOfA}`);
        add(b.s.id, `${b.s.room?.name ?? 'Room'} also booked for ${otherOfB}`);
      }
      if (samePatient) {
        add(a.s.id, `Overlaps ${b.s.name}`);
        add(b.s.id, `Overlaps ${a.s.name}`);
      }
    }
  }

  return {
    date: q.date,
    days: days.map((d) => ({
      ...d,
      sessions: d.sessions.map((s) => ({ ...s, clashes: clashes.get(s.id) ?? [] })),
    })),
  };
}
