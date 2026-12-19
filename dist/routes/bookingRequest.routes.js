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
exports.bookingRequestRoutes = exports.publicRoutesRouter = void 0;
const zod_1 = require("zod");
const registry_1 = require("./registry");
const context_1 = require("../auth/context");
const http_1 = require("../lib/http");
const time_1 = require("../lib/time");
const rateLimiter_middleware_1 = require("../middlewares/rateLimiter.middleware");
const publicBooking = __importStar(require("../services/publicBooking.service"));
const bookingRequests = __importStar(require("../services/bookingRequest.service"));
const slugSchema = zod_1.z
    .string()
    .trim()
    .toLowerCase()
    .min(1)
    .max(80)
    .regex(/^[a-z0-9-]+$/, 'Invalid clinic link');
const publicRequestSchema = (0, http_1.strictObject)({
    name: (0, http_1.requiredText)(120),
    phone: zod_1.z
        .string()
        .trim()
        .regex(/^\+?[0-9][0-9\s-]{6,18}[0-9]$/, 'Enter a valid phone number'),
    email: (0, http_1.optionalEmail)(),
    age: zod_1.z.number({ error: 'Please enter your age' }).int('Age must be a whole number').min(0, 'Enter a valid age').max(120, 'Enter a valid age'),
    gender: zod_1.z.enum(publicBooking.GENDERS).optional(),
    preferredDate: zod_1.z.string().refine(time_1.isDateString, 'Use YYYY-MM-DD').optional(),
    preferredTime: zod_1.z.string().refine(time_1.isTimeString, 'Use HH:mm').optional(),
    message: (0, http_1.optionalText)(1000),
    facilityId: http_1.idSchema.optional(),
    website: zod_1.z.string().max(200).optional(),
});
const publicRoutes = [
    {
        method: 'get',
        path: '/clinics/:slug',
        access: 'public',
        before: [rateLimiter_middleware_1.publicReadRateLimiter],
        handler: async (req, res) => {
            res.json(await publicBooking.getPublicClinic((0, http_1.parse)(slugSchema, req.params.slug)));
        },
    },
    {
        // Free slots of one branch on one day (branches with online booking hours).
        method: 'get',
        path: '/clinics/:slug/slots',
        access: 'public',
        before: [rateLimiter_middleware_1.publicReadRateLimiter],
        handler: async (req, res) => {
            const slug = (0, http_1.parse)(slugSchema, req.params.slug);
            const q = (0, http_1.parse)(slotsQuery, req.query);
            res.json(await publicBooking.getPublicSlots(slug, q.facilityId, q.date));
        },
    },
    {
        method: 'post',
        path: '/clinics/:slug/booking-requests',
        access: 'public',
        before: [rateLimiter_middleware_1.bookingRequestRateLimiter],
        handler: async (req, res) => {
            const slug = (0, http_1.parse)(slugSchema, req.params.slug);
            const body = (0, http_1.parse)(publicRequestSchema, req.body);
            res.status(202).json(await publicBooking.createBookingRequest(slug, { ...body, phone: body.phone.replace(/[\s-]/g, '') }, req.ip));
        },
    },
];
const listQuery = http_1.paginationSchema.extend({
    status: zod_1.z.enum(bookingRequests.REQUEST_STATUSES).optional(),
    q: zod_1.z.string().trim().max(100).optional(),
});
const slotsQuery = zod_1.z.object({
    date: zod_1.z.string().refine(time_1.isDateString, 'Use YYYY-MM-DD'),
    facilityId: http_1.idSchema.optional(),
});
const statusSchema = (0, http_1.strictObject)({ status: zod_1.z.enum(['New', 'Dismissed']) });
const staffRoutes = [
    {
        method: 'get',
        path: '/',
        access: { permission: 'booking-request:read' },
        handler: async (req, res) => {
            const q = (0, http_1.parse)(listQuery, req.query);
            res.json(await bookingRequests.listBookingRequests((0, context_1.getCtx)(req), q, q.status, q.q || undefined));
        },
    },
    {
        method: 'patch',
        path: '/:id',
        access: { permission: 'booking-request:write' },
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            res.json(await bookingRequests.setBookingRequestStatus((0, context_1.getCtx)(req), id, (0, http_1.parse)(statusSchema, req.body).status));
        },
    },
];
exports.publicRoutesRouter = (0, registry_1.buildRouter)('/api/public', publicRoutes);
exports.bookingRequestRoutes = (0, registry_1.buildRouter)('/api/booking-requests', staffRoutes);
