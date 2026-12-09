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
exports.billingRoutes = void 0;
const zod_1 = require("zod");
const registry_1 = require("./registry");
const context_1 = require("../auth/context");
const http_1 = require("../lib/http");
const money_1 = require("../lib/money");
const billingService = __importStar(require("../services/billing.service"));
const lineSchema = (0, http_1.strictObject)({
    description: (0, http_1.requiredText)(200),
    quantity: zod_1.z.number().int().min(1).max(100_000),
    unitPrice: money_1.rupeesSchema.optional(),
    discount: money_1.rupeesSchema.optional(),
    // accepted for compatibility; the server always recomputes line totals
    totalPrice: money_1.rupeesSchema.optional(),
    inventoryId: http_1.idSchema.optional(),
});
const createInvoiceSchema = (0, http_1.strictObject)({
    prescriptionId: http_1.idSchema.optional(),
    items: zod_1.z.array(lineSchema).min(1, 'Add at least one item').max(200),
    // Optional client totals: if sent they must match the server's computation.
    subTotal: money_1.rupeesSchema.optional(),
    discount: money_1.rupeesSchema.optional(),
    totalAmount: money_1.rupeesSchema.optional(),
});
const payInvoiceSchema = (0, http_1.strictObject)({ paymentMethod: zod_1.z.enum(billingService.PAYMENT_METHODS) });
const cancelSchema = (0, http_1.strictObject)({ reason: zod_1.z.string().trim().min(3, 'Give a reason').max(500) });
const routes = [
    {
        method: 'get',
        path: '/patients/:patientId/pending',
        access: { permission: 'billing:read' },
        handler: async (req, res) => {
            res.json(await billingService.getPatientPendingBills((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.patientId)));
        },
    },
    {
        method: 'post',
        path: '/patients/:patientId/invoice',
        access: { permission: 'billing:write' },
        idempotent: true,
        handler: async (req, res) => {
            const patientId = (0, http_1.parse)(http_1.idSchema, req.params.patientId);
            const body = (0, http_1.parse)(createInvoiceSchema, req.body);
            res.status(201).json(await billingService.createInvoice((0, context_1.getCtx)(req), patientId, body));
        },
    },
    {
        method: 'post',
        path: '/invoice/:invoiceId/pay',
        access: { permission: 'billing:write' },
        idempotent: true,
        handler: async (req, res) => {
            const invoiceId = (0, http_1.parse)(http_1.idSchema, req.params.invoiceId);
            const body = (0, http_1.parse)(payInvoiceSchema, req.body);
            res.json(await billingService.processPayment((0, context_1.getCtx)(req), invoiceId, body.paymentMethod));
        },
    },
    {
        method: 'post',
        path: '/invoice/:invoiceId/cancel',
        access: { permission: 'billing:write' },
        handler: async (req, res) => {
            const invoiceId = (0, http_1.parse)(http_1.idSchema, req.params.invoiceId);
            const body = (0, http_1.parse)(cancelSchema, req.body);
            res.json(await billingService.cancelInvoice((0, context_1.getCtx)(req), invoiceId, body.reason));
        },
    },
];
exports.billingRoutes = (0, registry_1.buildRouter)('/api/billing', routes);
