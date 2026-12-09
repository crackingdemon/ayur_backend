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
exports.financeRoutes = void 0;
const zod_1 = require("zod");
const registry_1 = require("./registry");
const context_1 = require("../auth/context");
const http_1 = require("../lib/http");
const money_1 = require("../lib/money");
const time_1 = require("../lib/time");
const financeService = __importStar(require("../services/finance.service"));
const dateString = zod_1.z.string().refine(time_1.isDateString, 'Use YYYY-MM-DD');
const createSchema = (0, http_1.strictObject)({
    type: zod_1.z.enum(financeService.TRANSACTION_TYPES),
    amount: money_1.rupeesSchema.refine((n) => n > 0, 'Amount must be more than zero'),
    category: (0, http_1.requiredText)(100),
    description: (0, http_1.optionalText)(1000),
    date: dateString.optional(),
    facilityId: zod_1.z.union([http_1.idSchema, zod_1.z.null()]).optional(),
});
const listQuery = http_1.paginationSchema.extend({
    type: zod_1.z.enum(financeService.TRANSACTION_TYPES).optional(),
    from: dateString.optional(),
    to: dateString.optional(), // inclusive
});
const routes = [
    {
        method: 'get',
        path: '/transactions',
        access: { permission: 'finance:read' },
        handler: async (req, res) => {
            const ctx = (0, context_1.getCtx)(req);
            const q = (0, http_1.parse)(listQuery, req.query);
            res.json(await financeService.listTransactions(ctx, q, {
                type: q.type,
                from: q.from ? (0, time_1.zonedToUtc)(q.from, '00:00', ctx.timezone) : undefined,
                to: q.to ? (0, time_1.zonedToUtc)((0, time_1.addDays)(q.to, 1), '00:00', ctx.timezone) : undefined,
            }));
        },
    },
    {
        method: 'post',
        path: '/transactions',
        access: { permission: 'finance:write' },
        idempotent: true,
        handler: async (req, res) => {
            const ctx = (0, context_1.getCtx)(req);
            const body = (0, http_1.parse)(createSchema, req.body);
            // A dated entry is placed at noon clinic time so it never slips into the neighbouring day.
            const date = body.date ? (0, time_1.zonedToUtc)(body.date, '12:00', ctx.timezone) : undefined;
            res.status(201).json(await financeService.addTransaction(ctx, { ...body, date }));
        },
    },
];
exports.financeRoutes = (0, registry_1.buildRouter)('/api/finance', routes);
