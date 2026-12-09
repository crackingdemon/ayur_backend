import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { idSchema, optionalText, parse, requiredText, strictObject } from '../lib/http';
import { isDateString } from '../lib/time';
import * as panchakarmaService from '../services/panchakarma.service';

const createSchema = strictObject({
  patientId: idSchema,
  visitId: idSchema.optional(),
  facilityId: idSchema.optional(),
  name: requiredText(200),
  startDate: z.string().refine(isDateString, 'Use YYYY-MM-DD').optional(),
  totalDays: z.number().int().min(1).max(90),
  days: z
    .array(strictObject({ dayNumber: z.number().int().min(1).max(90), notes: optionalText(2000) }))
    .max(90)
    .optional(),
});

const updateDaySchema = strictObject({
  status: z.enum(panchakarmaService.DAY_STATUSES),
  notes: z.string().max(2000).optional(),
});

const listQuery = z.object({
  status: z.enum(['Active', 'Completed', 'Cancelled']).optional(),
  patientId: idSchema.optional(),
  facilityId: idSchema.optional(),
});

const routes: RouteDef[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'panchakarma:read' },
    handler: async (req, res) => {
      res.json(await panchakarmaService.listTreatments(getCtx(req), parse(listQuery, req.query)));
    },
  },
  {
    method: 'get',
    path: '/:id',
    access: { permission: 'panchakarma:read' },
    handler: async (req, res) => {
      res.json(await panchakarmaService.getTreatment(getCtx(req), parse(idSchema, req.params.id)));
    },
  },
  {
    method: 'post',
    path: '/',
    access: { permission: 'panchakarma:write' },
    idempotent: true,
    handler: async (req, res) => {
      res.status(201).json(await panchakarmaService.createTreatment(getCtx(req), parse(createSchema, req.body)));
    },
  },
  {
    method: 'put',
    path: '/:id/day/:dayId',
    access: { permission: 'panchakarma:write' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      const dayId = parse(idSchema, req.params.dayId);
      res.json(await panchakarmaService.updateDay(getCtx(req), id, dayId, parse(updateDaySchema, req.body)));
    },
  },
  {
    method: 'post',
    path: '/:id/complete',
    access: { permission: 'panchakarma:write' },
    handler: async (req, res) => {
      res.json(await panchakarmaService.setTreatmentStatus(getCtx(req), parse(idSchema, req.params.id), 'Completed'));
    },
  },
  {
    method: 'post',
    path: '/:id/cancel',
    access: { permission: 'panchakarma:write' },
    handler: async (req, res) => {
      res.json(await panchakarmaService.setTreatmentStatus(getCtx(req), parse(idSchema, req.params.id), 'Cancelled'));
    },
  },
];

export const panchakarmaRoutes = buildRouter('/api/panchakarma', routes);
