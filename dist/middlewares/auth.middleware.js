"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.requireAuth = requireAuth;
exports.extractToken = extractToken;
const session_service_1 = require("../services/session.service");
const errors_1 = require("../lib/errors");
function extractToken(req) {
    const cookie = req.cookies?.[session_service_1.AUTH_COOKIE];
    if (cookie)
        return cookie;
    const header = req.headers.authorization;
    if (header?.startsWith('Bearer '))
        return header.slice(7).trim() || null;
    return null;
}
/** Authenticates the request and attaches `req.ctx` (see auth/context.ts). */
async function requireAuth(req, _res, next) {
    const token = extractToken(req);
    if (!token)
        throw new errors_1.UnauthorizedError('Please log in.', 'NO_SESSION');
    req.ctx = await (0, session_service_1.buildContext)(token, {
        facilityHeader: req.headers['x-facility-id'],
        requestId: req.requestId,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
    });
    next();
}
