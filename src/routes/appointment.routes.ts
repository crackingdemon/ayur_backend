import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { idSchema, optionalEmail, optionalText, paginationSchema, parse, requiredText, strictObject } from '../lib/http';
import { isDateString, isTimeString } from '../lib/time';
import * as appointmentService from '../services/appointment.service';
import * as patientEmail from '../services/patientEmail.service';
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
  // Same rule as the public booking form: 8–20 characters, digits with optional +, spaces and dashes.
  phone: z.string().trim().regex(/^\+?[0-9][0-9\s-]{6,18}[0-9]$/, 'Enter a valid phone number').optional(),
  date,
  time,
  duration: z.number().int().min(5).max(480),
  reason: requiredText(500),
  source: requiredText(40),
  facilityId: idSchema.optional(),
  doctorId: idSchema,
  force: z.boolean().optional(),
  allowPast: z.boolean().optional(),
  bookingRequestId: idSchema.optional(),
  email: optionalEmail(),
  isOnline: z.boolean().optional(),
  notifyPatient: z.boolean().optional(),
  allowSharedLink: z.boolean().optional(),
});

const statusSchema = strictObject({
  status: z.enum(VISIT_STATUSES),
  reason: optionalText(500),
});

const reassignSchema = strictObject({
  doctorId: idSchema,
  reason: z.string().trim().min(3, 'Give a short reason for the change').max(500),
  force: z.boolean().optional(),
  allowSharedLink: z.boolean().optional(),
});

const rescheduleSchema = strictObject({
  date,
  time,
  duration: z.number().int().min(5).max(480),
  facilityId: idSchema.optional(),
  reason: z.string().trim().min(3, 'Give a short reason for the change').max(500),
  force: z.boolean().optional(),
  allowPast: z.boolean().optional(),
  allowSharedLink: z.boolean().optional(),
});

const onlineSchema = strictObject({ isOnline: z.boolean(), allowSharedLink: z.boolean().optional() });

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
    // One Vaidya's day (hours, leave, bookings) so the desk sees free times before booking.
    method: 'get',
    path: '/doctor-day',
    access: { permission: 'appointment:read' },
    handler: async (req, res) => {
      const q = parse(z.object({ doctorId: idSchema, date, facilityId: idSchema.optional() }), req.query);
      res.json(await appointmentService.getDoctorDay(getCtx(req), q));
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
  {
    // Move a scheduled appointment to another time, length or branch (same patient, same doctor).
    method: 'put',
    path: '/:id/schedule',
    access: { permission: 'appointment:write' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      const body = parse(rescheduleSchema, req.body);
      res.json(await appointmentService.rescheduleAppointment(getCtx(req), id, body));
    },
  },
  {
    // Online (video) consultation or in person.
    method: 'put',
    path: '/:id/online',
    access: { permission: 'appointment:write' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      res.json(await appointmentService.setOnline(getCtx(req), id, parse(onlineSchema, req.body)));
    },
  },
  {
    // Emails sent to the patient about this appointment.
    method: 'get',
    path: '/:id/emails',
    access: { permission: 'appointment:read' },
    handler: async (req, res) => {
      res.json(await patientEmail.listVisitEmails(getCtx(req), parse(idSchema, req.params.id)));
    },
  },
  {
    // Email the patient the current details again.
    method: 'post',
    path: '/:id/emails',
    access: { permission: 'appointment:write' },
    handler: async (req, res) => {
      parse(strictObject({}), req.body ?? {});
      res.status(202).json(await patientEmail.resendVisitEmail(getCtx(req), parse(idSchema, req.params.id)));
    },
  },
];

export const appointmentRoutes = buildRouter('/api/appointments', routes);
