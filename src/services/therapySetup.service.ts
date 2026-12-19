import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/context';
import { canAccessFacility, facilityScope } from '../auth/context';
import type { TenantTx } from '../lib/tenantDb';
import { audit } from '../lib/audit';
import { ConflictError, ForbiddenError, NotFoundError } from '../lib/errors';
import { paiseToDecimalString, toPaise } from '../lib/money';

/**
 * Treatment-centre setup: the therapy list (what the centre offers), therapists
 * (who gives therapies; not logins) and therapy rooms (where, per branch).
 *
 * Nothing here is ever deleted: archiving hides an entry from new plans and
 * schedules, while past sessions keep pointing at it. Active entries must have
 * distinct names (case-insensitive) — rooms per branch — so a schedule is never
 * ambiguous. Name checks run under a per-clinic advisory lock, so two admins
 * creating "Abhyanga" at the same moment cannot both succeed.
 */

export const THERAPY_PHASES = ['Purvakarma', 'Pradhanakarma', 'Paschatkarma', 'Other'] as const;
export const STAFF_GENDERS = ['Male', 'Female', 'Other'] as const;
export type TherapyPhase = (typeof THERAPY_PHASES)[number];
export type StaffGender = (typeof STAFF_GENDERS)[number];

const lock = (tx: TenantTx, key: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
const money = (v: unknown) => (v === null || v === undefined ? null : Number(v));

async function assertBranch(ctx: RequestContext, tx: TenantTx, facilityId: string) {
  if (!canAccessFacility(ctx, facilityId)) throw new ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
  const exists = await tx.facility.findUnique({ where: { id: facilityId }, select: { id: true } });
  if (!exists) throw new NotFoundError('Branch');
}

// ─── Therapies ──────────────────────────────────────────────────────────────

export interface TherapyInput {
  name: string;
  phase: TherapyPhase;
  durationMinutes: number;
  price?: number | null;
  material?: string | null;
  description?: string | null;
}

export function listTherapies(ctx: RequestContext, opts: { includeArchived?: boolean } = {}) {
  return ctx.db.therapy.findMany({
    where: opts.includeArchived ? {} : { active: true },
    orderBy: [{ active: 'desc' }, { name: 'asc' }],
  });
}

async function loadTherapy(tx: TenantTx, id: string) {
  const t = await tx.therapy.findUnique({ where: { id } });
  if (!t) throw new NotFoundError('Therapy');
  return t;
}

async function assertTherapyNameFree(tx: TenantTx, name: string, exceptId?: string) {
  const clash = await tx.therapy.findFirst({
    where: { active: true, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  if (clash) throw new ConflictError(`There is already a therapy called "${name}".`, 'THERAPY_NAME_TAKEN');
}

const therapySnapshot = (t: { name: string; phase: string; durationMinutes: number; price: unknown; material: string | null; description: string | null }) => ({
  name: t.name,
  phase: t.phase,
  durationMinutes: t.durationMinutes,
  price: money(t.price),
  material: t.material,
  description: t.description,
});

function therapyData(input: TherapyInput) {
  return {
    name: input.name,
    phase: input.phase,
    durationMinutes: input.durationMinutes,
    price: input.price === null || input.price === undefined ? null : paiseToDecimalString(toPaise(input.price)),
    material: input.material ?? null,
    description: input.description ?? null,
  };
}

export async function createTherapy(ctx: RequestContext, input: TherapyInput) {
  return ctx.db.$transaction(async (tx) => {
    await lock(tx, `therapy-name:${ctx.organizationId}`);
    await assertTherapyNameFree(tx, input.name);
    const t = await tx.therapy.create({ data: { organizationId: ctx.organizationId, ...therapyData(input) } });
    await audit(ctx, { action: 'therapy.create', entityType: 'Therapy', entityId: t.id, changes: { after: therapySnapshot(t) } }, tx);
    return t;
  });
}

export async function updateTherapy(ctx: RequestContext, id: string, input: TherapyInput) {
  return ctx.db.$transaction(async (tx) => {
    await lock(tx, `therapy-name:${ctx.organizationId}`);
    const before = await loadTherapy(tx, id);
    if (before.active) await assertTherapyNameFree(tx, input.name, id);
    const t = await tx.therapy.update({ where: { id }, data: therapyData(input) });
    await audit(ctx, { action: 'therapy.update', entityType: 'Therapy', entityId: id, changes: { before: therapySnapshot(before), after: therapySnapshot(t) } }, tx);
    return t;
  });
}

export async function setTherapyActive(ctx: RequestContext, id: string, active: boolean) {
  return ctx.db.$transaction(async (tx) => {
    await lock(tx, `therapy-name:${ctx.organizationId}`);
    const before = await loadTherapy(tx, id);
    if (before.active === active) return before;
    if (active) await assertTherapyNameFree(tx, before.name, id);
    const t = await tx.therapy.update({ where: { id }, data: { active } });
    await audit(
      ctx,
      { action: active ? 'therapy.restore' : 'therapy.archive', entityType: 'Therapy', entityId: id, changes: { before: { active: before.active }, after: { active } } },
      tx,
    );
    return t;
  });
}

// ─── Therapists ─────────────────────────────────────────────────────────────

export interface TherapistInput {
  name: string;
  gender: StaffGender;
  phone?: string | null;
  /** Branch; null = works at every branch. */
  facilityId?: string | null;
}

const therapistInclude = { facility: { select: { id: true, name: true } } } satisfies Prisma.TherapistInclude;

export function listTherapists(ctx: RequestContext, opts: { includeArchived?: boolean; facilityId?: string } = {}) {
  const and: Prisma.TherapistWhereInput[] = [facilityScope(ctx) as Prisma.TherapistWhereInput];
  if (!opts.includeArchived) and.push({ active: true });
  if (opts.facilityId) and.push({ OR: [{ facilityId: opts.facilityId }, { facilityId: null }] });
  return ctx.db.therapist.findMany({ where: { AND: and }, include: therapistInclude, orderBy: [{ active: 'desc' }, { name: 'asc' }] });
}

async function loadTherapist(ctx: RequestContext, tx: TenantTx, id: string) {
  const t = await tx.therapist.findUnique({ where: { id }, include: therapistInclude });
  if (!t || !canAccessFacility(ctx, t.facilityId)) throw new NotFoundError('Therapist');
  return t;
}

async function assertTherapistNameFree(tx: TenantTx, name: string, exceptId?: string) {
  const clash = await tx.therapist.findFirst({
    where: { active: true, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  if (clash) {
    throw new ConflictError(`There is already a therapist called "${name}". Add a surname or initial to tell them apart.`, 'THERAPIST_NAME_TAKEN');
  }
}

const therapistSnapshot = (t: { name: string; gender: string; phone: string | null; facilityId: string | null }) => ({
  name: t.name,
  gender: t.gender,
  phone: t.phone,
  facilityId: t.facilityId,
});

export async function createTherapist(ctx: RequestContext, input: TherapistInput) {
  return ctx.db.$transaction(async (tx) => {
    if (input.facilityId) await assertBranch(ctx, tx, input.facilityId);
    await lock(tx, `therapist-name:${ctx.organizationId}`);
    await assertTherapistNameFree(tx, input.name);
    const t = await tx.therapist.create({
      data: { organizationId: ctx.organizationId, name: input.name, gender: input.gender, phone: input.phone ?? null, facilityId: input.facilityId ?? null },
      include: therapistInclude,
    });
    await audit(ctx, { action: 'therapist.create', entityType: 'Therapist', entityId: t.id, facilityId: t.facilityId, changes: { after: therapistSnapshot(t) } }, tx);
    return t;
  });
}

export async function updateTherapist(ctx: RequestContext, id: string, input: TherapistInput) {
  return ctx.db.$transaction(async (tx) => {
    if (input.facilityId) await assertBranch(ctx, tx, input.facilityId);
    await lock(tx, `therapist-name:${ctx.organizationId}`);
    const before = await loadTherapist(ctx, tx, id);
    if (before.active) await assertTherapistNameFree(tx, input.name, id);
    const t = await tx.therapist.update({
      where: { id },
      data: { name: input.name, gender: input.gender, phone: input.phone ?? null, facilityId: input.facilityId ?? null },
      include: therapistInclude,
    });
    await audit(
      ctx,
      { action: 'therapist.update', entityType: 'Therapist', entityId: id, facilityId: t.facilityId, changes: { before: therapistSnapshot(before), after: therapistSnapshot(t) } },
      tx,
    );
    return t;
  });
}

export async function setTherapistActive(ctx: RequestContext, id: string, active: boolean) {
  return ctx.db.$transaction(async (tx) => {
    await lock(tx, `therapist-name:${ctx.organizationId}`);
    const before = await loadTherapist(ctx, tx, id);
    if (before.active === active) return before;
    if (active) await assertTherapistNameFree(tx, before.name, id);
    const t = await tx.therapist.update({ where: { id }, data: { active }, include: therapistInclude });
    await audit(
      ctx,
      {
        action: active ? 'therapist.restore' : 'therapist.archive',
        entityType: 'Therapist',
        entityId: id,
        facilityId: t.facilityId,
        changes: { before: { active: before.active }, after: { active } },
      },
      tx,
    );
    return t;
  });
}

// ─── Therapy rooms ──────────────────────────────────────────────────────────

export interface RoomInput {
  name: string;
  facilityId: string;
}

const roomInclude = { facility: { select: { id: true, name: true } } } satisfies Prisma.TherapyRoomInclude;

/** Rooms always belong to a branch, so the scope has no "clinic-wide" (null) case. */
function roomScope(ctx: RequestContext): Prisma.TherapyRoomWhereInput {
  if (ctx.facilityId) return { facilityId: ctx.facilityId };
  if (ctx.allFacilities) return {};
  return { facilityId: { in: ctx.accessibleFacilityIds } };
}

export function listRooms(ctx: RequestContext, opts: { includeArchived?: boolean; facilityId?: string } = {}) {
  const and: Prisma.TherapyRoomWhereInput[] = [roomScope(ctx)];
  if (!opts.includeArchived) and.push({ active: true });
  if (opts.facilityId) and.push({ facilityId: opts.facilityId });
  return ctx.db.therapyRoom.findMany({ where: { AND: and }, include: roomInclude, orderBy: [{ active: 'desc' }, { name: 'asc' }] });
}

async function loadRoom(ctx: RequestContext, tx: TenantTx, id: string) {
  const r = await tx.therapyRoom.findUnique({ where: { id }, include: roomInclude });
  if (!r || !canAccessFacility(ctx, r.facilityId)) throw new NotFoundError('Room');
  return r;
}

async function assertRoomNameFree(tx: TenantTx, facilityId: string, name: string, exceptId?: string) {
  const clash = await tx.therapyRoom.findFirst({
    where: { active: true, facilityId, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  if (clash) throw new ConflictError(`This branch already has a room called "${name}".`, 'ROOM_NAME_TAKEN');
}

export async function createRoom(ctx: RequestContext, input: RoomInput) {
  return ctx.db.$transaction(async (tx) => {
    await assertBranch(ctx, tx, input.facilityId);
    await lock(tx, `therapy-room-name:${ctx.organizationId}`);
    await assertRoomNameFree(tx, input.facilityId, input.name);
    const r = await tx.therapyRoom.create({ data: { organizationId: ctx.organizationId, name: input.name, facilityId: input.facilityId }, include: roomInclude });
    await audit(ctx, { action: 'therapy-room.create', entityType: 'TherapyRoom', entityId: r.id, facilityId: r.facilityId, changes: { after: { name: r.name } } }, tx);
    return r;
  });
}

export async function updateRoom(ctx: RequestContext, id: string, input: RoomInput) {
  return ctx.db.$transaction(async (tx) => {
    await assertBranch(ctx, tx, input.facilityId);
    await lock(tx, `therapy-room-name:${ctx.organizationId}`);
    const before = await loadRoom(ctx, tx, id);
    if (before.facilityId !== input.facilityId) {
      const used = await tx.panchakarmaSession.count({ where: { roomId: id } });
      if (used) throw new ConflictError('This room already has sessions booked, so it cannot move to another branch. Archive it and add a new room instead.', 'ROOM_IN_USE');
    }
    if (before.active) await assertRoomNameFree(tx, input.facilityId, input.name, id);
    const r = await tx.therapyRoom.update({ where: { id }, data: { name: input.name, facilityId: input.facilityId }, include: roomInclude });
    await audit(
      ctx,
      {
        action: 'therapy-room.update',
        entityType: 'TherapyRoom',
        entityId: id,
        facilityId: r.facilityId,
        changes: { before: { name: before.name, facilityId: before.facilityId }, after: { name: r.name, facilityId: r.facilityId } },
      },
      tx,
    );
    return r;
  });
}

export async function setRoomActive(ctx: RequestContext, id: string, active: boolean) {
  return ctx.db.$transaction(async (tx) => {
    await lock(tx, `therapy-room-name:${ctx.organizationId}`);
    const before = await loadRoom(ctx, tx, id);
    if (before.active === active) return before;
    if (active) await assertRoomNameFree(tx, before.facilityId, before.name, id);
    const r = await tx.therapyRoom.update({ where: { id }, data: { active }, include: roomInclude });
    await audit(
      ctx,
      {
        action: active ? 'therapy-room.restore' : 'therapy-room.archive',
        entityType: 'TherapyRoom',
        entityId: id,
        facilityId: r.facilityId,
        changes: { before: { active: before.active }, after: { active } },
      },
      tx,
    );
    return r;
  });
}
