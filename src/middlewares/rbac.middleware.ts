import type { NextFunction, Request, Response } from 'express';
import type { Permission } from '../auth/permissions';
import { getCtx } from '../auth/context';
import { ForbiddenError } from '../lib/errors';

/** Route guard: the caller's role (loaded from the DB) must grant `permission`. */
export function requirePermission(permission: Permission) {
  return function permissionGuard(req: Request, _res: Response, next: NextFunction): void {
    const ctx = getCtx(req);
    if (!ctx.permissions.has(permission)) {
      throw new ForbiddenError('You do not have permission for this action', 'FORBIDDEN', { permission });
    }
    next();
  };
}

/** Passes if the caller has ANY of the given permissions. */
export function requireAnyPermission(permissions: Permission[]) {
  return function anyPermissionGuard(req: Request, _res: Response, next: NextFunction): void {
    const ctx = getCtx(req);
    if (!permissions.some((p) => ctx.permissions.has(p))) {
      throw new ForbiddenError('You do not have permission for this action', 'FORBIDDEN', { permissions });
    }
    next();
  };
}
