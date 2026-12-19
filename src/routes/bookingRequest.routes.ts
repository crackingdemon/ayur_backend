import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { idSchema, optionalEmail, optionalText, paginationSchema, parse, requiredText, strictObject } from '../lib/http';
import { isDateString, isTimeString } from '../lib/time';
import { bookingRequestRateLimiter, publicReadRateLimiter } from '../middlewares/rateLimiter.middleware';
import * as publicBooking from '../services/publicBooking.service';
import * as bookingRequests from '../services/bookingRequest.service';

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9-]+$/, 'Invalid clinic link');

const publicRequestSchema = strictObject({
  name: requiredText(120),
  phone: z
    .string()
    .trim()
    .regex(/^\+?[0-9][0-9\s-]{6,18}[0-9]$/, 'Enter a valid phone number'),
  email: optionalEmail(),
  age: z.number({ error: 'Please enter your age' }).int('Age must be a whole number').min(0, 'Enter a valid age').max(120, 'Enter a valid age'),
  gender: z.enum(publicBooking.GENDERS).optional(),
  preferredDate: z.string().refine(isDateString, 'Use YYYY-MM-DD').optional(),
  preferredTime: z.string().refine(isTimeString, 'Use HH:mm').optional(),
  message: optionalText(1000),
  facilityId: idSchema.optional(),
  website: z.string().max(200).optional(),
});

const publicRoutes: RouteDef[] = [
  {
    method: 'get',
    path: '/clinics/:slug',
    access: 'public',
    before: [publicReadRateLimiter],
    handler: async (req, res) => {
      res.json(await publicBooking.getPublicClinic(parse(slugSchema, req.params.slug)));
    },
  },
  {
    // Free slots of one branch on one day (branches with online booking hours).
    method: 'get',
    path: '/clinics/:slug/slots',
    access: 'public',
    before: [publicReadRateLimiter],
    handler: async (req, res) => {
      const slug = parse(slugSchema, req.params.slug);
      const q = parse(slotsQuery, req.query);
      res.json(await publicBooking.getPublicSlots(slug, q.facilityId, q.date));
    },
  },
  {
    method: 'post',
    path: '/clinics/:slug/booking-requests',
    access: 'public',
    before: [bookingRequestRateLimiter],
    handler: async (req, res) => {
      const slug = parse(slugSchema, req.params.slug);
      const body = parse(publicRequestSchema, req.body);
      res.status(202).json(await publicBooking.createBookingRequest(slug, { ...body, phone: body.phone.replace(/[\s-]/g, '') }, req.ip));
    },
  },
];

const listQuery = paginationSchema.extend({
  status: z.enum(bookingRequests.REQUEST_STATUSES).optional(),
  q: z.string().trim().max(100).optional(),
});
const slotsQuery = z.object({
  date: z.string().refine(isDateString, 'Use YYYY-MM-DD'),
  facilityId: idSchema.optional(),
});
const statusSchema = strictObject({ status: z.enum(['New', 'Dismissed']) });

const staffRoutes: RouteDef[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'booking-request:read' },
    handler: async (req, res) => {
      const q = parse(listQuery, req.query);
      res.json(await bookingRequests.listBookingRequests(getCtx(req), q, q.status, q.q || undefined));
    },
  },
  {
    method: 'patch',
    path: '/:id',
    access: { permission: 'booking-request:write' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      res.json(await bookingRequests.setBookingRequestStatus(getCtx(req), id, parse(statusSchema, req.body).status));
    },
  },
];

export const publicRoutesRouter = buildRouter('/api/public', publicRoutes);
export const bookingRequestRoutes = buildRouter('/api/booking-requests', staffRoutes);
