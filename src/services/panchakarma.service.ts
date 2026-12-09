import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/context';
import { canAccessFacility, facilityScope } from '../auth/context';
import { audit } from '../lib/audit';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../lib/errors';
import { addDays, isDateString } from '../lib/time';
import { assertAssignedOrAdmin, loadVisit } from './visit.rules';

export const DAY_STATUSES = ['Pending', 'Completed', 'Missed'] as const;

const include = {
  patient: { select: { id: true, name: true, phone: true } },
  facility: { select: { id: true, name: true } },
  days: { orderBy: { dayNumber: 'asc' } },
} satisfies Prisma.PanchakarmaTreatmentInclude;

export async function listTreatments(ctx: RequestContext, f: { status?: string; patientId?: string; facilityId?: string }) {
  const and: Prisma.PanchakarmaTreatmentWhereInput[] = [facilityScope(ctx) as Prisma.PanchakarmaTreatmentWhereInput];
  if (f.status) and.push({ status: f.status });
  if (f.patientId) and.push({ patientId: f.patientId });
  if (f.facilityId) and.push({ facilityId: f.facilityId });
  return ctx.db.panchakarmaTreatment.findMany({ where: { AND: and }, include, orderBy: { createdAt: 'desc' }, take: 200 });
}

async function loadTreatment(ctx: RequestContext, id: string) {
  const t = await ctx.db.panchakarmaTreatment.findUnique({ where: { id }, include });
  if (!t || !canAccessFacility(ctx, t.facilityId)) throw new NotFoundError('Treatment');
  return t;
}

export const getTreatment = loadTreatment;

export interface CreateTreatmentInput {
  patientId: string;
  visitId?: string;
  facilityId?: string;
  name: string;
  startDate?: string; // YYYY-MM-DD
  totalDays: number;
  days?: { dayNumber: number; notes?: string }[];
}

export async function createTreatment(ctx: RequestContext, input: CreateTreatmentInput) {
  const days = input.days?.length
    ? input.days
    : Array.from({ length: input.totalDays }, (_, i) => ({ dayNumber: i + 1, notes: undefined as string | undefined }));
  const numbers = new Set(days.map((d) => d.dayNumber));
  if (numbers.size !== days.length || days.some((d) => d.dayNumber < 1 || d.dayNumber > input.totalDays)) {
    throw new BadRequestError(`Day numbers must be unique and between 1 and ${input.totalDays}.`, 'BAD_DAYS');
  }
  if (input.startDate && !isDateString(input.startDate)) throw new BadRequestError('Start date must be YYYY-MM-DD.', 'BAD_DATE');

  return ctx.db.$transaction(async (tx) => {
    const patient = await tx.patient.findFirst({ where: { id: input.patientId, deletedAt: null }, select: { id: true } });
    if (!patient) throw new NotFoundError('Patient');

    let facilityId = input.facilityId ?? ctx.facilityId;
    if (input.visitId) {
      const visit = await loadVisit(ctx, tx, input.visitId, input.patientId);
      assertAssignedOrAdmin(ctx, visit, 'start a treatment plan for this visit');
      facilityId = visit.facilityId ?? facilityId;
    }
    if (facilityId) {
      if (!canAccessFacility(ctx, facilityId)) throw new ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
      const exists = await tx.facility.findUnique({ where: { id: facilityId }, select: { id: true } });
      if (!exists) throw new NotFoundError('Branch');
    }

    const treatment = await tx.panchakarmaTreatment.create({
      data: {
        organizationId: ctx.organizationId,
        patientId: input.patientId,
        visitId: input.visitId ?? null,
        facilityId: facilityId ?? null,
        name: input.name,
        startDate: input.startDate ? new Date(`${input.startDate}T00:00:00.000Z`) : null,
        totalDays: input.totalDays,
      },
    });
    await tx.panchakarmaDay.createMany({
      data: days.map((d) => ({
        organizationId: ctx.organizationId,
        treatmentId: treatment.id,
        dayNumber: d.dayNumber,
        notes: d.notes ?? '',
        date: input.startDate ? new Date(`${addDays(input.startDate, d.dayNumber - 1)}T00:00:00.000Z`) : null,
      })),
    });
    await audit(
      ctx,
      {
        action: 'panchakarma.create',
        entityType: 'PanchakarmaTreatment',
        entityId: treatment.id,
        facilityId,
        changes: { after: { name: input.name, totalDays: input.totalDays, patientId: input.patientId, visitId: input.visitId ?? null } },
      },
      tx,
    );
    return tx.panchakarmaTreatment.findUnique({ where: { id: treatment.id }, include });
  });
}

export async function updateDay(
  ctx: RequestContext,
  treatmentId: string,
  dayId: string,
  input: { status: (typeof DAY_STATUSES)[number]; notes?: string },
) {
  const treatment = await loadTreatment(ctx, treatmentId);
  if (treatment.status !== 'Active') {
    throw new ConflictError(`This treatment is ${treatment.status.toLowerCase()}; its days can no longer be changed.`, 'TREATMENT_CLOSED');
  }
  const before = treatment.days.find((d) => d.id === dayId);
  if (!before) throw new NotFoundError('Treatment day');

  return ctx.db.$transaction(async (tx) => {
    // `treatmentId` in the filter: a day of another treatment can never be edited through this URL.
    const result = await tx.panchakarmaDay.updateMany({
      where: { id: dayId, treatmentId },
      data: { status: input.status, ...(input.notes !== undefined ? { notes: input.notes } : {}) },
    });
    if (result.count === 0) throw new NotFoundError('Treatment day');
    await audit(
      ctx,
      {
        action: 'panchakarma.day.update',
        entityType: 'PanchakarmaTreatment',
        entityId: treatmentId,
        facilityId: treatment.facilityId,
        changes: {
          before: { dayNumber: before.dayNumber, status: before.status, notes: before.notes },
          after: { dayNumber: before.dayNumber, status: input.status, notes: input.notes ?? before.notes },
        },
      },
      tx,
    );
    return tx.panchakarmaDay.findUnique({ where: { id: dayId } });
  });
}

export async function setTreatmentStatus(ctx: RequestContext, id: string, status: 'Completed' | 'Cancelled') {
  const treatment = await loadTreatment(ctx, id);
  if (treatment.status === status) return { success: true, treatment };
  if (treatment.status !== 'Active') {
    throw new ConflictError(`This treatment is already ${treatment.status.toLowerCase()}.`, 'TREATMENT_CLOSED');
  }
  return ctx.db.$transaction(async (tx) => {
    const result = await tx.panchakarmaTreatment.updateMany({ where: { id, status: 'Active' }, data: { status } });
    if (result.count === 0) throw new ConflictError('This treatment was changed by someone else.', 'WRITE_CONFLICT');
    await audit(
      ctx,
      {
        action: status === 'Completed' ? 'panchakarma.complete' : 'panchakarma.cancel',
        entityType: 'PanchakarmaTreatment',
        entityId: id,
        facilityId: treatment.facilityId,
        changes: { before: { status: 'Active' }, after: { status } },
      },
      tx,
    );
    return { success: true, treatment: await tx.panchakarmaTreatment.findUnique({ where: { id }, include }) };
  });
}
