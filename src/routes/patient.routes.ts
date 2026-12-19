import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { clearableEmail, clearableText, idSchema, optionalEmail, optionalText, paginationSchema, parse, requiredText, strictObject } from '../lib/http';
import * as patientService from '../services/patient.service';

const patientSchema = strictObject({
  name: requiredText(120),
  age: z.number().int().min(0, 'Age cannot be negative').max(150),
  gender: requiredText(30),
  phone: requiredText(30),
  email: optionalEmail(),
  bloodGroup: optionalText(10),
  allergies: optionalText(2000),
  pastHistory: optionalText(5000),
  drugHistory: optionalText(5000),
  personalHistory: optionalText(5000),
  familyHistory: optionalText(5000),
  /** Branch the patient registers at (its code goes into the patient ID). Defaults to the current branch. */
  facilityId: idSchema.optional(),
});

const patientUpdateSchema = strictObject({
  name: requiredText(120).optional(),
  age: z.number().int().min(0, 'Age cannot be negative').max(150).optional(),
  gender: requiredText(30).optional(),
  phone: requiredText(30).optional(),
  email: clearableEmail(),
  bloodGroup: clearableText(10),
  allergies: clearableText(2000),
  pastHistory: clearableText(5000),
  drugHistory: clearableText(5000),
  personalHistory: clearableText(5000),
  familyHistory: clearableText(5000),
});

const text = z.string().max(10000).optional();
const modernEMRSchema = strictObject({
  chiefComplaints: text,
  hpi: text,
  pulse: z.string().max(50).optional(),
  bp: z.string().max(50).optional(),
  temp: z.string().max(50).optional(),
  systemicExam: text,
  investigations: text,
});

const dosha = z.number().int().min(0).max(100).optional();
const ayurvedicEMRSchema = strictObject({
  prakruti: text, vikruti: text, sara: text, samhanana: text, pramana: text, satmya: text, satva: text,
  aharaShakti: text, vyayamaShakti: text, vaya: text, nadi: text, mootra: text, mala: text, jihva: text,
  shabda: text, sparsha: text, drik: text, aakruti: text, vata: dosha, pitta: dosha, kapha: dosha,
  affectedDhatu: text, srotodushtiType: text, agni: text, ama: text, kostha: text, nidana: text,
});

const diagnosisSchema = strictObject({
  provisional: text,
  differential: text,
  ayurvedicDiagnosis: text,
  samprapti: text,
  chikitsa: text,
});

function emrRoute(path: string, kind: 'modernEMR' | 'ayurvedicEMR' | 'diagnosis', schema: z.ZodType): RouteDef {
  return {
    method: 'put',
    path,
    access: { permission: 'emr:write' },
    handler: async (req, res) => {
      const patientId = parse(idSchema, req.params.id);
      const visitId = parse(idSchema, req.params.visitId);
      const body = parse(schema, req.body) as Record<string, unknown>;
      res.json(await patientService.upsertClinicalRecord(getCtx(req), kind, patientId, visitId, body));
    },
  };
}

const routes: RouteDef[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'patient:read' },
    handler: async (req, res) => {
      const p = parse(paginationSchema.extend({ limit: z.coerce.number().int().min(1).max(100).default(50) }), req.query);
      const { search } = parse(z.object({ search: z.string().trim().max(100).optional() }), req.query);
      res.json(await patientService.listPatients(getCtx(req), p, search || undefined));
    },
  },
  {
    method: 'get',
    path: '/:id',
    access: { permission: 'patient:read' },
    handler: async (req, res) => {
      res.json(await patientService.getPatient(getCtx(req), parse(idSchema, req.params.id)));
    },
  },
  {
    method: 'post',
    path: '/',
    access: { permission: 'patient:write' },
    handler: async (req, res) => {
      res.status(201).json(await patientService.createPatient(getCtx(req), parse(patientSchema, req.body)));
    },
  },
  {
    method: 'put',
    path: '/:id',
    access: { permission: 'patient:write' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      res.json(await patientService.updatePatient(getCtx(req), id, parse(patientUpdateSchema, req.body)));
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
      const id = parse(idSchema, req.params.id);
      const p = parse(paginationSchema.extend({ limit: z.coerce.number().int().min(1).max(50).default(5) }), req.query);
      res.json(await patientService.getPatientHistory(getCtx(req), id, p));
    },
  },
];

export const patientRoutes = buildRouter('/api/patients', routes);
