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
exports.appointmentRoutes = void 0;
const zod_1 = require("zod");
const registry_1 = require("./registry");
const context_1 = require("../auth/context");
const http_1 = require("../lib/http");
const time_1 = require("../lib/time");
const appointmentService = __importStar(require("../services/appointment.service"));
const visit_rules_1 = require("../services/visit.rules");
const date = zod_1.z.string().refine(time_1.isDateString, 'Date must be YYYY-MM-DD');
const time = zod_1.z.string().refine(time_1.isTimeString, 'Time must be HH:mm (24h)');
const doctorParam = zod_1.z.union([zod_1.z.literal('me'), http_1.idSchema]).optional();
const bookSchema = (0, http_1.strictObject)({
    isNewPatient: zod_1.z.boolean(),
    patientId: http_1.idSchema.optional(),
    name: (0, http_1.optionalText)(120),
    age: zod_1.z.number().int().min(0).max(150).optional(),
    gender: (0, http_1.optionalText)(30),
    phone: (0, http_1.optionalText)(30),
    date,
    time,
    duration: zod_1.z.number().int().min(5).max(480),
    reason: (0, http_1.requiredText)(500),
    source: (0, http_1.requiredText)(40),
    facilityId: http_1.idSchema.optional(),
    doctorId: http_1.idSchema,
    force: zod_1.z.boolean().optional(),
    bookingRequestId: http_1.idSchema.optional(),
});
const statusSchema = (0, http_1.strictObject)({
    status: zod_1.z.enum(visit_rules_1.VISIT_STATUSES),
    reason: (0, http_1.optionalText)(500),
});
const reassignSchema = (0, http_1.strictObject)({
    doctorId: http_1.idSchema,
    reason: zod_1.z.string().trim().min(3, 'Give a short reason for the change').max(500),
    force: zod_1.z.boolean().optional(),
});
const routes = [
    {
        method: 'get',
        path: '/',
        access: { permission: 'appointment:read' },
        handler: async (req, res) => {
            const p = (0, http_1.parse)(http_1.paginationSchema, req.query);
            const q = (0, http_1.parse)(zod_1.z.object({ doctorId: doctorParam, status: zod_1.z.enum(visit_rules_1.VISIT_STATUSES).optional() }), req.query);
            res.json(await appointmentService.getAppointmentsPaginated((0, context_1.getCtx)(req), p, q));
        },
    },
    {
        method: 'get',
        path: '/today',
        access: { permission: 'appointment:read' },
        handler: async (req, res) => {
            const q = (0, http_1.parse)(zod_1.z.object({ date: date.optional(), doctorId: doctorParam }), req.query);
            res.json(await appointmentService.getAppointmentsForDay((0, context_1.getCtx)(req), q));
        },
    },
    {
        method: 'post',
        path: '/',
        access: { permission: 'appointment:write' },
        idempotent: true,
        handler: async (req, res) => {
            const body = (0, http_1.parse)(bookSchema, req.body);
            res.status(201).json(await appointmentService.bookAppointment((0, context_1.getCtx)(req), body));
        },
    },
    {
        method: 'put',
        path: '/:id/status',
        access: { permission: 'appointment:status' },
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            const body = (0, http_1.parse)(statusSchema, req.body);
            res.json(await appointmentService.updateStatus((0, context_1.getCtx)(req), id, body.status, body.reason));
        },
    },
    {
        method: 'put',
        path: '/:id/doctor',
        access: { permission: 'appointment:reassign' },
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            const body = (0, http_1.parse)(reassignSchema, req.body);
            res.json(await appointmentService.reassignDoctor((0, context_1.getCtx)(req), id, body));
        },
    },
];
exports.appointmentRoutes = (0, registry_1.buildRouter)('/api/appointments', routes);
