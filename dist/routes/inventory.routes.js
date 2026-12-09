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
exports.inventoryRoutes = void 0;
const zod_1 = require("zod");
const registry_1 = require("./registry");
const context_1 = require("../auth/context");
const http_1 = require("../lib/http");
const money_1 = require("../lib/money");
const inventoryService = __importStar(require("../services/inventory.service"));
const createSchema = (0, http_1.strictObject)({
    name: (0, http_1.requiredText)(200),
    type: (0, http_1.requiredText)(60),
    stockCount: zod_1.z.number().int().min(0, 'Stock cannot be negative').max(10_000_000).optional(),
    unit: zod_1.z.string().trim().max(30).optional(),
    price: money_1.rupeesSchema.optional(),
    facilityId: zod_1.z.union([http_1.idSchema, zod_1.z.null()]).optional(),
});
const updateSchema = (0, http_1.strictObject)({
    name: (0, http_1.requiredText)(200).optional(),
    type: (0, http_1.requiredText)(60).optional(),
    unit: zod_1.z.string().trim().min(1).max(30).optional(),
    price: money_1.rupeesSchema.optional(),
});
const adjustSchema = (0, http_1.strictObject)({
    change: zod_1.z
        .number()
        .int()
        .min(-10_000_000)
        .max(10_000_000)
        .refine((n) => n !== 0, 'Change cannot be zero'),
    type: zod_1.z.enum(inventoryService.ADJUSTMENT_TYPES),
    reason: zod_1.z.string().trim().min(3, 'Give a reason').max(500),
});
const listQuery = http_1.paginationSchema.extend({
    search: zod_1.z.string().trim().max(100).optional(),
    status: zod_1.z.enum(['low_stock', '']).optional(),
});
const routes = [
    {
        method: 'get',
        path: '/search',
        access: { anyOf: ['inventory:read', 'prescription:write'] },
        handler: async (req, res) => {
            const q = (0, http_1.parse)(zod_1.z.string().trim().max(100).optional(), req.query.q) ?? '';
            res.json(await inventoryService.searchInventory((0, context_1.getCtx)(req), q));
        },
    },
    {
        method: 'get',
        path: '/',
        access: { permission: 'inventory:read' },
        handler: async (req, res) => {
            const q = (0, http_1.parse)(listQuery, req.query);
            res.json(await inventoryService.listInventory((0, context_1.getCtx)(req), q, q.search || undefined, q.status || undefined));
        },
    },
    {
        method: 'post',
        path: '/',
        access: { permission: 'inventory:write' },
        idempotent: true,
        handler: async (req, res) => {
            res.status(201).json(await inventoryService.createInventory((0, context_1.getCtx)(req), (0, http_1.parse)(createSchema, req.body)));
        },
    },
    {
        method: 'patch',
        path: '/:id',
        access: { permission: 'inventory:write' },
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            res.json(await inventoryService.updateInventory((0, context_1.getCtx)(req), id, (0, http_1.parse)(updateSchema, req.body)));
        },
    },
    {
        method: 'post',
        path: '/:id/adjust',
        access: { permission: 'inventory:write' },
        idempotent: true,
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            res.json(await inventoryService.adjustStock((0, context_1.getCtx)(req), id, (0, http_1.parse)(adjustSchema, req.body)));
        },
    },
    {
        method: 'get',
        path: '/:id/ledger',
        access: { permission: 'inventory:read' },
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            res.json(await inventoryService.getLedger((0, context_1.getCtx)(req), id, (0, http_1.parse)(http_1.paginationSchema, req.query)));
        },
    },
];
exports.inventoryRoutes = (0, registry_1.buildRouter)('/api/inventory', routes);
