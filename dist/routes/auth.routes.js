"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.authRoutes = void 0;
const zod_1 = require("zod");
const registry_1 = require("./registry");
const context_1 = require("../auth/context");
const http_1 = require("../lib/http");
const rateLimiter_middleware_1 = require("../middlewares/rateLimiter.middleware");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const authService = __importStar(require("../services/auth.service"));
const session_service_1 = require("../services/session.service");
const email = zod_1.z
    .string()
    .trim()
    .toLowerCase()
    .pipe(zod_1.z.email('Enter a valid email address').max(254));
const newPassword = zod_1.z.string().min(8, 'Password must be at least 8 characters').max(128);
const signupSchema = (0, http_1.strictObject)({
    orgName: (0, http_1.requiredText)(120),
    address: (0, http_1.optionalText)(300),
    doctorName: (0, http_1.requiredText)(120),
    email,
    password: newPassword,
});
const loginSchema = (0, http_1.strictObject)({
    email,
    password: zod_1.z.string().min(1, 'Password is required').max(128),
    organizationId: zod_1.z.string().max(64).optional(),
});
const switchSchema = (0, http_1.strictObject)({ organizationId: zod_1.z.string().min(1).max(64) });
const changePasswordSchema = (0, http_1.strictObject)({ currentPassword: zod_1.z.string().min(1).max(128), newPassword });
function meta(req) {
    return { ip: req.ip, userAgent: req.headers['user-agent'], requestId: req.requestId };
}
const routes = [
    {
        method: 'post',
        path: '/signup',
        access: 'public',
        before: [rateLimiter_middleware_1.signupRateLimiter],
        handler: async (req, res) => {
            const body = (0, http_1.parse)(signupSchema, req.body);
            const { token, me } = await authService.signup(body, meta(req));
            (0, session_service_1.setAuthCookie)(res, token);
            res.status(201).json(me);
        },
    },
    {
        method: 'post',
        path: '/login',
        access: 'public',
        before: [rateLimiter_middleware_1.loginRateLimiter],
        handler: async (req, res) => {
            const body = (0, http_1.parse)(loginSchema, req.body);
            const { token, me } = await authService.login(body, meta(req));
            (0, session_service_1.setAuthCookie)(res, token);
            res.json(me);
        },
    },
    {
        // Public so a stale/expired cookie can always be cleared.
        method: 'post',
        path: '/logout',
        access: 'public',
        handler: async (req, res) => {
            await authService.logoutByToken((0, auth_middleware_1.extractToken)(req), meta(req));
            (0, session_service_1.clearAuthCookie)(res);
            res.json({ message: 'Logged out successfully' });
        },
    },
    {
        method: 'get',
        path: '/me',
        access: 'authenticated',
        handler: async (req, res) => {
            const ctx = (0, context_1.getCtx)(req);
            res.json(await authService.buildMe(ctx.userId, ctx.organizationId));
        },
    },
    {
        method: 'post',
        path: '/switch-organization',
        access: 'authenticated',
        handler: async (req, res) => {
            const ctx = (0, context_1.getCtx)(req);
            const body = (0, http_1.parse)(switchSchema, req.body);
            const { token, me } = await authService.switchOrganization(ctx, body.organizationId, meta(req));
            (0, session_service_1.setAuthCookie)(res, token);
            res.json(me);
        },
    },
    {
        method: 'post',
        path: '/change-password',
        access: 'authenticated',
        before: [rateLimiter_middleware_1.passwordRateLimiter],
        handler: async (req, res) => {
            const ctx = (0, context_1.getCtx)(req);
            const body = (0, http_1.parse)(changePasswordSchema, req.body);
            await authService.changePassword(ctx, body, meta(req));
            res.json({ message: 'Password changed. Other devices have been logged out.' });
        },
    },
];
exports.authRoutes = (0, registry_1.buildRouter)('/api/auth', routes);
