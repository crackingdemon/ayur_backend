import type { Request } from 'express';
import type { UserRole } from '@prisma/client';
import type { Permission } from './permissions';
import type { TenantDb } from '../lib/tenantDb';
import { ForbiddenError, UnauthorizedError } from '../lib/errors';

/**
 * Everything a service needs to know about "who is asking, for which clinic,
 * at which branch". Built ONLY by the auth middleware from server-side data
 * (session + membership rows), never from client-supplied claims.
 */
export interface RequestContext {
  userId: string;
  userName: string;
  sessionId: string;
  organizationId: string;
  organizationName: string;
  timezone: string;
  role: UserRole;
  isClinician: boolean;
  permissions: ReadonlySet<Permission>;
  /** Active branch chosen in the UI (validated); null = all accessible branches. */
  facilityId: string | null;
  /** Branches this user may see. ADMINs see every branch of the clinic. */
  accessibleFacilityIds: string[];
  allFacilities: boolean;
  requestId: string;
  ip?: string;
  userAgent?: string;
  /** Prisma client locked to this clinic. */
  db: TenantDb;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      ctx?: RequestContext;
      requestId: string;
    }
  }
}

export function getCtx(req: Request): RequestContext {
  if (!req.ctx) throw new UnauthorizedError();
  return req.ctx;
}

export function hasPermission(ctx: RequestContext, permission: Permission): boolean {
  return ctx.permissions.has(permission);
}

export function assertPermission(ctx: RequestContext, permission: Permission): void {
  if (!ctx.permissions.has(permission)) throw new ForbiddenError();
}

export function canAccessFacility(ctx: RequestContext, facilityId: string | null | undefined): boolean {
  if (!facilityId) return true; // clinic-wide / legacy rows without a branch
  return ctx.allFacilities || ctx.accessibleFacilityIds.includes(facilityId);
}

/**
 * Prisma `where` fragment that limits a branch-aware model (visits, inventory,
 * prescriptions, invoices, …) to the active branch, or to the branches the user
 * may access. Rows with no branch (legacy / clinic-wide) stay visible.
 */
export function facilityScope(ctx: RequestContext): Record<string, unknown> {
  if (ctx.facilityId) return { OR: [{ facilityId: ctx.facilityId }, { facilityId: null }] };
  if (ctx.allFacilities) return {};
  return { OR: [{ facilityId: { in: ctx.accessibleFacilityIds } }, { facilityId: null }] };
}
