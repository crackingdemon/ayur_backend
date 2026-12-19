import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/context';
import { canAccessFacility, facilityScope } from '../auth/context';
import { audit } from '../lib/audit';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../lib/errors';
import { pageMeta, paginate, type Pagination } from '../lib/http';
import { minutesToHHMM, todayInZone, weekdayOf, zonedDayRange, zonedParts, zonedToUtc } from '../lib/time';
import { assertDoctorAssignable, checkDoctorAvailability } from './doctorAssignment.service';
import { slotLockKey } from './onlineBooking.service';
import { allocatePatientCode } from './patientCode.service';
import { afterCommit, assertMeetingLinkFree, queueAppointmentEmail, type EmailOutcome } from './patientEmail.service';
import { TRANSITIONS, assertAssignedOrAdmin, loadVisit, type VisitStatus } from './visit.rules';

const patientSummary = { select: { id: true, patientCode: true, name: true, age: true, gender: true, phone: true, email: true } } as const;

export interface BookInput {
  isNewPatient: boolean;
  patientId?: string;
  name?: string;
  age?: number;
  gender?: string;
  phone?: string;
  date: string; // YYYY-MM-DD in the clinic's timezone
  time: string; // HH:mm in the clinic's timezone
  duration: number;
  reason: string;
  source: string;
  facilityId?: string;
  doctorId: string;
  force?: boolean;
  /** The visit already happened earlier today and is being recorded now (a walk-in entered late). */
  allowPast?: boolean;
  bookingRequestId?: string;
  /** Patient's email: saved on a new patient; for an existing one, saved when given. */
  email?: string;
  /** Online (video) consultation. */
  isOnline?: boolean;
  /** Email the patient the confirmation (and, later, any change). */
  notifyPatient?: boolean;
  /** Book even though another online consultation uses the same meeting link then. */
  allowSharedLink?: boolean;
}

/** A few minutes' grace so "now" typed at the desk is not treated as the past. */
const PAST_GRACE_MS = 5 * 60_000;

/**
 * Appointments are for today or later. An earlier time today is refused unless the
 * desk confirms it already happened (allowPast); an earlier date is always refused.
 */
export function assertNotInPast(ctx: RequestContext, date: string, start: Date, allowPast?: boolean): void {
  if (date < todayInZone(ctx.timezone)) {
    throw new BadRequestError('That date has already passed. Pick today or a later date.', 'DATE_IN_PAST');
  }
  if (!allowPast && start.getTime() < Date.now() - PAST_GRACE_MS) {
    throw new ConflictError('That time has already passed today.', 'TIME_PASSED', { canConfirm: true });
  }
}

function resolveFacility(ctx: RequestContext, requested?: string): string {
  const facilityId = requested ?? ctx.facilityId ?? (ctx.accessibleFacilityIds.length === 1 ? ctx.accessibleFacilityIds[0] : null);
  if (!facilityId) throw new BadRequestError('Please select a branch for this appointment.', 'BRANCH_REQUIRED');
  if (!ctx.accessibleFacilityIds.includes(facilityId)) {
    throw new ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
  }
  return facilityId;
}

export async function bookAppointment(ctx: RequestContext, input: BookInput) {
  const facilityId = resolveFacility(ctx, input.facilityId);
  const start = zonedToUtc(input.date, input.time, ctx.timezone);
  assertNotInPast(ctx, input.date, start, input.allowPast);

  const result = await ctx.db.$transaction(async (tx) => {
    if (input.bookingRequestId) {
      // Fail fast with the real reason; the conditional update below still guards races.
      const request = await tx.bookingRequest.findUnique({ where: { id: input.bookingRequestId }, select: { status: true, facilityId: true } });
      if (!request || !canAccessFacility(ctx, request.facilityId)) throw new NotFoundError('Booking request');
      if (request.status !== 'New') throw new ConflictError('That online request was already handled.', 'REQUEST_ALREADY_HANDLED');
    }

    let patientId: string;
    if (input.isNewPatient) {
      if (!input.name || !input.phone || input.age === undefined || !input.gender) {
        throw new BadRequestError('Name, phone, age and gender are required for a new patient.', 'PATIENT_DETAILS_REQUIRED');
      }
      // Registered at the branch of this booking: its code goes into the patient ID.
      const code = await allocatePatientCode(tx, { organizationId: ctx.organizationId, timeZone: ctx.timezone, facilityId });
      const patient = await tx.patient.create({
        data: {
          organizationId: ctx.organizationId,
          ...code,
          name: input.name,
          phone: input.phone,
          email: input.email ?? null,
          age: input.age,
          gender: input.gender,
        },
      });
      patientId = patient.id;
      await audit(ctx, { action: 'patient.create', entityType: 'Patient', entityId: patient.id, facilityId, metadata: { via: 'booking', patientCode: patient.patientCode } }, tx);
    } else {
      if (!input.patientId) throw new BadRequestError('Select an existing patient.', 'PATIENT_REQUIRED');
      // Scoped client: another clinic's patient id simply is not found.
      const patient = await tx.patient.findFirst({ where: { id: input.patientId, deletedAt: null }, select: { id: true, email: true } });
      if (!patient) throw new NotFoundError('Patient');
      patientId = patient.id;
      // A new or corrected address typed at the desk is kept on the patient's record.
      if (input.email && input.email !== patient.email) {
        await tx.patient.update({ where: { id: patient.id }, data: { email: input.email } });
        await audit(
          ctx,
          { action: 'patient.update', entityType: 'Patient', entityId: patient.id, facilityId, changes: { before: { email: patient.email }, after: { email: input.email } }, metadata: { via: 'booking' } },
          tx,
        );
      }
    }

    const doctor = await assertDoctorAssignable(ctx, tx, input.doctorId, facilityId);
    await checkDoctorAvailability(ctx, tx, {
      doctorId: doctor.userId,
      doctorName: doctor.name,
      facilityId,
      start,
      durationMinutes: input.duration,
      force: input.force,
    });
    // Queue with online requests for this branch-day, so the public page never hands out a place taken here.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${slotLockKey(ctx.organizationId, facilityId, input.date)}))`;
    if (input.isOnline) {
      await assertMeetingLinkFree(ctx, tx, { doctorId: doctor.userId, start, durationMinutes: input.duration, allowShared: input.allowSharedLink });
    }

    const visit = await tx.visit.create({
      data: {
        organizationId: ctx.organizationId,
        facilityId,
        patientId,
        date: start,
        doctor: doctor.name,
        doctorId: doctor.userId,
        reason: input.reason,
        type: input.source,
        duration: input.duration,
        isOnline: Boolean(input.isOnline),
        status: 'Scheduled',
      },
      include: { patient: patientSummary },
    });

    if (input.bookingRequestId) {
      const converted = await tx.bookingRequest.updateMany({
        where: { id: input.bookingRequestId, status: 'New' },
        data: { status: 'Converted', visitId: visit.id },
      });
      if (converted.count === 0) throw new ConflictError('That online request was already handled.', 'REQUEST_ALREADY_HANDLED');
    }

    await audit(
      ctx,
      {
        action: 'appointment.create',
        entityType: 'Visit',
        entityId: visit.id,
        facilityId,
        changes: { after: { patientId, doctorId: doctor.userId, date: start, duration: input.duration, reason: input.reason, isOnline: Boolean(input.isOnline) } },
        metadata: {
          forced: Boolean(input.force),
          recordedLate: Boolean(input.allowPast),
          bookingRequestId: input.bookingRequestId,
          sharedMeetingLink: Boolean(input.allowSharedLink),
        },
      },
      tx,
    );
    const email: EmailOutcome = input.notifyPatient
      ? await queueAppointmentEmail(ctx, tx, visit.id, 'confirmed', { requested: true })
      : { status: 'not-requested' };
    // The patient as saved (an address typed at the desk may have just been added).
    const patient = await tx.patient.findUniqueOrThrow({ where: { id: patientId }, ...patientSummary });
    return { ...visit, patient, email };
  });
  afterCommit(result.email);
  return result;
}

function doctorFilter(ctx: RequestContext, doctorId?: string): Prisma.VisitWhereInput {
  if (!doctorId) return {};
  return { doctorId: doctorId === 'me' ? ctx.userId : doctorId };
}

export async function getAppointmentsForDay(ctx: RequestContext, opts: { date?: string; doctorId?: string }) {
  const { start, end } = zonedDayRange(ctx.timezone, opts.date);
  return ctx.db.visit.findMany({
    where: { AND: [facilityScope(ctx), doctorFilter(ctx, opts.doctorId), { date: { gte: start, lt: end } }] },
    include: { patient: patientSummary },
    orderBy: { date: 'asc' },
  });
}

/**
 * One Vaidya's day for the booking screen: working hours at the branch, leave, and
 * what is already booked (at every branch, since a Vaidya cannot be in two places).
 * Patients at branches the caller cannot see are shown only as "Busy".
 */
export async function getDoctorDay(ctx: RequestContext, opts: { doctorId: string; date: string; facilityId?: string }) {
  const facilityId = resolveFacility(ctx, opts.facilityId);
  const doctor = await ctx.db.organizationMember.findFirst({
    where: { userId: opts.doctorId, status: 'ACTIVE', isClinician: true },
    select: { userId: true, user: { select: { name: true } } },
  });
  if (!doctor) throw new NotFoundError('Vaidya');
  const { start, end } = zonedDayRange(ctx.timezone, opts.date);
  const weekday = weekdayOf(opts.date);

  const [schedules, hasAnySchedule, leaves, visits] = await Promise.all([
    ctx.db.doctorSchedule.findMany({
      where: { userId: opts.doctorId, facilityId, dayOfWeek: weekday },
      orderBy: { startMinute: 'asc' },
    }),
    ctx.db.doctorSchedule.count({ where: { userId: opts.doctorId } }),
    ctx.db.doctorLeave.findMany({ where: { userId: opts.doctorId, startAt: { lt: end }, endAt: { gt: start } } }),
    ctx.db.visit.findMany({
      where: {
        doctorId: opts.doctorId,
        status: { not: 'Cancelled' },
        date: { lt: end, gt: new Date(start.getTime() - 12 * 60 * 60 * 1000) },
      },
      select: { id: true, date: true, duration: true, facilityId: true, status: true, patient: { select: { name: true } } },
      orderBy: { date: 'asc' },
    }),
  ]);

  // Minutes from the clinic's midnight, clamped to the day.
  const dayMinutes = (d: Date) => Math.max(0, Math.min(24 * 60, Math.round((d.getTime() - start.getTime()) / 60_000)));
  return {
    date: opts.date,
    doctorName: doctor.user.name,
    // No hours set anywhere means the clinic does not use working hours for this Vaidya: any time is open.
    hasSchedule: hasAnySchedule > 0,
    workingHours: schedules.map((s) => ({ start: s.startMinute, end: s.endMinute })),
    leave: leaves.map((l) => ({ start: dayMinutes(l.startAt), end: dayMinutes(l.endAt), reason: l.reason })),
    booked: visits
      .filter((v) => v.date.getTime() + v.duration * 60_000 > start.getTime())
      .map((v) => {
        const visible = !v.facilityId || canAccessFacility(ctx, v.facilityId);
        return {
          id: visible ? v.id : null,
          start: dayMinutes(v.date),
          end: dayMinutes(new Date(v.date.getTime() + v.duration * 60_000)),
          time: minutesToHHMM(dayMinutes(v.date)),
          patientName: visible ? v.patient.name : null,
          status: v.status,
          otherBranch: v.facilityId !== facilityId,
        };
      }),
  };
}

export async function getAppointmentsPaginated(
  ctx: RequestContext,
  p: Pagination,
  opts: { doctorId?: string; status?: VisitStatus },
) {
  const where: Prisma.VisitWhereInput = {
    AND: [facilityScope(ctx), doctorFilter(ctx, opts.doctorId), opts.status ? { status: opts.status } : {}],
  };
  const [data, total] = await Promise.all([
    ctx.db.visit.findMany({ where, ...paginate(p), include: { patient: patientSummary }, orderBy: { date: 'desc' } }),
    ctx.db.visit.count({ where }),
  ]);
  return { data, meta: pageMeta(p, total) };
}

export async function updateStatus(ctx: RequestContext, visitId: string, to: VisitStatus, reason?: string) {
  const result = await ctx.db.$transaction(async (tx) => {
    const visit = await loadVisit(ctx, tx, visitId);
    const from = visit.status as VisitStatus;
    if (from === to) return tx.visit.findUnique({ where: { id: visitId }, include: { patient: patientSummary } });

    if (!TRANSITIONS[from]?.includes(to)) {
      throw new ConflictError(`A visit cannot move from "${from}" to "${to}".`, 'INVALID_TRANSITION', {
        allowed: TRANSITIONS[from] ?? [],
      });
    }

    const isReopen = from === 'Completed';
    if (to === 'Completed' || isReopen) {
      assertAssignedOrAdmin(ctx, visit, isReopen ? 'reopen this visit' : 'complete this visit');
    } else if (ctx.role === 'DOCTOR' && visit.doctorId !== ctx.userId) {
      throw new ForbiddenError(`This visit is assigned to ${visit.doctor}.`, 'NOT_ASSIGNED_DOCTOR');
    }
    if (isReopen && (!reason || reason.trim().length < 3)) {
      throw new BadRequestError('Give a reason for reopening a completed visit.', 'REASON_REQUIRED');
    }

    if (from === 'Cancelled' && visit.doctorId) {
      // Restoring a cancelled visit must not silently double-book the doctor.
      await checkDoctorAvailability(ctx, tx, {
        doctorId: visit.doctorId,
        doctorName: visit.doctor,
        facilityId: visit.facilityId,
        start: visit.date,
        durationMinutes: visit.duration,
        excludeVisitId: visit.id,
      });
    }
    if (from === 'Cancelled' && visit.isOnline) {
      await assertMeetingLinkFree(ctx, tx, { visitId: visit.id, doctorId: visit.doctorId, start: visit.date, durationMinutes: visit.duration });
    }

    const now = new Date();
    const data: Prisma.VisitUpdateManyMutationInput = { status: to };
    if (to === 'Waiting' && !visit.checkInTime) data.checkInTime = now;
    if (to === 'Completed' || to === 'Cancelled') data.checkoutTime = now;
    if (isReopen) data.checkoutTime = null;

    // Conditional update: fails if someone else changed the status meanwhile.
    const updated = await tx.visit.updateMany({ where: { id: visitId, status: from }, data });
    if (updated.count === 0) throw new ConflictError('This visit was updated by someone else. Refresh and try again.', 'WRITE_CONFLICT');

    await audit(
      ctx,
      {
        action: isReopen ? 'visit.reopen' : 'visit.status',
        entityType: 'Visit',
        entityId: visitId,
        facilityId: visit.facilityId,
        changes: { before: { status: from }, after: { status: to } },
        metadata: reason ? { reason } : undefined,
      },
      tx,
    );
    const email =
      to === 'Cancelled'
        ? await queueAppointmentEmail(ctx, tx, visitId, 'cancelled')
        : from === 'Cancelled'
          ? await queueAppointmentEmail(ctx, tx, visitId, 'restored')
          : undefined;
    const saved = await tx.visit.findUniqueOrThrow({ where: { id: visitId }, include: { patient: patientSummary } });
    return email ? { ...saved, email } : saved;
  });
  afterCommit((result as { email?: EmailOutcome }).email);
  return result;
}

export async function reassignDoctor(
  ctx: RequestContext,
  visitId: string,
  input: { doctorId: string; reason: string; force?: boolean; allowSharedLink?: boolean },
) {
  const result = await ctx.db.$transaction(async (tx) => {
    const visit = await loadVisit(ctx, tx, visitId);
    if (!['Scheduled', 'Waiting', 'In Consultation'].includes(visit.status)) {
      throw new ConflictError(`A ${visit.status.toLowerCase()} visit cannot be reassigned.`, 'NOT_REASSIGNABLE');
    }
    // A doctor may take any visit over, or hand one of their own visits to a colleague;
    // moving another doctor's visit to a third doctor is for admins and the front desk.
    if (ctx.role === 'DOCTOR' && input.doctorId !== ctx.userId && visit.doctorId !== ctx.userId) {
      throw new ForbiddenError('Vaidyas can take a visit over, or hand over their own visits. Ask the front desk to move this one.', 'DOCTOR_SELF_ONLY');
    }
    if (visit.doctorId === input.doctorId) {
      throw new BadRequestError('The visit is already assigned to this Vaidya.', 'NO_CHANGE');
    }
    if (!canAccessFacility(ctx, visit.facilityId)) throw new NotFoundError('Visit');

    const doctor = await assertDoctorAssignable(ctx, tx, input.doctorId, visit.facilityId);
    await checkDoctorAvailability(ctx, tx, {
      doctorId: doctor.userId,
      doctorName: doctor.name,
      facilityId: visit.facilityId,
      start: visit.date,
      durationMinutes: visit.duration,
      excludeVisitId: visit.id,
      force: input.force,
    });
    if (visit.isOnline) {
      // The new Vaidya may use another meeting room (their own link).
      await assertMeetingLinkFree(ctx, tx, {
        visitId: visit.id,
        doctorId: doctor.userId,
        start: visit.date,
        durationMinutes: visit.duration,
        allowShared: input.allowSharedLink,
      });
    }

    const updated = await tx.visit.updateMany({
      where: { id: visitId, status: visit.status, doctorId: visit.doctorId },
      data: { doctorId: doctor.userId, doctor: doctor.name },
    });
    if (updated.count === 0) throw new ConflictError('This visit was updated by someone else. Refresh and try again.', 'WRITE_CONFLICT');

    await audit(
      ctx,
      {
        action: 'visit.reassign',
        entityType: 'Visit',
        entityId: visitId,
        facilityId: visit.facilityId,
        changes: {
          before: { doctorId: visit.doctorId, doctor: visit.doctor },
          after: { doctorId: doctor.userId, doctor: doctor.name },
        },
        metadata: { reason: input.reason, forced: Boolean(input.force), sharedMeetingLink: Boolean(input.allowSharedLink) },
      },
      tx,
    );
    const email = visit.status === 'Scheduled' ? await queueAppointmentEmail(ctx, tx, visitId, 'updated') : undefined;
    const saved = await tx.visit.findUniqueOrThrow({ where: { id: visitId }, include: { patient: patientSummary } });
    return email ? { ...saved, email } : saved;
  });
  afterCommit((result as { email?: EmailOutcome }).email);
  return result;
}

export interface RescheduleInput {
  date: string; // YYYY-MM-DD, clinic time
  time: string; // HH:mm, clinic time
  duration: number;
  facilityId?: string;
  reason: string;
  force?: boolean;
  allowPast?: boolean;
  allowSharedLink?: boolean;
}

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Moves a scheduled appointment (time, length and/or branch). Same doctor: their
 * leave, hours and other appointments are checked exactly as for a new booking,
 * and the move queues behind online requests for the new branch-day.
 */
export async function rescheduleAppointment(ctx: RequestContext, visitId: string, input: RescheduleInput) {
  const result = await ctx.db.$transaction(async (tx) => {
    const visit = await loadVisit(ctx, tx, visitId);
    if (visit.status !== 'Scheduled') {
      throw new ConflictError(
        visit.status === 'Waiting'
          ? 'The patient has already checked in. Move the visit back to Scheduled first to change its time.'
          : `A ${visit.status.toLowerCase()} visit cannot be moved.`,
        'NOT_RESCHEDULABLE',
      );
    }
    if (ctx.role === 'DOCTOR' && visit.doctorId !== ctx.userId) {
      throw new ForbiddenError(`This visit is assigned to ${visit.doctor || 'another Vaidya'}. Only they or the front desk can move it.`, 'NOT_ASSIGNED_DOCTOR');
    }

    const facilityId = input.facilityId ?? visit.facilityId ?? resolveFacility(ctx);
    if (!ctx.accessibleFacilityIds.includes(facilityId)) throw new ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
    if (facilityId !== visit.facilityId) {
      const exists = await tx.facility.findUnique({ where: { id: facilityId }, select: { id: true } });
      if (!exists) throw new NotFoundError('Branch');
      const records = await tx.prescription.count({ where: { visitId } });
      if (records > 0) throw new ConflictError('This visit already has a prescription, so its branch cannot change.', 'HAS_RECORDS');
    }

    const start = zonedToUtc(input.date, input.time, ctx.timezone);
    // Only a new time is checked: changing just the length of a visit already under way is fine.
    if (start.getTime() !== visit.date.getTime()) assertNotInPast(ctx, input.date, start, input.allowPast);
    if (start.getTime() === visit.date.getTime() && input.duration === visit.duration && facilityId === visit.facilityId) {
      throw new BadRequestError('Nothing changed: the appointment is already at that time.', 'NO_CHANGE');
    }

    if (visit.doctorId) {
      const doctor = await assertDoctorAssignable(ctx, tx, visit.doctorId, facilityId);
      await checkDoctorAvailability(ctx, tx, {
        doctorId: doctor.userId,
        doctorName: doctor.name,
        facilityId,
        start,
        durationMinutes: input.duration,
        excludeVisitId: visit.id,
        force: input.force,
      });
    }
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${slotLockKey(ctx.organizationId, facilityId, input.date)}))`;
    if (visit.isOnline) {
      await assertMeetingLinkFree(ctx, tx, {
        visitId: visit.id,
        doctorId: visit.doctorId,
        start,
        durationMinutes: input.duration,
        allowShared: input.allowSharedLink,
      });
    }

    const updated = await tx.visit.updateMany({
      where: { id: visitId, status: 'Scheduled', date: visit.date, doctorId: visit.doctorId },
      data: { date: start, duration: input.duration, facilityId },
    });
    if (updated.count === 0) throw new ConflictError('This visit was updated by someone else. Refresh and try again.', 'WRITE_CONFLICT');

    const was = zonedParts(visit.date, ctx.timezone);
    await audit(
      ctx,
      {
        action: 'appointment.reschedule',
        entityType: 'Visit',
        entityId: visitId,
        facilityId,
        changes: {
          before: { date: visit.date, local: `${was.year}-${pad(was.month)}-${pad(was.day)} ${pad(was.hour)}:${pad(was.minute)}`, duration: visit.duration, facilityId: visit.facilityId },
          after: { date: start, local: `${input.date} ${input.time}`, duration: input.duration, facilityId },
        },
        metadata: { reason: input.reason, forced: Boolean(input.force), sharedMeetingLink: Boolean(input.allowSharedLink) },
      },
      tx,
    );
    const email = await queueAppointmentEmail(ctx, tx, visitId, 'rescheduled', { previousStart: visit.date });
    const saved = await tx.visit.findUniqueOrThrow({ where: { id: visitId }, include: { patient: patientSummary } });
    return { ...saved, email };
  });
  afterCommit(result.email);
  return result;
}

/** Make a scheduled appointment an online consultation, or in person again. */
export async function setOnline(ctx: RequestContext, visitId: string, input: { isOnline: boolean; allowSharedLink?: boolean }) {
  const result = await ctx.db.$transaction(async (tx) => {
    const visit = await loadVisit(ctx, tx, visitId);
    if (visit.status !== 'Scheduled') {
      throw new ConflictError(`A ${visit.status.toLowerCase()} visit cannot be changed to ${input.isOnline ? 'online' : 'in person'}.`, 'NOT_EDITABLE');
    }
    if (ctx.role === 'DOCTOR' && visit.doctorId !== ctx.userId) {
      throw new ForbiddenError(`This visit is assigned to ${visit.doctor || 'another Vaidya'}. Only they or the front desk can change it.`, 'NOT_ASSIGNED_DOCTOR');
    }
    if (visit.isOnline === input.isOnline) {
      throw new BadRequestError(`This appointment is already ${input.isOnline ? 'online' : 'in person'}.`, 'NO_CHANGE');
    }
    if (input.isOnline) {
      await assertMeetingLinkFree(ctx, tx, {
        visitId: visit.id,
        doctorId: visit.doctorId,
        start: visit.date,
        durationMinutes: visit.duration,
        allowShared: input.allowSharedLink,
      });
    }
    const updated = await tx.visit.updateMany({ where: { id: visitId, status: 'Scheduled', isOnline: visit.isOnline }, data: { isOnline: input.isOnline } });
    if (updated.count === 0) throw new ConflictError('This visit was updated by someone else. Refresh and try again.', 'WRITE_CONFLICT');
    await audit(
      ctx,
      {
        action: 'appointment.online',
        entityType: 'Visit',
        entityId: visitId,
        facilityId: visit.facilityId,
        changes: { before: { isOnline: visit.isOnline }, after: { isOnline: input.isOnline } },
        metadata: { sharedMeetingLink: Boolean(input.allowSharedLink) },
      },
      tx,
    );
    const email = await queueAppointmentEmail(ctx, tx, visitId, 'updated');
    const saved = await tx.visit.findUniqueOrThrow({ where: { id: visitId }, include: { patient: patientSummary } });
    return { ...saved, email };
  });
  afterCommit(result.email);
  return result;
}
