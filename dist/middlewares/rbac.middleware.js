"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.requirePermission = requirePermission;
exports.requireAnyPermission = requireAnyPermission;
const context_1 = require("../auth/context");
const errors_1 = require("../lib/errors");
/** Route guard: the caller's role (loaded from the DB) must grant `permission`. */
function requirePermission(permission) {
    return function permissionGuard(req, _res, next) {
        const ctx = (0, context_1.getCtx)(req);
        if (!ctx.permissions.has(permission)) {
            throw new errors_1.ForbiddenError('You do not have permission for this action', 'FORBIDDEN', { permission });
        }
        next();
    };
}
/** Passes if the caller has ANY of the given permissions. */
function requireAnyPermission(permissions) {
    return function anyPermissionGuard(req, _res, next) {
        const ctx = (0, context_1.getCtx)(req);
        if (!permissions.some((p) => ctx.permissions.has(p))) {
            throw new errors_1.ForbiddenError('You do not have permission for this action', 'FORBIDDEN', { permissions });
        }
        next();
    };
}
