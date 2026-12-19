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
exports.userRoutes = void 0;
const zod_1 = require("zod");
const client_1 = require("@prisma/client");
const registry_1 = require("./registry");
const context_1 = require("../auth/context");
const http_1 = require("../lib/http");
const money_1 = require("../lib/money");
const time_1 = require("../lib/time");
const staffService = __importStar(require("../services/staff.service"));
const roleSchema = zod_1.z.enum([client_1.UserRole.ADMIN, client_1.UserRole.DOCTOR, client_1.UserRole.RECEPTIONIST, client_1.UserRole.PHARMACIST]);
const createStaffSchema = (0, http_1.strictObject)({
    name: (0, http_1.requiredText)(120),
    email: zod_1.z.string().trim().toLowerCase().pipe(zod_1.z.email('Enter a valid email address').max(254)),
    password: zod_1.z.string().min(8, 'Password must be at least 8 characters').max(128),
    role: roleSchema,
    facilityIds: zod_1.z.array(http_1.idSchema).max(100).optional(),
    isClinician: zod_1.z.boolean().optional(),
    registrationNumber: (0, http_1.optionalText)(60),
    specialization: (0, http_1.optionalText)(120),
    consultationFee: money_1.rupeesSchema.optional(),
});
const updateStaffSchema = (0, http_1.strictObject)({
    role: roleSchema.optional(),
    status: zod_1.z.enum(['ACTIVE', 'SUSPENDED']).optional(),
    isClinician: zod_1.z.boolean().optional(),
    registrationNumber: zod_1.z.string().trim().max(60).nullable().optional(),
    specialization: zod_1.z.string().trim().max(120).nullable().optional(),
    consultationFee: money_1.rupeesSchema.nullable().optional(),
    /** This Vaidya's own video room for online consultations; null = use the clinic's. */
    meetingLink: (0, http_1.meetingLinkSchema)().optional(),
});
const time = zod_1.z.string().refine((v) => (0, time_1.isTimeString)(v) || v === '24:00', 'Time must be HH:mm');
const scheduleSchema = (0, http_1.strictObject)({
    facilityId: http_1.idSchema,
    blocks: zod_1.z
        .array((0, http_1.strictObject)({ dayOfWeek: zod_1.z.number().int().min(0).max(6), start: time, end: time }))
        .max(50),
});
const date = zod_1.z.string().refine(time_1.isDateString, 'Date must be YYYY-MM-DD');
const leaveSchema = (0, http_1.strictObject)({ startDate: date, endDate: date, reason: (0, http_1.optionalText)(300) });
const routes = [
    {
        method: 'get',
        path: '/',
        access: { permission: 'staff:read' },
        handler: async (req, res) => {
            res.json(await staffService.listStaff((0, context_1.getCtx)(req)));
        },
    },
    {
        // Clinicians for the "assign doctor" dropdown.
        method: 'get',
        path: '/doctors',
        access: { anyOf: ['staff:read', 'appointment:read'] },
        handler: async (req, res) => {
            res.json(await staffService.listClinicians((0, context_1.getCtx)(req)));
        },
    },
    {
        method: 'post',
        path: '/',
        access: { permission: 'staff:manage' },
        handler: async (req, res) => {
            const body = (0, http_1.parse)(createStaffSchema, req.body);
            res.status(201).json(await staffService.createStaff((0, context_1.getCtx)(req), body));
        },
    },
    {
        method: 'patch',
        path: '/:userId',
        access: { permission: 'staff:manage' },
        handler: async (req, res) => {
            const userId = (0, http_1.parse)(http_1.idSchema, req.params.userId);
            const body = (0, http_1.parse)(updateStaffSchema, req.body);
            res.json(await staffService.updateStaff((0, context_1.getCtx)(req), userId, body));
        },
    },
    {
        method: 'post',
        path: '/:userId/facilities/:facilityId',
        access: { permission: 'staff:manage' },
        handler: async (req, res) => {
            const userId = (0, http_1.parse)(http_1.idSchema, req.params.userId);
            const facilityId = (0, http_1.parse)(http_1.idSchema, req.params.facilityId);
            await staffService.setFacilityAccess((0, context_1.getCtx)(req), userId, facilityId, true);
            res.json({ success: true });
        },
    },
    {
        method: 'delete',
        path: '/:userId/facilities/:facilityId',
        access: { permission: 'staff:manage' },
        handler: async (req, res) => {
            const userId = (0, http_1.parse)(http_1.idSchema, req.params.userId);
            const facilityId = (0, http_1.parse)(http_1.idSchema, req.params.facilityId);
            await staffService.setFacilityAccess((0, context_1.getCtx)(req), userId, facilityId, false);
            res.json({ success: true });
        },
    },
    {
        method: 'get',
        path: '/:userId/schedule',
        access: { anyOf: ['staff:read', 'appointment:read'] },
        handler: async (req, res) => {
            const userId = (0, http_1.parse)(http_1.idSchema, req.params.userId);
            res.json(await staffService.getSchedule((0, context_1.getCtx)(req), userId));
        },
    },
    {
        // Self-service for clinicians, or anyone with schedule:manage (checked in the service).
        method: 'put',
        path: '/:userId/schedule',
        access: 'authenticated',
        handler: async (req, res) => {
            const userId = (0, http_1.parse)(http_1.idSchema, req.params.userId);
            const body = (0, http_1.parse)(scheduleSchema, req.body);
            res.json(await staffService.setSchedule((0, context_1.getCtx)(req), userId, body.facilityId, body.blocks));
        },
    },
    {
        method: 'post',
        path: '/:userId/leaves',
        access: 'authenticated',
        handler: async (req, res) => {
            const userId = (0, http_1.parse)(http_1.idSchema, req.params.userId);
            const body = (0, http_1.parse)(leaveSchema, req.body);
            res.status(201).json(await staffService.addLeave((0, context_1.getCtx)(req), userId, body));
        },
    },
    {
        method: 'delete',
        path: '/:userId/leaves/:leaveId',
        access: 'authenticated',
        handler: async (req, res) => {
            const userId = (0, http_1.parse)(http_1.idSchema, req.params.userId);
            const leaveId = (0, http_1.parse)(http_1.idSchema, req.params.leaveId);
            await staffService.deleteLeave((0, context_1.getCtx)(req), userId, leaveId);
            res.json({ success: true });
        },
    },
];
exports.userRoutes = (0, registry_1.buildRouter)('/api/users', routes);
