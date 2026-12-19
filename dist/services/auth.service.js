"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.slugBase = slugBase;
exports.buildMe = buildMe;
exports.signup = signup;
exports.login = login;
exports.logout = logout;
exports.logoutByToken = logoutByToken;
exports.switchOrganization = switchOrganization;
exports.changePassword = changePassword;
exports.hashPassword = hashPassword;
const node_crypto_1 = require("node:crypto");
const bcryptjs_1 = __importDefault(require("bcryptjs"));
const client_1 = require("@prisma/client");
const prisma_1 = require("../lib/prisma");
const audit_1 = require("../lib/audit");
const errors_1 = require("../lib/errors");
const permissions_1 = require("../auth/permissions");
const session_service_1 = require("./session.service");
const patientCode_service_1 = require("./patientCode.service");
const BCRYPT_ROUNDS = 12;
// Used when the email does not exist so both paths take the same time
// (prevents discovering which emails have accounts by timing).
const DUMMY_HASH = bcryptjs_1.default.hashSync('timing-equaliser-not-a-real-password', BCRYPT_ROUNDS);
function slugBase(name) {
    const base = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40)
        .replace(/-+$/g, '');
    return base || 'clinic';
}
function newSlug(name) {
    return `${slugBase(name)}-${(0, node_crypto_1.randomBytes)(4).toString('hex')}`;
}
/** Public, safe-to-return shape of the logged-in user's world. */
async function buildMe(userId, organizationId) {
    const member = await prisma_1.prisma.organizationMember.findUnique({
        where: { userId_organizationId: { userId, organizationId } },
        include: {
            user: { select: { id: true, name: true, email: true } },
            organization: { select: { id: true, name: true, address: true, slug: true, timezone: true } },
        },
    });
    if (!member)
        throw new errors_1.UnauthorizedError();
    const [memberships, access] = await Promise.all([
        prisma_1.prisma.organizationMember.findMany({
            where: { userId, status: 'ACTIVE' },
            include: { organization: { select: { id: true, name: true } } },
            orderBy: { createdAt: 'asc' },
        }),
        (0, session_service_1.loadFacilityAccess)(userId, organizationId, member.role === 'ADMIN'),
    ]);
    const [facilities, primaryRows] = await Promise.all([
        prisma_1.prisma.facility.findMany({
            where: { organizationId, id: { in: access.ids } },
            orderBy: { createdAt: 'asc' },
            select: { id: true, name: true, code: true, type: true, address: true, phone: true },
        }),
        prisma_1.prisma.userFacilityAccess.findMany({ where: { userId, organizationId, isPrimary: true }, select: { facilityId: true } }),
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
        permissions: [...(0, permissions_1.permissionsFor)(member.role)],
        memberships: memberships.map((m) => ({
            organizationId: m.organizationId,
            organizationName: m.organization.name,
            role: m.role,
        })),
        facilities: facilities.map((f) => ({ ...f, isPrimary: primary.has(f.id) })),
        allFacilities: access.all,
    };
}
async function signup(data, meta) {
    const existing = await prisma_1.prisma.user.findUnique({ where: { email: data.email } });
    if (existing)
        throw new errors_1.ConflictError('An account with this email already exists. Please log in.', 'EMAIL_TAKEN');
    const passwordHash = await bcryptjs_1.default.hash(data.password, BCRYPT_ROUNDS);
    let result = null;
    for (let attempt = 0; attempt < 3 && !result; attempt++) {
        try {
            result = await prisma_1.prisma.$transaction(async (tx) => {
                const org = await tx.organization.create({
                    data: { name: data.orgName, address: data.address ?? null, slug: newSlug(data.orgName) },
                });
                const user = await tx.user.create({ data: { name: data.doctorName, email: data.email, passwordHash } });
                await tx.organizationMember.create({
                    data: { userId: user.id, organizationId: org.id, role: 'ADMIN', isClinician: true },
                });
                const facility = await tx.facility.create({
                    data: { organizationId: org.id, name: 'Main Clinic', code: (0, patientCode_service_1.pickBranchCode)('Main Clinic', []), type: 'CLINIC', address: data.address ?? null },
                });
                await tx.userFacilityAccess.create({
                    data: { userId: user.id, facilityId: facility.id, organizationId: org.id, isPrimary: true },
                });
                await (0, audit_1.auditSystem)({ action: 'auth.signup', organizationId: org.id, userId: user.id, entityType: 'Organization', entityId: org.id, ...meta }, tx);
                return { userId: user.id, organizationId: org.id };
            });
        }
        catch (err) {
            if (err instanceof client_1.Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
                const target = JSON.stringify(err.meta ?? {});
                if (target.includes('email')) {
                    throw new errors_1.ConflictError('An account with this email already exists. Please log in.', 'EMAIL_TAKEN');
                }
                continue; // slug collision: retry with a new random suffix
            }
            throw err;
        }
    }
    if (!result)
        throw new Error('Could not allocate a unique clinic slug');
    const { token } = await (0, session_service_1.createSession)(result.userId, result.organizationId, meta);
    return { token, me: await buildMe(result.userId, result.organizationId) };
}
async function login(data, meta) {
    const user = await prisma_1.prisma.user.findUnique({
        where: { email: data.email },
        include: { memberships: { orderBy: { createdAt: 'asc' } } },
    });
    const valid = await bcryptjs_1.default.compare(data.password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || !valid) {
        await (0, audit_1.auditSystem)({ action: 'auth.login_failed', userId: user?.id ?? null, organizationId: null, metadata: { reason: 'bad_credentials' }, ...meta });
        throw new errors_1.UnauthorizedError('Invalid email or password', 'BAD_CREDENTIALS');
    }
    const active = user.memberships.filter((m) => m.status === 'ACTIVE');
    if (active.length === 0) {
        await (0, audit_1.auditSystem)({ action: 'auth.login_failed', userId: user.id, metadata: { reason: 'no_active_membership' }, ...meta });
        throw new errors_1.ForbiddenError('Your account has no active clinic access. Contact your clinic admin.', 'NO_ACTIVE_MEMBERSHIP');
    }
    let membership = active[0];
    if (data.organizationId) {
        const chosen = active.find((m) => m.organizationId === data.organizationId);
        if (!chosen)
            throw new errors_1.ForbiddenError('You are not an active member of that clinic.', 'NOT_A_MEMBER');
        membership = chosen;
    }
    else {
        // default to the clinic used most recently
        const last = await prisma_1.prisma.session.findFirst({
            where: { userId: user.id, organizationId: { in: active.map((m) => m.organizationId) } },
            orderBy: { createdAt: 'desc' },
            select: { organizationId: true },
        });
        if (last)
            membership = active.find((m) => m.organizationId === last.organizationId) ?? membership;
    }
    const { token, session } = await (0, session_service_1.createSession)(user.id, membership.organizationId, meta);
    await (0, audit_1.auditSystem)({
        action: 'auth.login',
        userId: user.id,
        organizationId: membership.organizationId,
        entityType: 'Session',
        entityId: session.id,
        ...meta,
    });
    return { token, me: await buildMe(user.id, membership.organizationId) };
}
async function logout(sessionId, userId, organizationId, meta) {
    if (!sessionId)
        return;
    await (0, session_service_1.revokeSession)(sessionId);
    await (0, audit_1.auditSystem)({ action: 'auth.logout', userId, organizationId, entityType: 'Session', entityId: sessionId, ...meta });
}
/** Revokes the session behind a cookie/bearer token, if it is valid. Never throws. */
async function logoutByToken(token, meta) {
    if (!token)
        return;
    try {
        const claims = (0, session_service_1.verifyToken)(token);
        const session = await prisma_1.prisma.session.findUnique({
            where: { id: claims.sid },
            select: { id: true, userId: true, organizationId: true, revokedAt: true },
        });
        if (session && session.userId === claims.sub && !session.revokedAt) {
            await logout(session.id, session.userId, session.organizationId, meta);
        }
    }
    catch {
        /* invalid or expired token: nothing to revoke */
    }
}
async function switchOrganization(current, targetOrganizationId, meta) {
    const member = await prisma_1.prisma.organizationMember.findUnique({
        where: { userId_organizationId: { userId: current.userId, organizationId: targetOrganizationId } },
    });
    if (!member || member.status !== 'ACTIVE') {
        throw new errors_1.ForbiddenError('You are not an active member of that clinic.', 'NOT_A_MEMBER');
    }
    const { token, session } = await (0, session_service_1.createSession)(current.userId, targetOrganizationId, meta);
    await (0, session_service_1.revokeSession)(current.sessionId);
    await (0, audit_1.auditSystem)({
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
async function changePassword(current, data, meta) {
    const user = await prisma_1.prisma.user.findUnique({ where: { id: current.userId } });
    if (!user || !(await bcryptjs_1.default.compare(data.currentPassword, user.passwordHash))) {
        throw new errors_1.UnauthorizedError('Current password is incorrect', 'BAD_CREDENTIALS');
    }
    const passwordHash = await bcryptjs_1.default.hash(data.newPassword, BCRYPT_ROUNDS);
    await prisma_1.prisma.user.update({ where: { id: user.id }, data: { passwordHash } });
    await (0, session_service_1.revokeUserSessions)(user.id, current.sessionId); // log out every other device
    await (0, audit_1.auditSystem)({ action: 'auth.password_changed', userId: user.id, organizationId: current.organizationId, ...meta });
}
async function hashPassword(password) {
    return bcryptjs_1.default.hash(password, BCRYPT_ROUNDS);
}
