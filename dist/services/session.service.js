"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.AUTH_COOKIE = void 0;
exports.createSession = createSession;
exports.verifyToken = verifyToken;
exports.revokeSession = revokeSession;
exports.revokeMemberSessions = revokeMemberSessions;
exports.revokeUserSessions = revokeUserSessions;
exports.setAuthCookie = setAuthCookie;
exports.clearAuthCookie = clearAuthCookie;
exports.loadFacilityAccess = loadFacilityAccess;
exports.buildContext = buildContext;
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const env_1 = require("../config/env");
const prisma_1 = require("../lib/prisma");
const tenantDb_1 = require("../lib/tenantDb");
const errors_1 = require("../lib/errors");
const permissions_1 = require("../auth/permissions");
/**
 * Server-side sessions. The JWT only carries the session id (`sid`) and user id
 * (`sub`); role, clinic, status and branch access are loaded from the database
 * on every request, so revoking a session, suspending a member or changing a
 * role takes effect on the very next request.
 */
const JWT_ISSUER = 'vaidyaos';
const JWT_AUDIENCE = 'vaidyaos-api';
exports.AUTH_COOKIE = 'token';
const LAST_SEEN_WRITE_INTERVAL_MS = 5 * 60 * 1000;
async function createSession(userId, organizationId, meta) {
    const expiresAt = new Date(Date.now() + env_1.env.SESSION_TTL_HOURS * 3600 * 1000);
    const session = await prisma_1.prisma.session.create({
        data: {
            userId,
            organizationId,
            expiresAt,
            ip: meta.ip,
            userAgent: meta.userAgent?.slice(0, 500),
        },
    });
    const token = jsonwebtoken_1.default.sign({ sid: session.id }, env_1.env.JWT_SECRET, {
        algorithm: 'HS256',
        subject: userId,
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        expiresIn: env_1.env.SESSION_TTL_HOURS * 3600,
    });
    return { session, token };
}
function verifyToken(token) {
    try {
        const decoded = jsonwebtoken_1.default.verify(token, env_1.env.JWT_SECRET, {
            algorithms: ['HS256'],
            issuer: JWT_ISSUER,
            audience: JWT_AUDIENCE,
        });
        if (typeof decoded.sid !== 'string' || typeof decoded.sub !== 'string')
            throw new Error('bad claims');
        return { sid: decoded.sid, sub: decoded.sub };
    }
    catch {
        throw new errors_1.UnauthorizedError('Your session is invalid or has expired. Please log in again.', 'SESSION_INVALID');
    }
}
async function revokeSession(sessionId) {
    await prisma_1.prisma.session.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: new Date() } });
}
async function revokeMemberSessions(userId, organizationId) {
    await prisma_1.prisma.session.updateMany({
        where: { userId, organizationId, revokedAt: null },
        data: { revokedAt: new Date() },
    });
}
async function revokeUserSessions(userId, exceptSessionId) {
    await prisma_1.prisma.session.updateMany({
        where: { userId, revokedAt: null, ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}) },
        data: { revokedAt: new Date() },
    });
}
function setAuthCookie(res, token) {
    res.cookie(exports.AUTH_COOKIE, token, {
        httpOnly: true,
        secure: env_1.env.cookieSecure,
        sameSite: 'lax',
        path: '/',
        maxAge: env_1.env.SESSION_TTL_HOURS * 3600 * 1000,
    });
}
function clearAuthCookie(res) {
    res.clearCookie(exports.AUTH_COOKIE, { httpOnly: true, secure: env_1.env.cookieSecure, sameSite: 'lax', path: '/' });
}
/** Branches a member may use. ADMINs implicitly have every branch of the clinic. */
async function loadFacilityAccess(userId, organizationId, isAdmin) {
    if (isAdmin) {
        const facilities = await prisma_1.prisma.facility.findMany({ where: { organizationId }, select: { id: true } });
        return { all: true, ids: facilities.map((f) => f.id) };
    }
    const access = await prisma_1.prisma.userFacilityAccess.findMany({
        where: { userId, organizationId },
        select: { facilityId: true },
    });
    return { all: false, ids: access.map((a) => a.facilityId) };
}
/** Turn a bearer/cookie token into a fully validated RequestContext. */
async function buildContext(token, opts) {
    const claims = verifyToken(token);
    const session = await prisma_1.prisma.session.findUnique({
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
    const idleLimit = env_1.env.SESSION_IDLE_HOURS * 3600 * 1000;
    if (!session ||
        session.userId !== claims.sub ||
        session.revokedAt ||
        session.expiresAt.getTime() <= now ||
        now - session.lastSeenAt.getTime() > idleLimit) {
        throw new errors_1.UnauthorizedError('Your session has ended. Please log in again.', 'SESSION_INVALID');
    }
    const member = session.member;
    if (member.status !== 'ACTIVE') {
        throw new errors_1.UnauthorizedError('Your access to this clinic has been suspended.', 'MEMBER_SUSPENDED');
    }
    const access = await loadFacilityAccess(member.userId, member.organizationId, member.role === 'ADMIN');
    let facilityId = null;
    const header = opts.facilityHeader?.trim();
    if (header && header !== 'all') {
        if (!access.ids.includes(header)) {
            throw new errors_1.ForbiddenError('You do not have access to the selected branch.', 'FACILITY_FORBIDDEN');
        }
        facilityId = header;
    }
    if (now - session.lastSeenAt.getTime() > LAST_SEEN_WRITE_INTERVAL_MS) {
        await prisma_1.prisma.session.update({ where: { id: session.id }, data: { lastSeenAt: new Date(now) } });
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
        permissions: (0, permissions_1.permissionsFor)(member.role),
        facilityId,
        accessibleFacilityIds: access.ids,
        allFacilities: access.all,
        requestId: opts.requestId,
        ip: opts.ip,
        userAgent: opts.userAgent?.slice(0, 500),
        db: (0, tenantDb_1.tenantDb)(member.organizationId),
    };
}
