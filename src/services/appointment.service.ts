import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/context';
import { canAccessFacility, facilityScope } from '../auth/context';
import { audit } from '../lib/audit';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../lib/errors';
import { pageMeta, paginate, type Pagination } from '../lib/http';
import { zonedDayRange, zonedToUtc } from '../lib/time';
import { assertDoctorAssignable, checkDoctorAvailability } from './doctorAssignment.service';
import { slotLockKey } from './onlineBooking.service';
import { TRANSITIONS, assertAssignedOrAdmin, loadVisit, type VisitStatus } from './visit.rules';

const patientSummary = { select: { id: true, name: true, age: true, gender: true, phone: true } } as const;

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
  bookingRequestId?: string;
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

  return ctx.db.$transaction(async (tx) => {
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
      const patient = await tx.patient.create({
        data: { organizationId: ctx.organizationId, name: input.name, phone: input.phone, age: input.age, gender: input.gender },
      });
      patientId = patient.id;
      await audit(ctx, { action: 'patient.create', entityType: 'Patient', entityId: patient.id, facilityId, metadata: { via: 'booking' } }, tx);
    } else {
      if (!input.patientId) throw new BadRequestError('Select an existing patient.', 'PATIENT_REQUIRED');
      // Scoped client: another clinic's patient id simply is not found.
      const patient = await tx.patient.findFirst({ where: { id: input.patientId, deletedAt: null }, select: { id: true } });
      if (!patient) throw new NotFoundError('Patient');
      patientId = patient.id;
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
        changes: { after: { patientId, doctorId: doctor.userId, date: start, duration: input.duration, reason: input.reason } },
        metadata: { forced: Boolean(input.force), bookingRequestId: input.bookingRequestId },
      },
      tx,
    );
    return visit;
  });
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
  return ctx.db.$transaction(async (tx) => {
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
    return tx.visit.findUnique({ where: { id: visitId }, include: { patient: patientSummary } });
  });
}

export async function reassignDoctor(
  ctx: RequestContext,
  visitId: string,
  input: { doctorId: string; reason: string; force?: boolean },
) {
  return ctx.db.$transaction(async (tx) => {
    const visit = await loadVisit(ctx, tx, visitId);
    if (!['Scheduled', 'Waiting', 'In Consultation'].includes(visit.status)) {
      throw new ConflictError(`A ${visit.status.toLowerCase()} visit cannot be reassigned.`, 'NOT_REASSIGNABLE');
    }
    if (ctx.role === 'DOCTOR' && input.doctorId !== ctx.userId) {
      throw new ForbiddenError('Doctors can only take a visit over themselves.', 'DOCTOR_SELF_ONLY');
    }
    if (visit.doctorId === input.doctorId) {
      throw new BadRequestError('The visit is already assigned to this doctor.', 'NO_CHANGE');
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
        metadata: { reason: input.reason, forced: Boolean(input.force) },
      },
      tx,
    );
    return tx.visit.findUnique({ where: { id: visitId }, include: { patient: patientSummary } });
  });
}
