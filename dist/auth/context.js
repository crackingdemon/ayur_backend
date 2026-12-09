"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getCtx = getCtx;
exports.hasPermission = hasPermission;
exports.assertPermission = assertPermission;
exports.canAccessFacility = canAccessFacility;
exports.facilityScope = facilityScope;
const errors_1 = require("../lib/errors");
function getCtx(req) {
    if (!req.ctx)
        throw new errors_1.UnauthorizedError();
    return req.ctx;
}
function hasPermission(ctx, permission) {
    return ctx.permissions.has(permission);
}
function assertPermission(ctx, permission) {
    if (!ctx.permissions.has(permission))
        throw new errors_1.ForbiddenError();
}
function canAccessFacility(ctx, facilityId) {
    if (!facilityId)
        return true; // clinic-wide / legacy rows without a branch
    return ctx.allFacilities || ctx.accessibleFacilityIds.includes(facilityId);
}
/**
 * Prisma `where` fragment that limits a branch-aware model (visits, inventory,
 * prescriptions, invoices, …) to the active branch, or to the branches the user
 * may access. Rows with no branch (legacy / clinic-wide) stay visible.
 */
function facilityScope(ctx) {
    if (ctx.facilityId)
        return { OR: [{ facilityId: ctx.facilityId }, { facilityId: null }] };
    if (ctx.allFacilities)
        return {};
    return { OR: [{ facilityId: { in: ctx.accessibleFacilityIds } }, { facilityId: null }] };
}
