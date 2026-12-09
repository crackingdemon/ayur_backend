import { Router, type RequestHandler } from 'express';
import type { Permission } from '../auth/permissions';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAnyPermission, requirePermission } from '../middlewares/rbac.middleware';
import { idempotency } from '../middlewares/idempotency.middleware';

/**
 * Every endpoint is declared in a table with an explicit access rule.
 * There is no way to register a route without choosing one, and
 * tests/static.test.ts fails if a non-allowlisted route is public or
 * "authenticated only".
 */
export type Access =
  | { permission: Permission }
  | { anyOf: Permission[] }
  | 'authenticated' // logged in, no specific permission (own profile, logout, …)
  | 'public'; // no login (signup, login, public booking page)

export interface RouteDef {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  path: string;
  access: Access;
  /** Accept an Idempotency-Key header (money/stock/booking mutations). */
  idempotent?: boolean;
  /** Extra middleware run before auth (e.g. rate limiters). */
  before?: RequestHandler[];
  handler: RequestHandler;
}

export interface RegisteredRoute {
  method: RouteDef['method'];
  fullPath: string;
  access: Access;
  idempotent: boolean;
}

export const ROUTE_REGISTRY: RegisteredRoute[] = [];

export function buildRouter(basePath: string, defs: RouteDef[]): Router {
  const router = Router();
  for (const def of defs) {
    const chain: RequestHandler[] = [...(def.before ?? [])];
    if (def.access !== 'public') chain.push(requireAuth as RequestHandler);
    if (typeof def.access === 'object') {
      chain.push('permission' in def.access ? requirePermission(def.access.permission) : requireAnyPermission(def.access.anyOf));
    }
    if (def.idempotent) chain.push(idempotency as RequestHandler);
    chain.push(def.handler);
    router[def.method](def.path, ...chain);
    ROUTE_REGISTRY.push({
      method: def.method,
      fullPath: `${basePath}${def.path === '/' ? '' : def.path}`,
      access: def.access,
      idempotent: Boolean(def.idempotent),
    });
  }
  return router;
}
