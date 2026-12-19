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
exports.prescriptionRoutes = void 0;
const zod_1 = require("zod");
const registry_1 = require("./registry");
const context_1 = require("../auth/context");
const http_1 = require("../lib/http");
const money_1 = require("../lib/money");
const time_1 = require("../lib/time");
const prescriptionService = __importStar(require("../services/prescription.service"));
const panchakarma_service_1 = require("../services/panchakarma.service");
/** '' / null / undefined → undefined, so "no inventory item" has one spelling. */
const optionalId = zod_1.z
    .union([http_1.idSchema, zod_1.z.literal(''), zod_1.z.null()])
    .optional()
    .transform((v) => (v ? v : undefined));
const itemSchema = (0, http_1.strictObject)({
    id: zod_1.z.string().max(64).optional(), // client-side row key; ignored
    inventoryId: optionalId,
    customMedicineName: (0, http_1.optionalText)(200),
    dosage: (0, http_1.requiredText)(200),
    frequency: (0, http_1.optionalText)(200),
    kala: (0, http_1.optionalText)(200),
    anupana: (0, http_1.optionalText)(200),
    duration: (0, http_1.requiredText)(100),
    quantity: zod_1.z.number().int().min(1, 'Quantity must be at least 1').max(100_000).optional().nullable().transform((v) => v ?? undefined),
    instructions: (0, http_1.optionalText)(1000),
}).refine((i) => Boolean(i.inventoryId || i.customMedicineName), {
    message: 'Pick a medicine from inventory or type its name',
    path: ['customMedicineName'],
});
/** Accepts YYYY-MM-DD (stored as that calendar date) or a full ISO timestamp. */
const followUpDateSchema = zod_1.z
    .union([zod_1.z.string().max(40), zod_1.z.null()])
    .optional()
    .transform((v, c) => {
    if (!v)
        return null;
    if ((0, time_1.isDateString)(v))
        return new Date(`${v}T00:00:00.000Z`);
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) {
        c.addIssue({ code: 'custom', message: 'Invalid follow-up date' });
        return zod_1.z.NEVER;
    }
    return d;
});
const dayNumber = zod_1.z.number().int().min(1).max(panchakarma_service_1.MAX_DAYS);
const courseSchema = (0, http_1.strictObject)({
    facilityId: http_1.idSchema.optional(),
    packageId: http_1.idSchema.optional(),
    name: (0, http_1.optionalText)(200),
    startDate: zod_1.z.string().refine(time_1.isDateString, 'Use YYYY-MM-DD').optional(),
    totalDays: dayNumber.optional(),
    price: money_1.rupeesSchema.nullable().optional(),
    days: zod_1.z
        .array((0, http_1.strictObject)({
        dayNumber,
        plan: zod_1.z.string().max(2000).nullable().optional(),
        sessions: zod_1.z
            .array((0, http_1.strictObject)({
            therapyId: http_1.idSchema.optional(),
            name: (0, http_1.optionalText)(120),
            durationMinutes: zod_1.z.number().int().min(5).max(480).optional(),
            material: (0, http_1.clearableText)(300),
        }))
            .max(panchakarma_service_1.MAX_SESSIONS_PER_DAY)
            .optional(),
    }))
        .max(panchakarma_service_1.MAX_DAYS)
        .optional(),
});
const saveSchema = (0, http_1.strictObject)({
    pathya: (0, http_1.optionalText)(5000),
    apathya: (0, http_1.optionalText)(5000),
    vihara: (0, http_1.optionalText)(5000),
    notes: (0, http_1.optionalText)(5000),
    followUpDate: followUpDateSchema,
    items: zod_1.z.array(itemSchema).max(100, 'Too many medicines on one prescription'),
    diagnosis: (0, http_1.strictObject)({ provisional: (0, http_1.clearableText)(5000), ayurvedicDiagnosis: (0, http_1.clearableText)(5000) }).optional(),
    panchakarma: courseSchema.optional(),
});
const dispenseSchema = (0, http_1.strictObject)({
    items: zod_1.z
        .record(http_1.idSchema, (0, http_1.strictObject)({
        quantity: zod_1.z.number().int().min(0).max(100_000),
        unitPrice: money_1.rupeesSchema.optional(),
        discount: money_1.rupeesSchema.optional(),
    }))
        .optional(),
});
const listQuery = http_1.paginationSchema.extend({
    search: zod_1.z.string().trim().max(100).optional(),
    status: zod_1.z.enum(['Pending', 'Dispensed']).optional(),
});
const routes = [
    {
        method: 'get',
        path: '/',
        access: { permission: 'prescription:read' },
        handler: async (req, res) => {
            const q = (0, http_1.parse)(listQuery, req.query);
            res.json(await prescriptionService.listPrescriptions((0, context_1.getCtx)(req), q, q.search || undefined, q.status));
        },
    },
    {
        method: 'get',
        path: '/visit/:visitId',
        access: { permission: 'prescription:read' },
        handler: async (req, res) => {
            res.json(await prescriptionService.getPrescriptionForVisit((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.visitId)));
        },
    },
    {
        method: 'get',
        path: '/visit/:visitId/previous',
        access: { permission: 'prescription:read' },
        handler: async (req, res) => {
            res.json(await prescriptionService.getPreviousPrescription((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.visitId)));
        },
    },
    {
        method: 'post',
        path: '/visit/:visitId',
        access: { permission: 'prescription:write' },
        // With a Panchakarma course in the body, a retry must not create a second course.
        idempotent: true,
        handler: async (req, res) => {
            const visitId = (0, http_1.parse)(http_1.idSchema, req.params.visitId);
            const body = (0, http_1.parse)(saveSchema, req.body);
            res.json(await prescriptionService.savePrescription((0, context_1.getCtx)(req), visitId, body));
        },
    },
    {
        method: 'post',
        path: '/:id/dispense',
        access: { permission: 'prescription:dispense' },
        idempotent: true,
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            const body = (0, http_1.parse)(dispenseSchema, req.body ?? {});
            res.json(await prescriptionService.dispensePrescription((0, context_1.getCtx)(req), id, body.items ?? {}));
        },
    },
];
exports.prescriptionRoutes = (0, registry_1.buildRouter)('/api/prescriptions', routes);
