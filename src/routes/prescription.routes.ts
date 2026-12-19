import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { clearableText, idSchema, optionalText, paginationSchema, parse, requiredText, strictObject } from '../lib/http';
import { rupeesSchema } from '../lib/money';
import { isDateString } from '../lib/time';
import * as prescriptionService from '../services/prescription.service';
import { MAX_DAYS, MAX_SESSIONS_PER_DAY } from '../services/panchakarma.service';

/** '' / null / undefined → undefined, so "no inventory item" has one spelling. */
const optionalId = z
  .union([idSchema, z.literal(''), z.null()])
  .optional()
  .transform((v) => (v ? v : undefined));

const itemSchema = strictObject({
  id: z.string().max(64).optional(), // client-side row key; ignored
  inventoryId: optionalId,
  customMedicineName: optionalText(200),
  dosage: requiredText(200),
  frequency: optionalText(200),
  kala: optionalText(200),
  anupana: optionalText(200),
  duration: requiredText(100),
  quantity: z.number().int().min(1, 'Quantity must be at least 1').max(100_000).optional().nullable().transform((v) => v ?? undefined),
  instructions: optionalText(1000),
}).refine((i) => Boolean(i.inventoryId || i.customMedicineName), {
  message: 'Pick a medicine from inventory or type its name',
  path: ['customMedicineName'],
});

/** Accepts YYYY-MM-DD (stored as that calendar date) or a full ISO timestamp. */
const followUpDateSchema = z
  .union([z.string().max(40), z.null()])
  .optional()
  .transform((v, c) => {
    if (!v) return null;
    if (isDateString(v)) return new Date(`${v}T00:00:00.000Z`);
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) {
      c.addIssue({ code: 'custom', message: 'Invalid follow-up date' });
      return z.NEVER;
    }
    return d;
  });

const dayNumber = z.number().int().min(1).max(MAX_DAYS);
const courseSchema = strictObject({
  facilityId: idSchema.optional(),
  packageId: idSchema.optional(),
  name: optionalText(200),
  startDate: z.string().refine(isDateString, 'Use YYYY-MM-DD').optional(),
  totalDays: dayNumber.optional(),
  price: rupeesSchema.nullable().optional(),
  days: z
    .array(
      strictObject({
        dayNumber,
        plan: z.string().max(2000).nullable().optional(),
        sessions: z
          .array(
            strictObject({
              therapyId: idSchema.optional(),
              name: optionalText(120),
              durationMinutes: z.number().int().min(5).max(480).optional(),
              material: clearableText(300),
            }),
          )
          .max(MAX_SESSIONS_PER_DAY)
          .optional(),
      }),
    )
    .max(MAX_DAYS)
    .optional(),
});

const saveSchema = strictObject({
  pathya: optionalText(5000),
  apathya: optionalText(5000),
  vihara: optionalText(5000),
  notes: optionalText(5000),
  followUpDate: followUpDateSchema,
  items: z.array(itemSchema).max(100, 'Too many medicines on one prescription'),
  diagnosis: strictObject({ provisional: clearableText(5000), ayurvedicDiagnosis: clearableText(5000) }).optional(),
  panchakarma: courseSchema.optional(),
});

const dispenseSchema = strictObject({
  items: z
    .record(
      idSchema,
      strictObject({
        quantity: z.number().int().min(0).max(100_000),
        unitPrice: rupeesSchema.optional(),
        discount: rupeesSchema.optional(),
      }),
    )
    .optional(),
});

const listQuery = paginationSchema.extend({
  search: z.string().trim().max(100).optional(),
  status: z.enum(['Pending', 'Dispensed']).optional(),
});

const routes: RouteDef[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'prescription:read' },
    handler: async (req, res) => {
      const q = parse(listQuery, req.query);
      res.json(await prescriptionService.listPrescriptions(getCtx(req), q, q.search || undefined, q.status));
    },
  },
  {
    method: 'get',
    path: '/visit/:visitId',
    access: { permission: 'prescription:read' },
    handler: async (req, res) => {
      res.json(await prescriptionService.getPrescriptionForVisit(getCtx(req), parse(idSchema, req.params.visitId)));
    },
  },
  {
    method: 'get',
    path: '/visit/:visitId/previous',
    access: { permission: 'prescription:read' },
    handler: async (req, res) => {
      res.json(await prescriptionService.getPreviousPrescription(getCtx(req), parse(idSchema, req.params.visitId)));
    },
  },
  {
    method: 'post',
    path: '/visit/:visitId',
    access: { permission: 'prescription:write' },
    // With a Panchakarma course in the body, a retry must not create a second course.
    idempotent: true,
    handler: async (req, res) => {
      const visitId = parse(idSchema, req.params.visitId);
      const body = parse(saveSchema, req.body);
      res.json(await prescriptionService.savePrescription(getCtx(req), visitId, body));
    },
  },
  {
    method: 'post',
    path: '/:id/dispense',
    access: { permission: 'prescription:dispense' },
    idempotent: true,
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      const body = parse(dispenseSchema, req.body ?? {});
      res.json(await prescriptionService.dispensePrescription(getCtx(req), id, body.items ?? {}));
    },
  },
];

export const prescriptionRoutes = buildRouter('/api/prescriptions', routes);
