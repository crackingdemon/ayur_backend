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
const time_1 = require("../lib/time");
const panchakarmaService = __importStar(require("../services/panchakarma.service"));
const createSchema = (0, http_1.strictObject)({
    patientId: http_1.idSchema,
    visitId: http_1.idSchema.optional(),
    facilityId: http_1.idSchema.optional(),
    name: (0, http_1.requiredText)(200),
    startDate: zod_1.z.string().refine(time_1.isDateString, 'Use YYYY-MM-DD').optional(),
    totalDays: zod_1.z.number().int().min(1).max(90),
    days: zod_1.z
        .array((0, http_1.strictObject)({ dayNumber: zod_1.z.number().int().min(1).max(90), notes: (0, http_1.optionalText)(2000) }))
        .max(90)
        .optional(),
});
const updateDaySchema = (0, http_1.strictObject)({
    status: zod_1.z.enum(panchakarmaService.DAY_STATUSES),
    notes: zod_1.z.string().max(2000).optional(),
});
const listQuery = zod_1.z.object({
    status: zod_1.z.enum(['Active', 'Completed', 'Cancelled']).optional(),
    patientId: http_1.idSchema.optional(),
    facilityId: http_1.idSchema.optional(),
});
const routes = [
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
        method: 'put',
        path: '/:id/day/:dayId',
        access: { permission: 'panchakarma:write' },
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            const dayId = (0, http_1.parse)(http_1.idSchema, req.params.dayId);
            res.json(await panchakarmaService.updateDay((0, context_1.getCtx)(req), id, dayId, (0, http_1.parse)(updateDaySchema, req.body)));
        },
    },
    {
        method: 'post',
        path: '/:id/complete',
        access: { permission: 'panchakarma:write' },
        handler: async (req, res) => {
            res.json(await panchakarmaService.setTreatmentStatus((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), 'Completed'));
        },
    },
    {
        method: 'post',
        path: '/:id/cancel',
        access: { permission: 'panchakarma:write' },
        handler: async (req, res) => {
            res.json(await panchakarmaService.setTreatmentStatus((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), 'Cancelled'));
        },
    },
];
exports.panchakarmaRoutes = (0, registry_1.buildRouter)('/api/panchakarma', routes);
