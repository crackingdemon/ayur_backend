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
exports.panchakarmaRoutes = void 0;
const zod_1 = require("zod");
const registry_1 = require("./registry");
const context_1 = require("../auth/context");
const http_1 = require("../lib/http");
const money_1 = require("../lib/money");
const time_1 = require("../lib/time");
const panchakarmaService = __importStar(require("../services/panchakarma.service"));
const sessionService = __importStar(require("../services/panchakarmaSession.service"));
const setupService = __importStar(require("../services/therapySetup.service"));
const MAX = panchakarmaService.MAX_DAYS;
const dayNumber = zod_1.z.number().int().min(1).max(MAX);
const date = zod_1.z.string().refine(time_1.isDateString, 'Use YYYY-MM-DD');
const minutes = zod_1.z.number().int().min(5, 'At least 5 minutes').max(480, 'At most 8 hours');
/** A therapy in a day's plan: from the therapy list, or typed by name. */
const sessionSpec = (0, http_1.strictObject)({
    therapyId: http_1.idSchema.optional(),
    name: (0, http_1.optionalText)(120),
    durationMinutes: minutes.optional(),
    material: (0, http_1.clearableText)(300),
});
const dayPlans = zod_1.z
    .array((0, http_1.strictObject)({
    dayNumber,
    plan: zod_1.z.string().max(2000).nullable().optional(),
    sessions: zod_1.z.array(sessionSpec).max(panchakarmaService.MAX_SESSIONS_PER_DAY).optional(),
}))
    .max(MAX);
const optionalRef = zod_1.z.union([http_1.idSchema, zod_1.z.null()]).optional();
const scheduleFields = {
    startMinute: zod_1.z.number().int().min(0).max(1439).nullable().optional(),
    durationMinutes: minutes.optional(),
    therapistId: optionalRef,
    assistantId: optionalRef,
    roomId: optionalRef,
    material: (0, http_1.clearableText)(300),
    force: zod_1.z.boolean().optional(),
};
const bp = zod_1.z
    .union([zod_1.z.string().trim().regex(/^\d{2,3}\/\d{2,3}$/, 'Write blood pressure like 120/80'), zod_1.z.literal(''), zod_1.z.null()])
    .optional()
    .transform((v) => (v === '' ? null : v));
const pulse = zod_1.z.number().int().min(20, 'Pulse looks wrong').max(250, 'Pulse looks wrong').nullable().optional();
const recordFields = {
    bpBefore: bp,
    bpAfter: bp,
    pulseBefore: pulse,
    pulseAfter: pulse,
    weightKg: zod_1.z
        .number()
        .min(1)
        .max(400)
        .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'At most 2 decimals')
        .nullable()
        .optional(),
    doseMl: zod_1.z.number().int().min(0).max(5000).nullable().optional(),
    vegaCount: zod_1.z.number().int().min(0).max(100).nullable().optional(),
    observations: (0, http_1.clearableText)(2000),
    reaction: (0, http_1.clearableText)(1000),
};
const addSessionSchema = (0, http_1.strictObject)({ ...sessionSpec.shape, ...scheduleFields });
const updateSessionSchema = (0, http_1.strictObject)({ ...scheduleFields, ...recordFields });
const sessionStatusSchema = (0, http_1.strictObject)({ status: zod_1.z.enum(sessionService.SESSION_STATUSES), ...recordFields });
const therapySchema = (0, http_1.strictObject)({
    name: (0, http_1.requiredText)(120),
    phase: zod_1.z.enum(setupService.THERAPY_PHASES),
    durationMinutes: minutes,
    price: money_1.rupeesSchema.nullable().optional(),
    material: (0, http_1.clearableText)(300),
    description: (0, http_1.clearableText)(1000),
});
const therapistSchema = (0, http_1.strictObject)({
    name: (0, http_1.requiredText)(120),
    gender: zod_1.z.enum(setupService.STAFF_GENDERS),
    phone: (0, http_1.clearableText)(20),
    facilityId: zod_1.z.union([http_1.idSchema, zod_1.z.null()]).optional(),
});
const roomSchema = (0, http_1.strictObject)({ name: (0, http_1.requiredText)(80), facilityId: http_1.idSchema });
const setupQuery = zod_1.z.object({ includeArchived: zod_1.z.enum(['true', 'false']).optional(), facilityId: http_1.idSchema.optional() });
const scheduleQuery = zod_1.z.object({ date, facilityId: http_1.idSchema.optional() });
/** list / create / update / archive / restore for one kind of setup entry (registered before /:id). */
function setupRoutes(path, schema, svc) {
    return [
        {
            method: 'get',
            path,
            access: { permission: 'panchakarma:read' },
            handler: async (req, res) => {
                const q = (0, http_1.parse)(setupQuery, req.query);
                res.json(await svc.list((0, context_1.getCtx)(req), { includeArchived: q.includeArchived === 'true', facilityId: q.facilityId }));
            },
        },
        {
            method: 'post',
            path,
            access: { permission: 'panchakarma:packages' },
            idempotent: true,
            handler: async (req, res) => {
                res.status(201).json(await svc.create((0, context_1.getCtx)(req), (0, http_1.parse)(schema, req.body)));
            },
        },
        {
            method: 'put',
            path: `${path}/:id`,
            access: { permission: 'panchakarma:packages' },
            handler: async (req, res) => {
                res.json(await svc.update((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), (0, http_1.parse)(schema, req.body)));
            },
        },
        {
            method: 'post',
            path: `${path}/:id/archive`,
            access: { permission: 'panchakarma:packages' },
            handler: async (req, res) => {
                res.json(await svc.setActive((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), false));
            },
        },
        {
            method: 'post',
            path: `${path}/:id/restore`,
            access: { permission: 'panchakarma:packages' },
            handler: async (req, res) => {
                res.json(await svc.setActive((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), true));
            },
        },
    ];
}
const packageSchema = (0, http_1.strictObject)({
    name: (0, http_1.requiredText)(120),
    description: (0, http_1.clearableText)(1000),
    price: money_1.rupeesSchema,
    totalDays: dayNumber,
    days: dayPlans.optional(),
});
const createSchema = (0, http_1.strictObject)({
    patientId: http_1.idSchema,
    visitId: http_1.idSchema.optional(),
    facilityId: http_1.idSchema.optional(),
    packageId: http_1.idSchema.optional(),
    name: (0, http_1.optionalText)(200),
    startDate: date.optional(),
    totalDays: dayNumber.optional(),
    price: money_1.rupeesSchema.nullable().optional(),
    days: dayPlans.optional(),
});
const updateDaySchema = (0, http_1.strictObject)({
    status: zod_1.z.enum(panchakarmaService.DAY_STATUSES).optional(),
    notes: zod_1.z.string().max(2000).nullable().optional(),
});
const insertDaySchema = (0, http_1.strictObject)({
    afterDayNumber: zod_1.z.number().int().min(0).max(MAX),
    copyFromDayId: http_1.idSchema.optional(),
    plan: zod_1.z.string().max(2000).nullable().optional(),
    force: zod_1.z.boolean().optional(),
});
const dayPlanSchema = (0, http_1.strictObject)({ plan: zod_1.z.string().max(2000).nullable() });
const forceSchema = (0, http_1.strictObject)({ force: zod_1.z.boolean().optional() });
const reasonSchema = (0, http_1.strictObject)({ reason: (0, http_1.optionalText)(500) });
const listQuery = zod_1.z.object({
    // One status or several, comma-separated (e.g. "Planned,Active" for courses still running).
    status: zod_1.z
        .string()
        .transform((v) => [...new Set(v.split(',').map((x) => x.trim()).filter(Boolean))])
        .pipe(zod_1.z.array(zod_1.z.enum(panchakarmaService.TREATMENT_STATUSES)).min(1).max(panchakarmaService.TREATMENT_STATUSES.length))
        .optional(),
    patientId: http_1.idSchema.optional(),
    facilityId: http_1.idSchema.optional(),
});
const packagesQuery = zod_1.z.object({ includeArchived: zod_1.z.enum(['true', 'false']).optional() });
const routes = [
    // ── Treatment-centre setup and the daily schedule (before /:id) ──
    ...setupRoutes('/therapies', therapySchema, {
        list: setupService.listTherapies,
        create: setupService.createTherapy,
        update: setupService.updateTherapy,
        setActive: setupService.setTherapyActive,
    }),
    ...setupRoutes('/therapists', therapistSchema, {
        list: setupService.listTherapists,
        create: setupService.createTherapist,
        update: setupService.updateTherapist,
        setActive: setupService.setTherapistActive,
    }),
    ...setupRoutes('/rooms', roomSchema, {
        list: setupService.listRooms,
        create: setupService.createRoom,
        update: setupService.updateRoom,
        setActive: setupService.setRoomActive,
    }),
    {
        method: 'get',
        path: '/schedule',
        access: { permission: 'panchakarma:read' },
        handler: async (req, res) => {
            res.json(await sessionService.getSchedule((0, context_1.getCtx)(req), (0, http_1.parse)(scheduleQuery, req.query)));
        },
    },
    // ── Packages (registered before /:id so "packages" is never read as a treatment id) ──
    {
        method: 'get',
        path: '/packages',
        access: { permission: 'panchakarma:read' },
        handler: async (req, res) => {
            const q = (0, http_1.parse)(packagesQuery, req.query);
            res.json(await panchakarmaService.listPackages((0, context_1.getCtx)(req), { includeArchived: q.includeArchived === 'true' }));
        },
    },
    {
        method: 'get',
        path: '/packages/:id',
        access: { permission: 'panchakarma:read' },
        handler: async (req, res) => {
            res.json(await panchakarmaService.getPackage((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id)));
        },
    },
    {
        method: 'post',
        path: '/packages',
        access: { permission: 'panchakarma:packages' },
        idempotent: true,
        handler: async (req, res) => {
            res.status(201).json(await panchakarmaService.createPackage((0, context_1.getCtx)(req), (0, http_1.parse)(packageSchema, req.body)));
        },
    },
    {
        method: 'put',
        path: '/packages/:id',
        access: { permission: 'panchakarma:packages' },
        handler: async (req, res) => {
            res.json(await panchakarmaService.updatePackage((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), (0, http_1.parse)(packageSchema, req.body)));
        },
    },
    {
        method: 'post',
        path: '/packages/:id/archive',
        access: { permission: 'panchakarma:packages' },
        handler: async (req, res) => {
            res.json(await panchakarmaService.setPackageActive((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), false));
        },
    },
    {
        method: 'post',
        path: '/packages/:id/restore',
        access: { permission: 'panchakarma:packages' },
        handler: async (req, res) => {
            res.json(await panchakarmaService.setPackageActive((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), true));
        },
    },
    // ── Treatments ──
    {
        method: 'get',
        path: '/',
        access: { permission: 'panchakarma:read' },
        handler: async (req, res) => {
            res.json(await panchakarmaService.listTreatments((0, context_1.getCtx)(req), (0, http_1.parse)(listQuery, req.query)));
        },
    },
    {
        method: 'get',
        path: '/:id',
        access: { permission: 'panchakarma:read' },
        handler: async (req, res) => {
            res.json(await panchakarmaService.getTreatment((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id)));
        },
    },
    {
        method: 'post',
        path: '/',
        access: { permission: 'panchakarma:write' },
        idempotent: true,
        handler: async (req, res) => {
            res.status(201).json(await panchakarmaService.createTreatment((0, context_1.getCtx)(req), (0, http_1.parse)(createSchema, req.body)));
        },
    },
    {
        method: 'post',
        path: '/:id/start',
        access: { permission: 'panchakarma:track' },
        handler: async (req, res) => {
            const body = (0, http_1.parse)((0, http_1.strictObject)({ startDate: date.optional(), force: zod_1.z.boolean().optional() }), req.body ?? {});
            res.json(await sessionService.startTreatment((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), body));
        },
    },
    {
        method: 'put',
        path: '/:id/day/:dayId',
        access: { permission: 'panchakarma:track' },
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            const dayId = (0, http_1.parse)(http_1.idSchema, req.params.dayId);
            res.json(await panchakarmaService.updateDay((0, context_1.getCtx)(req), id, dayId, (0, http_1.parse)(updateDaySchema, req.body)));
        },
    },
    {
        method: 'post',
        path: '/:id/days',
        access: { permission: 'panchakarma:track' },
        handler: async (req, res) => {
            const body = (0, http_1.parse)((0, http_1.strictObject)({ plan: zod_1.z.string().max(2000).nullable().optional() }), req.body ?? {});
            res.status(201).json(await panchakarmaService.addDay((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), body));
        },
    },
    {
        method: 'post',
        path: '/:id/days/insert',
        access: { permission: 'panchakarma:write' },
        idempotent: true,
        handler: async (req, res) => {
            const body = (0, http_1.parse)(insertDaySchema, req.body);
            res.status(201).json(await sessionService.insertDay((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), body));
        },
    },
    {
        method: 'put',
        path: '/:id/day/:dayId/plan',
        access: { permission: 'panchakarma:write' },
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            const dayId = (0, http_1.parse)(http_1.idSchema, req.params.dayId);
            res.json(await panchakarmaService.updateDayPlan((0, context_1.getCtx)(req), id, dayId, (0, http_1.parse)(dayPlanSchema, req.body)));
        },
    },
    {
        method: 'post',
        path: '/:id/day/:dayId/remove',
        access: { permission: 'panchakarma:write' },
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            const dayId = (0, http_1.parse)(http_1.idSchema, req.params.dayId);
            res.json(await sessionService.removeDay((0, context_1.getCtx)(req), id, dayId, (0, http_1.parse)(forceSchema, req.body ?? {})));
        },
    },
    // ── Sessions (therapies of a day) ──
    {
        method: 'post',
        path: '/:id/sessions/:sessionId/repeat',
        access: { permission: 'panchakarma:track' },
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            const sessionId = (0, http_1.parse)(http_1.idSchema, req.params.sessionId);
            res.json(await sessionService.repeatSchedule((0, context_1.getCtx)(req), id, sessionId, (0, http_1.parse)(forceSchema, req.body ?? {})));
        },
    },
    {
        method: 'post',
        path: '/:id/day/:dayId/sessions',
        access: { permission: 'panchakarma:write' },
        idempotent: true,
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            const dayId = (0, http_1.parse)(http_1.idSchema, req.params.dayId);
            res.status(201).json(await sessionService.addSession((0, context_1.getCtx)(req), id, dayId, (0, http_1.parse)(addSessionSchema, req.body)));
        },
    },
    {
        method: 'put',
        path: '/:id/sessions/:sessionId',
        access: { permission: 'panchakarma:track' },
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            const sessionId = (0, http_1.parse)(http_1.idSchema, req.params.sessionId);
            res.json(await sessionService.updateSession((0, context_1.getCtx)(req), id, sessionId, (0, http_1.parse)(updateSessionSchema, req.body)));
        },
    },
    {
        method: 'post',
        path: '/:id/sessions/:sessionId/status',
        access: { permission: 'panchakarma:track' },
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            const sessionId = (0, http_1.parse)(http_1.idSchema, req.params.sessionId);
            res.json(await sessionService.setSessionStatus((0, context_1.getCtx)(req), id, sessionId, (0, http_1.parse)(sessionStatusSchema, req.body)));
        },
    },
    {
        method: 'delete',
        path: '/:id/sessions/:sessionId',
        access: { permission: 'panchakarma:write' },
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            const sessionId = (0, http_1.parse)(http_1.idSchema, req.params.sessionId);
            res.json(await sessionService.removeSession((0, context_1.getCtx)(req), id, sessionId));
        },
    },
    {
        method: 'post',
        path: '/:id/complete',
        access: { permission: 'panchakarma:write' },
        handler: async (req, res) => {
            const body = (0, http_1.parse)(reasonSchema, req.body ?? {});
            res.json(await panchakarmaService.setTreatmentStatus((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), 'Completed', body.reason));
        },
    },
    {
        method: 'post',
        path: '/:id/cancel',
        access: { permission: 'panchakarma:write' },
        handler: async (req, res) => {
            const body = (0, http_1.parse)(reasonSchema, req.body ?? {});
            res.json(await panchakarmaService.setTreatmentStatus((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), 'Cancelled', body.reason));
        },
    },
    {
        method: 'put',
        path: '/:id/price',
        access: { permission: 'billing:write' },
        handler: async (req, res) => {
            const body = (0, http_1.parse)((0, http_1.strictObject)({ price: money_1.rupeesSchema.nullable() }), req.body);
            res.json(await panchakarmaService.setPrice((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), body.price));
        },
    },
    {
        method: 'post',
        path: '/:id/invoice',
        access: { permission: 'billing:write' },
        idempotent: true,
        handler: async (req, res) => {
            const body = (0, http_1.parse)((0, http_1.strictObject)({ discount: money_1.rupeesSchema.optional() }), req.body ?? {});
            res.status(201).json(await panchakarmaService.billTreatment((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), body));
        },
    },
];
exports.panchakarmaRoutes = (0, registry_1.buildRouter)('/api/panchakarma', routes);
