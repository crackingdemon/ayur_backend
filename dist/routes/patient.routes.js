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
exports.patientRoutes = void 0;
const zod_1 = require("zod");
const registry_1 = require("./registry");
const context_1 = require("../auth/context");
const http_1 = require("../lib/http");
const patientService = __importStar(require("../services/patient.service"));
const patientSchema = (0, http_1.strictObject)({
    name: (0, http_1.requiredText)(120),
    age: zod_1.z.number().int().min(0, 'Age cannot be negative').max(150),
    gender: (0, http_1.requiredText)(30),
    phone: (0, http_1.requiredText)(30),
    email: (0, http_1.optionalEmail)(),
    bloodGroup: (0, http_1.optionalText)(10),
    allergies: (0, http_1.optionalText)(2000),
    pastHistory: (0, http_1.optionalText)(5000),
    drugHistory: (0, http_1.optionalText)(5000),
    personalHistory: (0, http_1.optionalText)(5000),
    familyHistory: (0, http_1.optionalText)(5000),
    /** Branch the patient registers at (its code goes into the patient ID). Defaults to the current branch. */
    facilityId: http_1.idSchema.optional(),
});
const patientUpdateSchema = (0, http_1.strictObject)({
    name: (0, http_1.requiredText)(120).optional(),
    age: zod_1.z.number().int().min(0, 'Age cannot be negative').max(150).optional(),
    gender: (0, http_1.requiredText)(30).optional(),
    phone: (0, http_1.requiredText)(30).optional(),
    email: (0, http_1.clearableEmail)(),
    bloodGroup: (0, http_1.clearableText)(10),
    allergies: (0, http_1.clearableText)(2000),
    pastHistory: (0, http_1.clearableText)(5000),
    drugHistory: (0, http_1.clearableText)(5000),
    personalHistory: (0, http_1.clearableText)(5000),
    familyHistory: (0, http_1.clearableText)(5000),
});
const text = zod_1.z.string().max(10000).optional();
const modernEMRSchema = (0, http_1.strictObject)({
    chiefComplaints: text,
    hpi: text,
    pulse: zod_1.z.string().max(50).optional(),
    bp: zod_1.z.string().max(50).optional(),
    temp: zod_1.z.string().max(50).optional(),
    systemicExam: text,
    investigations: text,
});
const dosha = zod_1.z.number().int().min(0).max(100).optional();
const ayurvedicEMRSchema = (0, http_1.strictObject)({
    prakruti: text, vikruti: text, sara: text, samhanana: text, pramana: text, satmya: text, satva: text,
    aharaShakti: text, vyayamaShakti: text, vaya: text, nadi: text, mootra: text, mala: text, jihva: text,
    shabda: text, sparsha: text, drik: text, aakruti: text, vata: dosha, pitta: dosha, kapha: dosha,
    affectedDhatu: text, srotodushtiType: text, agni: text, ama: text, kostha: text, nidana: text,
});
const diagnosisSchema = (0, http_1.strictObject)({
    provisional: text,
    differential: text,
    ayurvedicDiagnosis: text,
    samprapti: text,
    chikitsa: text,
});
function emrRoute(path, kind, schema) {
    return {
        method: 'put',
        path,
        access: { permission: 'emr:write' },
        handler: async (req, res) => {
            const patientId = (0, http_1.parse)(http_1.idSchema, req.params.id);
            const visitId = (0, http_1.parse)(http_1.idSchema, req.params.visitId);
            const body = (0, http_1.parse)(schema, req.body);
            res.json(await patientService.upsertClinicalRecord((0, context_1.getCtx)(req), kind, patientId, visitId, body));
        },
    };
}
const routes = [
    {
        method: 'get',
        path: '/',
        access: { permission: 'patient:read' },
        handler: async (req, res) => {
            const p = (0, http_1.parse)(http_1.paginationSchema.extend({ limit: zod_1.z.coerce.number().int().min(1).max(100).default(50) }), req.query);
            const { search } = (0, http_1.parse)(zod_1.z.object({ search: zod_1.z.string().trim().max(100).optional() }), req.query);
            res.json(await patientService.listPatients((0, context_1.getCtx)(req), p, search || undefined));
        },
    },
    {
        method: 'get',
        path: '/:id',
        access: { permission: 'patient:read' },
        handler: async (req, res) => {
            res.json(await patientService.getPatient((0, context_1.getCtx)(req), (0, http_1.parse)(http_1.idSchema, req.params.id)));
        },
    },
    {
        method: 'post',
        path: '/',
        access: { permission: 'patient:write' },
        handler: async (req, res) => {
            res.status(201).json(await patientService.createPatient((0, context_1.getCtx)(req), (0, http_1.parse)(patientSchema, req.body)));
        },
    },
    {
        method: 'put',
        path: '/:id',
        access: { permission: 'patient:write' },
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            res.json(await patientService.updatePatient((0, context_1.getCtx)(req), id, (0, http_1.parse)(patientUpdateSchema, req.body)));
        },
    },
    emrRoute('/:id/visits/:visitId/modern-emr', 'modernEMR', modernEMRSchema),
    emrRoute('/:id/visits/:visitId/ayurvedic-emr', 'ayurvedicEMR', ayurvedicEMRSchema),
    emrRoute('/:id/visits/:visitId/diagnosis', 'diagnosis', diagnosisSchema),
    {
        method: 'get',
        path: '/:id/history',
        access: { permission: 'patient:read' },
        handler: async (req, res) => {
            const id = (0, http_1.parse)(http_1.idSchema, req.params.id);
            const p = (0, http_1.parse)(http_1.paginationSchema.extend({ limit: zod_1.z.coerce.number().int().min(1).max(50).default(5) }), req.query);
            res.json(await patientService.getPatientHistory((0, context_1.getCtx)(req), id, p));
        },
    },
];
exports.patientRoutes = (0, registry_1.buildRouter)('/api/patients', routes);
