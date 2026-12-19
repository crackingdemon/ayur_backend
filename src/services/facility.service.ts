import type { RequestContext } from '../auth/context';
import { audit, diffFields } from '../lib/audit';
import { ConflictError, ForbiddenError, NotFoundError } from '../lib/errors';
import type { TenantTx } from '../lib/tenantDb';
import { pickBranchCode } from './patientCode.service';
import { isValidTimeZone } from '../lib/time';
import { BadRequestError } from '../lib/errors';

export interface FacilityInput {
  name: string;
  type?: string;
  address?: string;
  phone?: string;
  /** Listed on the public booking page. */
  onlineBooking?: boolean;
  /** Code used in patient IDs; made from the name when not given. */
  code?: string;
}

/** Refuses a code another branch of the clinic already uses (codes keep patient IDs apart). */
async function assertCodeFree(tx: TenantTx, code: string, exceptFacilityId?: string) {
  const other = await tx.facility.findFirst({
    where: { code, ...(exceptFacilityId ? { id: { not: exceptFacilityId } } : {}) },
    select: { name: true },
  });
  if (other) throw new ConflictError(`${other.name} already uses the code ${code}. Pick another one.`, 'BRANCH_CODE_TAKEN');
}

/** Branches the caller may use (ADMIN: all branches of the clinic). */
export async function listAccessibleFacilities(ctx: RequestContext) {
  const [facilities, primaryRows] = await Promise.all([
    ctx.db.facility.findMany({
      where: ctx.allFacilities ? {} : { id: { in: ctx.accessibleFacilityIds } },
      orderBy: { createdAt: 'asc' },
    }),
    ctx.db.userFacilityAccess.findMany({ where: { userId: ctx.userId, isPrimary: true }, select: { facilityId: true } }),
  ]);
  const primary = new Set(primaryRows.map((p) => p.facilityId));
  return facilities.map((f) => ({ ...f, isPrimary: primary.has(f.id) }));
}

export async function createFacility(ctx: RequestContext, data: FacilityInput) {
  return ctx.db.$transaction(async (tx) => {
    // One branch created at a time per clinic, so an automatic code cannot be taken twice.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`branch-code:${ctx.organizationId}`}))`;
    let code = data.code;
    if (code) await assertCodeFree(tx, code);
    else code = pickBranchCode(data.name, (await tx.facility.findMany({ select: { code: true } })).map((f) => f.code));
    const facility = await tx.facility.create({
      data: {
        organizationId: ctx.organizationId,
        name: data.name,
        code,
        type: data.type || 'CLINIC',
        address: data.address ?? null,
        phone: data.phone ?? null,
        onlineBooking: data.onlineBooking ?? true,
      },
    });
    // Creator gets explicit access (matters if their role is later changed from ADMIN).
    await tx.userFacilityAccess.upsert({
      where: { userId_facilityId: { userId: ctx.userId, facilityId: facility.id } },
      create: { organizationId: ctx.organizationId, userId: ctx.userId, facilityId: facility.id },
      update: {},
    });
    await audit(ctx, { action: 'facility.create', entityType: 'Facility', entityId: facility.id, facilityId: facility.id, changes: { after: { ...data, code } } }, tx);
    return facility;
  });
}

export async function updateFacility(ctx: RequestContext, facilityId: string, data: Partial<FacilityInput>) {
  return ctx.db.$transaction(async (tx) => {
    const before = await tx.facility.findUnique({ where: { id: facilityId } });
    if (!before) throw new NotFoundError('Branch');
    if (data.code && data.code !== before.code) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`branch-code:${ctx.organizationId}`}))`;
      await assertCodeFree(tx, data.code, facilityId);
    }
    const updated = await tx.facility.update({ where: { id: facilityId }, data });
    await audit(
      ctx,
      {
        action: 'facility.update',
        entityType: 'Facility',
        entityId: facilityId,
        facilityId,
        changes: diffFields(before as Record<string, unknown>, data as Record<string, unknown>, ['name', 'code', 'type', 'address', 'phone', 'onlineBooking']),
      },
      tx,
    );
    return updated;
  });
}

/** Marks the user's preferred branch. Only branches they can access. */
export async function setPrimaryFacility(ctx: RequestContext, facilityId: string) {
  if (!ctx.accessibleFacilityIds.includes(facilityId)) {
    throw new ForbiddenError('You do not have access to this branch.', 'FACILITY_FORBIDDEN');
  }
  await ctx.db.$transaction(async (tx) => {
    await tx.userFacilityAccess.updateMany({ where: { userId: ctx.userId, isPrimary: true }, data: { isPrimary: false } });
    // ADMINs may not have an explicit row for every branch; nothing to mark then.
    await tx.userFacilityAccess.updateMany({ where: { userId: ctx.userId, facilityId }, data: { isPrimary: true } });
  });
}

// ── Clinic (organization) profile ────────────────────────────────────────────
// Organization is not a clinic-scoped *row* model (it IS the clinic), so it is
// read via the member relation instead of the scoped client.
export async function getOrganization(ctx: RequestContext) {
  const member = await ctx.db.organizationMember.findUnique({
    where: { userId_organizationId: { userId: ctx.userId, organizationId: ctx.organizationId } },
    select: { organization: { select: { id: true, name: true, address: true, slug: true, timezone: true, createdAt: true } } },
  });
  if (!member) throw new NotFoundError('Clinic');
  return member.organization;
}

export async function updateOrganization(
  ctx: RequestContext,
  data: { name?: string; address?: string | null; timezone?: string },
) {
  if (data.timezone && !isValidTimeZone(data.timezone)) {
    throw new BadRequestError('Unknown timezone', 'BAD_TIMEZONE');
  }
  return ctx.db.$transaction(async (tx) => {
    const before = await getOrganization(ctx);
    // Update through the member relation so the write is pinned to this clinic.
    const member = await tx.organizationMember.update({
      where: { userId_organizationId: { userId: ctx.userId, organizationId: ctx.organizationId } },
      data: { organization: { update: data } },
      select: { organization: { select: { id: true, name: true, address: true, slug: true, timezone: true } } },
    });
    await audit(
      ctx,
      {
        action: 'organization.update',
        entityType: 'Organization',
        entityId: ctx.organizationId,
        changes: diffFields(before as Record<string, unknown>, data as Record<string, unknown>, ['name', 'address', 'timezone']),
      },
      tx,
    );
    return member.organization;
  });
}
