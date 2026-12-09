import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/context';
import { facilityScope, hasPermission } from '../auth/context';
import { audit, diffFields } from '../lib/audit';
import { NotFoundError } from '../lib/errors';
import { pageMeta, paginate, type Pagination } from '../lib/http';
import { assertAssignedOrAdmin, assertClinicallyWritable, loadVisit } from './visit.rules';

export const PATIENT_FIELDS = [
  'name',
  'age',
  'gender',
  'phone',
  'bloodGroup',
  'allergies',
  'pastHistory',
  'drugHistory',
  'personalHistory',
  'familyHistory',
] as const;

export type PatientInput = {
  name: string;
  age: number;
  gender: string;
  phone: string;
  bloodGroup?: string;
  allergies?: string;
  pastHistory?: string;
  drugHistory?: string;
  personalHistory?: string;
  familyHistory?: string;
};

export async function listPatients(ctx: RequestContext, p: Pagination, search?: string) {
  const where: Prisma.PatientWhereInput = { deletedAt: null };
  if (search) {
    where.OR = [
      { name: { contains: search, mode: 'insensitive' } },
      { phone: { contains: search } },
    ];
  }
  const [data, total] = await Promise.all([
    ctx.db.patient.findMany({
      where,
      ...paginate(p),
      orderBy: { updatedAt: 'desc' },
      include: { visits: { where: facilityScope(ctx), take: 1, orderBy: { date: 'desc' } } },
    }),
    ctx.db.patient.count({ where }),
  ]);
  return { data, meta: pageMeta(p, total) };
}

export async function getPatient(ctx: RequestContext, id: string) {
  const withEmr = hasPermission(ctx, 'emr:read');
  const patient = await ctx.db.patient.findFirst({
    where: { id, deletedAt: null },
    include: {
      visits: {
        where: facilityScope(ctx),
        orderBy: { date: 'desc' },
        include: withEmr
          ? { modernEMR: true, ayurvedicEMR: true, diagnosis: true, prescription: { select: { id: true, status: true } } }
          : { prescription: { select: { id: true, status: true } } },
      },
    },
  });
  if (!patient) throw new NotFoundError('Patient');
  await audit(ctx, { action: 'patient.view', entityType: 'Patient', entityId: id, metadata: { withEmr } });
  return patient;
}

export async function createPatient(ctx: RequestContext, data: PatientInput) {
  return ctx.db.$transaction(async (tx) => {
    const patient = await tx.patient.create({ data: { ...data, organizationId: ctx.organizationId } });
    await audit(ctx, { action: 'patient.create', entityType: 'Patient', entityId: patient.id }, tx);
    return patient;
  });
}

export type PatientUpdate = {
  [K in keyof PatientInput]?: undefined extends PatientInput[K] ? PatientInput[K] | null : PatientInput[K];
};

export async function updatePatient(ctx: RequestContext, id: string, data: PatientUpdate) {
  return ctx.db.$transaction(async (tx) => {
    const before = await tx.patient.findFirst({ where: { id, deletedAt: null } });
    if (!before) throw new NotFoundError('Patient');
    const updated = await tx.patient.update({ where: { id }, data });
    await audit(
      ctx,
      {
        action: 'patient.update',
        entityType: 'Patient',
        entityId: id,
        changes: diffFields(before as unknown as Record<string, unknown>, data as Record<string, unknown>, PATIENT_FIELDS),
      },
      tx,
    );
    return updated;
  });
}

// ── Clinical notes per visit ─────────────────────────────────────────────────

export const MODERN_EMR_FIELDS = ['chiefComplaints', 'hpi', 'pulse', 'bp', 'temp', 'systemicExam', 'investigations'] as const;
export const AYURVEDIC_EMR_FIELDS = [
  'prakruti', 'vikruti', 'sara', 'samhanana', 'pramana', 'satmya', 'satva', 'aharaShakti', 'vyayamaShakti', 'vaya',
  'nadi', 'mootra', 'mala', 'jihva', 'shabda', 'sparsha', 'drik', 'aakruti', 'vata', 'pitta', 'kapha', 'affectedDhatu',
  'srotodushtiType', 'agni', 'ama', 'kostha', 'nidana',
] as const;
export const DIAGNOSIS_FIELDS = ['provisional', 'differential', 'ayurvedicDiagnosis', 'samprapti', 'chikitsa'] as const;

type EmrKind = 'modernEMR' | 'ayurvedicEMR' | 'diagnosis';

const FIELDS: Record<EmrKind, readonly string[]> = {
  modernEMR: MODERN_EMR_FIELDS,
  ayurvedicEMR: AYURVEDIC_EMR_FIELDS,
  diagnosis: DIAGNOSIS_FIELDS,
};

/**
 * Writes clinical notes to ONE specific visit, which must belong to the patient
 * in the URL, be open (not completed/cancelled) and be assigned to the caller
 * (or the caller is an ADMIN). Before/after of every change is kept in the
 * audit log (= version history).
 */
export async function upsertClinicalRecord(
  ctx: RequestContext,
  kind: EmrKind,
  patientId: string,
  visitId: string,
  data: Record<string, unknown>,
) {
  return ctx.db.$transaction(async (tx) => {
    const visit = await loadVisit(ctx, tx, visitId, patientId);
    assertClinicallyWritable(visit);
    assertAssignedOrAdmin(ctx, visit, 'edit clinical notes');

    // `data` was validated by a strict per-kind zod schema in the route.
    const keys = { visitId, organizationId: ctx.organizationId };
    let before: Record<string, unknown> | null;
    let saved: Record<string, unknown>;
    switch (kind) {
      case 'modernEMR':
        before = await tx.modernEMR.findUnique({ where: { visitId } });
        saved = await tx.modernEMR.upsert({
          where: { visitId },
          create: { ...(data as Prisma.ModernEMRUncheckedUpdateInput), ...keys } as Prisma.ModernEMRUncheckedCreateInput,
          update: data as Prisma.ModernEMRUncheckedUpdateInput,
        });
        break;
      case 'ayurvedicEMR':
        before = await tx.ayurvedicEMR.findUnique({ where: { visitId } });
        saved = await tx.ayurvedicEMR.upsert({
          where: { visitId },
          create: { ...(data as Prisma.AyurvedicEMRUncheckedUpdateInput), ...keys } as Prisma.AyurvedicEMRUncheckedCreateInput,
          update: data as Prisma.AyurvedicEMRUncheckedUpdateInput,
        });
        break;
      case 'diagnosis':
        before = await tx.diagnosis.findUnique({ where: { visitId } });
        saved = await tx.diagnosis.upsert({
          where: { visitId },
          create: { ...(data as Prisma.DiagnosisUncheckedUpdateInput), ...keys } as Prisma.DiagnosisUncheckedCreateInput,
          update: data as Prisma.DiagnosisUncheckedUpdateInput,
        });
        break;
    }

    await audit(
      ctx,
      {
        action: `${kind}.${before ? 'update' : 'create'}`,
        entityType: kind,
        entityId: visitId,
        facilityId: visit.facilityId,
        changes: diffFields(before, data, FIELDS[kind]),
      },
      tx,
    );
    return saved;
  });
}

export async function getPatientHistory(ctx: RequestContext, patientId: string, p: Pagination) {
  const patient = await ctx.db.patient.findFirst({ where: { id: patientId, deletedAt: null }, select: { id: true } });
  if (!patient) throw new NotFoundError('Patient');
  const withEmr = hasPermission(ctx, 'emr:read');
  const where: Prisma.VisitWhereInput = { AND: [{ patientId }, facilityScope(ctx)] };
  const [data, total] = await Promise.all([
    ctx.db.visit.findMany({
      where,
      ...paginate(p),
      orderBy: { date: 'desc' },
      include: {
        ...(withEmr ? { ayurvedicEMR: true, diagnosis: true } : {}),
        prescription: { include: { items: { include: { inventory: true } } } },
      },
    }),
    ctx.db.visit.count({ where }),
  ]);
  await audit(ctx, { action: 'patient.history.view', entityType: 'Patient', entityId: patientId, metadata: { page: p.page } });
  return { data, meta: pageMeta(p, total) };
}
