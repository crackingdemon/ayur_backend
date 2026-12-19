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
exports.prescriptionTemplateRoutes = void 0;
const zod_1 = require("zod");
const registry_1 = require("./registry");
const context_1 = require("../auth/context");
const http_1 = require("../lib/http");
const templateService = __importStar(require("../services/prescriptionTemplate.service"));
const itemSchema = (0, http_1.strictObject)({
    inventoryId: zod_1.z.union([http_1.idSchema, zod_1.z.null()]).optional(),
    name: (0, http_1.requiredText)(200),
    dosage: (0, http_1.requiredText)(200),
    frequency: (0, http_1.clearableText)(200),
    kala: (0, http_1.clearableText)(200),
    anupana: (0, http_1.clearableText)(200),
    duration: (0, http_1.requiredText)(100),
    quantity: zod_1.z.number().int().min(1).max(100_000).nullable().optional(),
    instructions: (0, http_1.clearableText)(1000),
});
const templateSchema = (0, http_1.strictObject)({
    name: (0, http_1.requiredText)(120),
    items: zod_1.z.array(itemSchema).max(100, 'Too many medicines in one template'),
    pathya: (0, http_1.clearableText)(5000),
    apathya: (0, http_1.clearableText)(5000),
    vihara: (0, http_1.clearableText)(5000),
    notes: (0, http_1.clearableText)(5000),
}).refine((t) => t.items.length > 0 || t.pathya || t.apathya || t.vihara || t.notes, {
    message: 'A template needs at least one medicine or some advice',
    path: ['items'],
});
const routes = [
    {
        method: 'get',
        path: '/',
        access: { permission: 'prescription:read' },
        handler: async (req, res) => {
            res.json(await templateService.listTemplates((0, context_1.getCtx)(req)));
        },
    },
    {
        method: 'post',
        path: '/',
        access: { permission: 'prescription:write' },
        idempotent: true,
        handler: async (req, res) => {
            res.status(201).json(await templateService.createTemplate((0, context_1.getCtx)(req), (0, http_1.parse)(templateSchema, req.body)));
        },
    },
    {
        method: 'put',
        path: '/:id',
        access: { permission: 'prescription:write' },
        handler: async (req, res) => {
            res.json(await templateService.updateTemplate((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id), (0, http_1.parse)(templateSchema, req.body)));
        },
    },
    {
        method: 'delete',
        path: '/:id',
        access: { permission: 'prescription:write' },
        handler: async (req, res) => {
            res.json(await templateService.deleteTemplate((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id)));
        },
    },
];
exports.prescriptionTemplateRoutes = (0, registry_1.buildRouter)('/api/prescription-templates', routes);
