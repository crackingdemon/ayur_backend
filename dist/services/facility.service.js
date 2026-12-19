"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listAccessibleFacilities = listAccessibleFacilities;
exports.createFacility = createFacility;
exports.updateFacility = updateFacility;
exports.setPrimaryFacility = setPrimaryFacility;
exports.getOrganization = getOrganization;
exports.updateOrganization = updateOrganization;
const audit_1 = require("../lib/audit");
const errors_1 = require("../lib/errors");
const patientCode_service_1 = require("./patientCode.service");
const time_1 = require("../lib/time");
const errors_2 = require("../lib/errors");
/** Refuses a code another branch of the clinic already uses (codes keep patient IDs apart). */
async function assertCodeFree(tx, code, exceptFacilityId) {
    const other = await tx.facility.findFirst({
        where: { code, ...(exceptFacilityId ? { id: { not: exceptFacilityId } } : {}) },
        select: { name: true },
    });
    if (other)
        throw new errors_1.ConflictError(`${other.name} already uses the code ${code}. Pick another one.`, 'BRANCH_CODE_TAKEN');
}
/** Branches the caller may use (ADMIN: all branches of the clinic). */
async function listAccessibleFacilities(ctx) {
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
async function createFacility(ctx, data) {
    return ctx.db.$transaction(async (tx) => {
        // One branch created at a time per clinic, so an automatic code cannot be taken twice.
        await tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtext(${`branch-code:${ctx.organizationId}`}))`;
        let code = data.code;
        if (code)
            await assertCodeFree(tx, code);
        else
            code = (0, patientCode_service_1.pickBranchCode)(data.name, (await tx.facility.findMany({ select: { code: true } })).map((f) => f.code));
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
        await (0, audit_1.audit)(ctx, { action: 'facility.create', entityType: 'Facility', entityId: facility.id, facilityId: facility.id, changes: { after: { ...data, code } } }, tx);
        return facility;
    });
}
async function updateFacility(ctx, facilityId, data) {
    return ctx.db.$transaction(async (tx) => {
        const before = await tx.facility.findUnique({ where: { id: facilityId } });
        if (!before)
            throw new errors_1.NotFoundError('Branch');
        if (data.code && data.code !== before.code) {
            await tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtext(${`branch-code:${ctx.organizationId}`}))`;
            await assertCodeFree(tx, data.code, facilityId);
        }
        const updated = await tx.facility.update({ where: { id: facilityId }, data });
        await (0, audit_1.audit)(ctx, {
            action: 'facility.update',
            entityType: 'Facility',
            entityId: facilityId,
            facilityId,
            changes: (0, audit_1.diffFields)(before, data, ['name', 'code', 'type', 'address', 'phone', 'onlineBooking']),
        }, tx);
        return updated;
    });
}
/** Marks the user's preferred branch. Only branches they can access. */
async function setPrimaryFacility(ctx, facilityId) {
    if (!ctx.accessibleFacilityIds.includes(facilityId)) {
        throw new errors_1.ForbiddenError('You do not have access to this branch.', 'FACILITY_FORBIDDEN');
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
async function getOrganization(ctx) {
    const member = await ctx.db.organizationMember.findUnique({
        where: { userId_organizationId: { userId: ctx.userId, organizationId: ctx.organizationId } },
        select: { organization: { select: { id: true, name: true, address: true, slug: true, timezone: true, createdAt: true } } },
    });
    if (!member)
        throw new errors_1.NotFoundError('Clinic');
    return member.organization;
}
async function updateOrganization(ctx, data) {
    if (data.timezone && !(0, time_1.isValidTimeZone)(data.timezone)) {
        throw new errors_2.BadRequestError('Unknown timezone', 'BAD_TIMEZONE');
    }
    return ctx.db.$transaction(async (tx) => {
        const before = await getOrganization(ctx);
        // Update through the member relation so the write is pinned to this clinic.
        const member = await tx.organizationMember.update({
            where: { userId_organizationId: { userId: ctx.userId, organizationId: ctx.organizationId } },
            data: { organization: { update: data } },
            select: { organization: { select: { id: true, name: true, address: true, slug: true, timezone: true } } },
        });
        await (0, audit_1.audit)(ctx, {
            action: 'organization.update',
            entityType: 'Organization',
            entityId: ctx.organizationId,
            changes: (0, audit_1.diffFields)(before, data, ['name', 'address', 'timezone']),
        }, tx);
        return member.organization;
    });
}
