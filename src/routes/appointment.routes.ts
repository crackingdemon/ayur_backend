import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { idSchema, optionalText, paginationSchema, parse, requiredText, strictObject } from '../lib/http';
import { isDateString, isTimeString } from '../lib/time';
import * as appointmentService from '../services/appointment.service';
import { VISIT_STATUSES } from '../services/visit.rules';

const date = z.string().refine(isDateString, 'Date must be YYYY-MM-DD');
const time = z.string().refine(isTimeString, 'Time must be HH:mm (24h)');
const doctorParam = z.union([z.literal('me'), idSchema]).optional();

const bookSchema = strictObject({
  isNewPatient: z.boolean(),
  patientId: idSchema.optional(),
  name: optionalText(120),
  age: z.number().int().min(0).max(150).optional(),
  gender: optionalText(30),
  phone: optionalText(30),
  date,
  time,
  duration: z.number().int().min(5).max(480),
  reason: requiredText(500),
  source: requiredText(40),
  facilityId: idSchema.optional(),
  doctorId: idSchema,
  force: z.boolean().optional(),
  bookingRequestId: idSchema.optional(),
});

const statusSchema = strictObject({
  status: z.enum(VISIT_STATUSES),
  reason: optionalText(500),
});

const reassignSchema = strictObject({
  doctorId: idSchema,
  reason: z.string().trim().min(3, 'Give a short reason for the change').max(500),
  force: z.boolean().optional(),
});

const routes: RouteDef[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'appointment:read' },
    handler: async (req, res) => {
      const p = parse(paginationSchema, req.query);
      const q = parse(z.object({ doctorId: doctorParam, status: z.enum(VISIT_STATUSES).optional() }), req.query);
      res.json(await appointmentService.getAppointmentsPaginated(getCtx(req), p, q));
    },
  },
  {
    method: 'get',
    path: '/today',
    access: { permission: 'appointment:read' },
    handler: async (req, res) => {
      const q = parse(z.object({ date: date.optional(), doctorId: doctorParam }), req.query);
      res.json(await appointmentService.getAppointmentsForDay(getCtx(req), q));
    },
  },
  {
    method: 'post',
    path: '/',
    access: { permission: 'appointment:write' },
    idempotent: true,
    handler: async (req, res) => {
      const body = parse(bookSchema, req.body);
      res.status(201).json(await appointmentService.bookAppointment(getCtx(req), body));
    },
  },
  {
    method: 'put',
    path: '/:id/status',
    access: { permission: 'appointment:status' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      const body = parse(statusSchema, req.body);
      res.json(await appointmentService.updateStatus(getCtx(req), id, body.status, body.reason));
    },
  },
  {
    method: 'put',
    path: '/:id/doctor',
    access: { permission: 'appointment:reassign' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      const body = parse(reassignSchema, req.body);
      res.json(await appointmentService.reassignDoctor(getCtx(req), id, body));
    },
  },
];

export const appointmentRoutes = buildRouter('/api/appointments', routes);
