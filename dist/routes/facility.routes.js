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
exports.organizationRoutes = exports.facilityRoutes = void 0;
const zod_1 = require("zod");
const registry_1 = require("./registry");
const context_1 = require("../auth/context");
const http_1 = require("../lib/http");
const facilityService = __importStar(require("../services/facility.service"));
const patientEmail = __importStar(require("../services/patientEmail.service"));
const facilitySchema = (0, http_1.strictObject)({
    name: (0, http_1.requiredText)(120),
    type: (0, http_1.optionalText)(40),
    address: (0, http_1.optionalText)(300),
    phone: (0, http_1.optionalText)(30),
    onlineBooking: zod_1.z.boolean().optional(),
    /** Short code used in patient IDs (MAI → MAI-2026-0001). Made from the name when left out. */
    code: zod_1.z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z][A-Z0-9]{1,4}$/, 'Use 2–5 letters or digits, starting with a letter (e.g. MAI)')
        .optional(),
});
const routes = [
    {
        method: 'get',
        path: '/',
        access: { permission: 'facility:read' },
        handler: async (req, res) => {
            res.json(await facilityService.listAccessibleFacilities((0, context_1.getCtx)(req)));
        },
    },
    {
        method: 'get',
        path: '/my-access',
        access: { permission: 'facility:read' },
        handler: async (req, res) => {
            res.json(await facilityService.listAccessibleFacilities((0, context_1.getCtx)(req)));
        },
    },
    {
        method: 'post',
        path: '/',
        access: { permission: 'facility:manage' },
        handler: async (req, res) => {
            const body = (0, http_1.parse)(facilitySchema, req.body);
            res.status(201).json(await facilityService.createFacility((0, context_1.getCtx)(req), body));
        },
    },
    {
        method: 'patch',
        path: '/:facilityId',
        access: { permission: 'facility:manage' },
        handler: async (req, res) => {
            const facilityId = (0, http_1.parse)(http_1.idSchema, req.params.facilityId);
            const body = (0, http_1.parse)(facilitySchema.partial(), req.body);
            res.json(await facilityService.updateFacility((0, context_1.getCtx)(req), facilityId, body));
        },
    },
    {
        method: 'post',
        path: '/switch',
        access: { permission: 'facility:read' },
        handler: async (req, res) => {
            const { facilityId } = (0, http_1.parse)((0, http_1.strictObject)({ facilityId: http_1.idSchema }), req.body);
            await facilityService.setPrimaryFacility((0, context_1.getCtx)(req), facilityId);
            res.json({ success: true });
        },
    },
];
exports.facilityRoutes = (0, registry_1.buildRouter)('/api/facilities', routes);
const orgRoutes = [
    {
        method: 'get',
        path: '/',
        access: 'authenticated',
        handler: async (req, res) => {
            res.json(await facilityService.getOrganization((0, context_1.getCtx)(req)));
        },
    },
    {
        method: 'patch',
        path: '/',
        access: { permission: 'org:manage' },
        handler: async (req, res) => {
            const body = (0, http_1.parse)((0, http_1.strictObject)({
                name: (0, http_1.requiredText)(120).optional(),
                address: zod_1.z.string().trim().max(300).nullable().optional(),
                timezone: zod_1.z.string().trim().min(1).max(64).optional(),
            }), req.body);
            res.json(await facilityService.updateOrganization((0, context_1.getCtx)(req), body));
        },
    },
    {
        // Patient emails: on/off, meeting link, and the sender the server uses (no secrets).
        method: 'get',
        path: '/patient-emails',
        access: 'authenticated',
        handler: async (req, res) => {
            res.json(await patientEmail.getEmailSettings((0, context_1.getCtx)(req)));
        },
    },
    {
        method: 'patch',
        path: '/patient-emails',
        access: { permission: 'org:manage' },
        handler: async (req, res) => {
            const body = (0, http_1.parse)((0, http_1.strictObject)({ emailPatients: zod_1.z.boolean().optional(), meetingLink: (0, http_1.meetingLinkSchema)().optional() }), req.body);
            res.json(await patientEmail.updateEmailSettings((0, context_1.getCtx)(req), body));
        },
    },
    {
        method: 'post',
        path: '/patient-emails/test',
        access: { permission: 'org:manage' },
        handler: async (req, res) => {
            const body = (0, http_1.parse)((0, http_1.strictObject)({ to: (0, http_1.optionalEmail)() }), req.body ?? {});
            res.json(await patientEmail.sendTestEmail((0, context_1.getCtx)(req), body.to));
        },
    },
    {
        method: 'get',
        path: '/patient-emails/log',
        access: { permission: 'org:manage' },
        handler: async (req, res) => {
            const q = (0, http_1.parse)(zod_1.z.object({ limit: zod_1.z.coerce.number().int().min(1).max(100).default(30) }), req.query);
            res.json(await patientEmail.listRecentEmails((0, context_1.getCtx)(req), q.limit));
        },
    },
];
exports.organizationRoutes = (0, registry_1.buildRouter)('/api/organization', orgRoutes);
