import jwt from 'jsonwebtoken';
import type { Response } from 'express';
import { env } from '../config/env';
import { prisma } from '../lib/prisma';
import { tenantDb } from '../lib/tenantDb';
import { ForbiddenError, UnauthorizedError } from '../lib/errors';
import { permissionsFor } from '../auth/permissions';
import type { RequestContext } from '../auth/context';

/**
 * Server-side sessions. The JWT only carries the session id (`sid`) and user id
 * (`sub`); role, clinic, status and branch access are loaded from the database
 * on every request, so revoking a session, suspending a member or changing a
 * role takes effect on the very next request.
 */
const JWT_ISSUER = 'vaidyaos';
const JWT_AUDIENCE = 'vaidyaos-api';
export const AUTH_COOKIE = 'token';
const LAST_SEEN_WRITE_INTERVAL_MS = 5 * 60 * 1000;

interface TokenClaims {
  sid: string;
  sub: string;
}

export interface ClientMeta {
  ip?: string;
  userAgent?: string;
}

export async function createSession(userId: string, organizationId: string, meta: ClientMeta) {
  const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 3600 * 1000);
  const session = await prisma.session.create({
    data: {
      userId,
      organizationId,
      expiresAt,
      ip: meta.ip,
      userAgent: meta.userAgent?.slice(0, 500),
    },
  });
  const token = jwt.sign({ sid: session.id } satisfies Omit<TokenClaims, 'sub'>, env.JWT_SECRET, {
    algorithm: 'HS256',
    subject: userId,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
    expiresIn: env.SESSION_TTL_HOURS * 3600,
  });
  return { session, token };
}

export function verifyToken(token: string): TokenClaims {
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, {
      algorithms: ['HS256'],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    }) as jwt.JwtPayload;
    if (typeof decoded.sid !== 'string' || typeof decoded.sub !== 'string') throw new Error('bad claims');
    return { sid: decoded.sid, sub: decoded.sub };
  } catch {
    throw new UnauthorizedError('Your session is invalid or has expired. Please log in again.', 'SESSION_INVALID');
  }
}

export async function revokeSession(sessionId: string): Promise<void> {
  await prisma.session.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: new Date() } });
}

export async function revokeMemberSessions(userId: string, organizationId: string): Promise<void> {
  await prisma.session.updateMany({
    where: { userId, organizationId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

export async function revokeUserSessions(userId: string, exceptSessionId?: string): Promise<void> {
  await prisma.session.updateMany({
    where: { userId, revokedAt: null, ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}) },
    data: { revokedAt: new Date() },
  });
}

export function setAuthCookie(res: Response, token: string): void {
  res.cookie(AUTH_COOKIE, token, {
    httpOnly: true,
    secure: env.cookieSecure,
    sameSite: 'lax',
    path: '/',
    maxAge: env.SESSION_TTL_HOURS * 3600 * 1000,
  });
}

export function clearAuthCookie(res: Response): void {
  res.clearCookie(AUTH_COOKIE, { httpOnly: true, secure: env.cookieSecure, sameSite: 'lax', path: '/' });
}

/** Branches a member may use. ADMINs implicitly have every branch of the clinic. */
export async function loadFacilityAccess(userId: string, organizationId: string, isAdmin: boolean) {
  if (isAdmin) {
    const facilities = await prisma.facility.findMany({ where: { organizationId }, select: { id: true } });
    return { all: true, ids: facilities.map((f) => f.id) };
  }
  const access = await prisma.userFacilityAccess.findMany({
    where: { userId, organizationId },
    select: { facilityId: true },
  });
  return { all: false, ids: access.map((a) => a.facilityId) };
}

/** Turn a bearer/cookie token into a fully validated RequestContext. */
export async function buildContext(
  token: string,
  opts: { facilityHeader?: string; requestId: string; ip?: string; userAgent?: string },
): Promise<RequestContext> {
  const claims = verifyToken(token);

  const session = await prisma.session.findUnique({
    where: { id: claims.sid },
    include: {
      member: {
        include: {
          organization: { select: { id: true, name: true, timezone: true } },
          user: { select: { id: true, name: true } },
        },
      },
    },
  });

  const now = Date.now();
  const idleLimit = env.SESSION_IDLE_HOURS * 3600 * 1000;
  if (
    !session ||
    session.userId !== claims.sub ||
    session.revokedAt ||
    session.expiresAt.getTime() <= now ||
    now - session.lastSeenAt.getTime() > idleLimit
  ) {
    throw new UnauthorizedError('Your session has ended. Please log in again.', 'SESSION_INVALID');
  }

  const member = session.member;
  if (member.status !== 'ACTIVE') {
    throw new UnauthorizedError('Your access to this clinic has been suspended.', 'MEMBER_SUSPENDED');
  }

  const access = await loadFacilityAccess(member.userId, member.organizationId, member.role === 'ADMIN');

  let facilityId: string | null = null;
  const header = opts.facilityHeader?.trim();
  if (header && header !== 'all') {
    if (!access.ids.includes(header)) {
      throw new ForbiddenError('You do not have access to the selected branch.', 'FACILITY_FORBIDDEN');
    }
    facilityId = header;
  }

  if (now - session.lastSeenAt.getTime() > LAST_SEEN_WRITE_INTERVAL_MS) {
    await prisma.session.update({ where: { id: session.id }, data: { lastSeenAt: new Date(now) } });
  }

  return {
    userId: member.userId,
    userName: member.user.name,
    sessionId: session.id,
    organizationId: member.organizationId,
    organizationName: member.organization.name,
    timezone: member.organization.timezone,
    role: member.role,
    isClinician: member.isClinician,
    permissions: permissionsFor(member.role),
    facilityId,
    accessibleFacilityIds: access.ids,
    allFacilities: access.all,
    requestId: opts.requestId,
    ip: opts.ip,
    userAgent: opts.userAgent?.slice(0, 500),
    db: tenantDb(member.organizationId),
  };
}
