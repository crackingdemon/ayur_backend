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
exports.onlineBookingRoutes = void 0;
const zod_1 = require("zod");
const registry_1 = require("./registry");
const context_1 = require("../auth/context");
const http_1 = require("../lib/http");
const time_1 = require("../lib/time");
const onlineBooking = __importStar(require("../services/onlineBooking.service"));
const time = zod_1.z.string().refine((v) => (0, time_1.isTimeString)(v) || v === '24:00', 'Time must be HH:mm');
const date = zod_1.z.string().refine(time_1.isDateString, 'Date must be YYYY-MM-DD');
const branchSchema = (0, http_1.strictObject)({
    onlineBooking: zod_1.z.boolean().optional(),
    slotMinutes: zod_1.z
        .number()
        .int()
        .refine((v) => onlineBooking.SLOT_CHOICES.includes(v), 'Choose a listed slot length')
        .optional(),
    capacity: zod_1.z.number().int().min(1).max(onlineBooking.MAX_SLOT_CAPACITY).optional(),
    hours: zod_1.z
        .array((0, http_1.strictObject)({ dayOfWeek: zod_1.z.number().int().min(0).max(6), start: time, end: time }))
        .max(70)
        .optional(),
});
const closureSchema = (0, http_1.strictObject)({ startDate: date, endDate: date, reason: (0, http_1.optionalText)(200) });
const dayQuery = (0, http_1.strictObject)({ date });
const routes = [
    {
        // Public link, branch visibility, hours and closed days of every branch the user can see.
        method: 'get',
        path: '/',
        access: { permission: 'facility:read' },
        handler: async (req, res) => {
            res.json(await onlineBooking.getSettings((0, context_1.getCtx)(req)));
        },
    },
    {
        method: 'put',
        path: '/branches/:facilityId',
        access: { permission: 'facility:manage' },
        handler: async (req, res) => {
            const facilityId = (0, http_1.parse)(http_1.idSchema, req.params.facilityId);
            res.json(await onlineBooking.updateBranch((0, context_1.getCtx)(req), facilityId, (0, http_1.parse)(branchSchema, req.body)));
        },
    },
    {
        // One day slot by slot: free, held by an online request, or taken by an appointment (counts only, no patient details).
        method: 'get',
        path: '/branches/:facilityId/day',
        access: { permission: 'facility:read' },
        handler: async (req, res) => {
            const facilityId = (0, http_1.parse)(http_1.idSchema, req.params.facilityId);
            const { date: day } = (0, http_1.parse)(dayQuery, req.query);
            res.json(await onlineBooking.getDayBoard((0, context_1.getCtx)(req), facilityId, day));
        },
    },
    {
        method: 'post',
        path: '/branches/:facilityId/closures',
        access: { permission: 'facility:manage' },
        handler: async (req, res) => {
            const facilityId = (0, http_1.parse)(http_1.idSchema, req.params.facilityId);
            res.status(201).json(await onlineBooking.addClosure((0, context_1.getCtx)(req), facilityId, (0, http_1.parse)(closureSchema, req.body)));
        },
    },
    {
        method: 'delete',
        path: '/closures/:closureId',
        access: { permission: 'facility:manage' },
        handler: async (req, res) => {
            res.json(await onlineBooking.deleteClosure((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.closureId)));
        },
    },
];
exports.onlineBookingRoutes = (0, registry_1.buildRouter)('/api/online-booking', routes);
