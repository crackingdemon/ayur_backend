import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { auditSystem } from '../lib/audit';
import { ConflictError, ForbiddenError, UnauthorizedError } from '../lib/errors';
import { permissionsFor } from '../auth/permissions';
import { createSession, loadFacilityAccess, revokeSession, revokeUserSessions, verifyToken, type ClientMeta } from './session.service';
import { pickBranchCode } from './patientCode.service';

const BCRYPT_ROUNDS = 12;
// Used when the email does not exist so both paths take the same time
// (prevents discovering which emails have accounts by timing).
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser-not-a-real-password', BCRYPT_ROUNDS);

export interface RequestMeta extends ClientMeta {
  requestId?: string;
}

export function slugBase(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return base || 'clinic';
}

function newSlug(name: string): string {
  return `${slugBase(name)}-${randomBytes(4).toString('hex')}`;
}

/** Public, safe-to-return shape of the logged-in user's world. */
export async function buildMe(userId: string, organizationId: string) {
  const member = await prisma.organizationMember.findUnique({
    where: { userId_organizationId: { userId, organizationId } },
    include: {
      user: { select: { id: true, name: true, email: true } },
      organization: { select: { id: true, name: true, address: true, slug: true, timezone: true } },
    },
  });
  if (!member) throw new UnauthorizedError();

  const [memberships, access] = await Promise.all([
    prisma.organizationMember.findMany({
      where: { userId, status: 'ACTIVE' },
      include: { organization: { select: { id: true, name: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    loadFacilityAccess(userId, organizationId, member.role === 'ADMIN'),
  ]);

  const [facilities, primaryRows] = await Promise.all([
    prisma.facility.findMany({
      where: { organizationId, id: { in: access.ids } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, code: true, type: true, address: true, phone: true },
    }),
    prisma.userFacilityAccess.findMany({ where: { userId, organizationId, isPrimary: true }, select: { facilityId: true } }),
  ]);
  const primary = new Set(primaryRows.map((p) => p.facilityId));

  return {
    user: {
      id: member.user.id,
      name: member.user.name,
      email: member.user.email,
      role: member.role,
      isClinician: member.isClinician,
      organizationId,
    },
    organization: member.organization,
    role: member.role,
    isClinician: member.isClinician,
    permissions: [...permissionsFor(member.role)],
    memberships: memberships.map((m) => ({
      organizationId: m.organizationId,
      organizationName: m.organization.name,
      role: m.role,
    })),
    facilities: facilities.map((f) => ({ ...f, isPrimary: primary.has(f.id) })),
    allFacilities: access.all,
  };
}

export async function signup(
  data: { orgName: string; address?: string; doctorName: string; email: string; password: string },
  meta: RequestMeta,
) {
  const existing = await prisma.user.findUnique({ where: { email: data.email } });
  if (existing) throw new ConflictError('An account with this email already exists. Please log in.', 'EMAIL_TAKEN');

  const passwordHash = await bcrypt.hash(data.password, BCRYPT_ROUNDS);

  let result: { userId: string; organizationId: string } | null = null;
  for (let attempt = 0; attempt < 3 && !result; attempt++) {
    try {
      result = await prisma.$transaction(async (tx) => {
        const org = await tx.organization.create({
          data: { name: data.orgName, address: data.address ?? null, slug: newSlug(data.orgName) },
        });
        const user = await tx.user.create({ data: { name: data.doctorName, email: data.email, passwordHash } });
        await tx.organizationMember.create({
          data: { userId: user.id, organizationId: org.id, role: 'ADMIN', isClinician: true },
        });
        const facility = await tx.facility.create({
          data: { organizationId: org.id, name: 'Main Clinic', code: pickBranchCode('Main Clinic', []), type: 'CLINIC', address: data.address ?? null },
        });
        await tx.userFacilityAccess.create({
          data: { userId: user.id, facilityId: facility.id, organizationId: org.id, isPrimary: true },
        });
        await auditSystem(
          { action: 'auth.signup', organizationId: org.id, userId: user.id, entityType: 'Organization', entityId: org.id, ...meta },
          tx,
        );
        return { userId: user.id, organizationId: org.id };
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const target = JSON.stringify(err.meta ?? {});
        if (target.includes('email')) {
          throw new ConflictError('An account with this email already exists. Please log in.', 'EMAIL_TAKEN');
        }
        continue; // slug collision: retry with a new random suffix
      }
      throw err;
    }
  }
  if (!result) throw new Error('Could not allocate a unique clinic slug');

  const { token } = await createSession(result.userId, result.organizationId, meta);
  return { token, me: await buildMe(result.userId, result.organizationId) };
}

export async function login(data: { email: string; password: string; organizationId?: string }, meta: RequestMeta) {
  const user = await prisma.user.findUnique({
    where: { email: data.email },
    include: { memberships: { orderBy: { createdAt: 'asc' } } },
  });

  const valid = await bcrypt.compare(data.password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !valid) {
    await auditSystem({ action: 'auth.login_failed', userId: user?.id ?? null, organizationId: null, metadata: { reason: 'bad_credentials' }, ...meta });
    throw new UnauthorizedError('Invalid email or password', 'BAD_CREDENTIALS');
  }

  const active = user.memberships.filter((m) => m.status === 'ACTIVE');
  if (active.length === 0) {
    await auditSystem({ action: 'auth.login_failed', userId: user.id, metadata: { reason: 'no_active_membership' }, ...meta });
    throw new ForbiddenError('Your account has no active clinic access. Contact your clinic admin.', 'NO_ACTIVE_MEMBERSHIP');
  }

  let membership = active[0];
  if (data.organizationId) {
    const chosen = active.find((m) => m.organizationId === data.organizationId);
    if (!chosen) throw new ForbiddenError('You are not an active member of that clinic.', 'NOT_A_MEMBER');
    membership = chosen;
  } else {
    // default to the clinic used most recently
    const last = await prisma.session.findFirst({
      where: { userId: user.id, organizationId: { in: active.map((m) => m.organizationId) } },
      orderBy: { createdAt: 'desc' },
      select: { organizationId: true },
    });
    if (last) membership = active.find((m) => m.organizationId === last.organizationId) ?? membership;
  }

  const { token, session } = await createSession(user.id, membership.organizationId, meta);
  await auditSystem({
    action: 'auth.login',
    userId: user.id,
    organizationId: membership.organizationId,
    entityType: 'Session',
    entityId: session.id,
    ...meta,
  });
  return { token, me: await buildMe(user.id, membership.organizationId) };
}

export async function logout(sessionId: string | null, userId: string | null, organizationId: string | null, meta: RequestMeta) {
  if (!sessionId) return;
  await revokeSession(sessionId);
  await auditSystem({ action: 'auth.logout', userId, organizationId, entityType: 'Session', entityId: sessionId, ...meta });
}

/** Revokes the session behind a cookie/bearer token, if it is valid. Never throws. */
export async function logoutByToken(token: string | null | undefined, meta: RequestMeta): Promise<void> {
  if (!token) return;
  try {
    const claims = verifyToken(token);
    const session = await prisma.session.findUnique({
      where: { id: claims.sid },
      select: { id: true, userId: true, organizationId: true, revokedAt: true },
    });
    if (session && session.userId === claims.sub && !session.revokedAt) {
      await logout(session.id, session.userId, session.organizationId, meta);
    }
  } catch {
    /* invalid or expired token: nothing to revoke */
  }
}

export async function switchOrganization(
  current: { sessionId: string; userId: string; organizationId: string },
  targetOrganizationId: string,
  meta: RequestMeta,
) {
  const member = await prisma.organizationMember.findUnique({
    where: { userId_organizationId: { userId: current.userId, organizationId: targetOrganizationId } },
  });
  if (!member || member.status !== 'ACTIVE') {
    throw new ForbiddenError('You are not an active member of that clinic.', 'NOT_A_MEMBER');
  }
  const { token, session } = await createSession(current.userId, targetOrganizationId, meta);
  await revokeSession(current.sessionId);
  await auditSystem({
    action: 'auth.switch_organization',
    userId: current.userId,
    organizationId: targetOrganizationId,
    entityType: 'Session',
    entityId: session.id,
    metadata: { from: current.organizationId },
    ...meta,
  });
  return { token, me: await buildMe(current.userId, targetOrganizationId) };
}

export async function changePassword(
  current: { sessionId: string; userId: string; organizationId: string },
  data: { currentPassword: string; newPassword: string },
  meta: RequestMeta,
) {
  const user = await prisma.user.findUnique({ where: { id: current.userId } });
  if (!user || !(await bcrypt.compare(data.currentPassword, user.passwordHash))) {
    throw new UnauthorizedError('Current password is incorrect', 'BAD_CREDENTIALS');
  }
  const passwordHash = await bcrypt.hash(data.newPassword, BCRYPT_ROUNDS);
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash } });
  await revokeUserSessions(user.id, current.sessionId); // log out every other device
  await auditSystem({ action: 'auth.password_changed', userId: user.id, organizationId: current.organizationId, ...meta });
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}
