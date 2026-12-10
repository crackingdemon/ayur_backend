import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { idSchema, optionalText, parse, strictObject } from '../lib/http';
import { isDateString, isTimeString } from '../lib/time';
import * as onlineBooking from '../services/onlineBooking.service';

const time = z.string().refine((v) => isTimeString(v) || v === '24:00', 'Time must be HH:mm');
const date = z.string().refine(isDateString, 'Date must be YYYY-MM-DD');

const branchSchema = strictObject({
  onlineBooking: z.boolean().optional(),
  slotMinutes: z
    .number()
    .int()
    .refine((v) => (onlineBooking.SLOT_CHOICES as readonly number[]).includes(v), 'Choose a listed slot length')
    .optional(),
  capacity: z.number().int().min(1).max(onlineBooking.MAX_SLOT_CAPACITY).optional(),
  hours: z
    .array(strictObject({ dayOfWeek: z.number().int().min(0).max(6), start: time, end: time }))
    .max(70)
    .optional(),
});

const closureSchema = strictObject({ startDate: date, endDate: date, reason: optionalText(200) });
const dayQuery = strictObject({ date });

const routes: RouteDef[] = [
  {
    // Public link, branch visibility, hours and closed days of every branch the user can see.
    method: 'get',
    path: '/',
    access: { permission: 'facility:read' },
    handler: async (req, res) => {
      res.json(await onlineBooking.getSettings(getCtx(req)));
    },
  },
  {
    method: 'put',
    path: '/branches/:facilityId',
    access: { permission: 'facility:manage' },
    handler: async (req, res) => {
      const facilityId = parse(idSchema, req.params.facilityId);
      res.json(await onlineBooking.updateBranch(getCtx(req), facilityId, parse(branchSchema, req.body)));
    },
  },
  {
    // One day slot by slot: free, held by an online request, or taken by an appointment (counts only, no patient details).
    method: 'get',
    path: '/branches/:facilityId/day',
    access: { permission: 'facility:read' },
    handler: async (req, res) => {
      const facilityId = parse(idSchema, req.params.facilityId);
      const { date: day } = parse(dayQuery, req.query);
      res.json(await onlineBooking.getDayBoard(getCtx(req), facilityId, day));
    },
  },
  {
    method: 'post',
    path: '/branches/:facilityId/closures',
    access: { permission: 'facility:manage' },
    handler: async (req, res) => {
      const facilityId = parse(idSchema, req.params.facilityId);
      res.status(201).json(await onlineBooking.addClosure(getCtx(req), facilityId, parse(closureSchema, req.body)));
    },
  },
  {
    method: 'delete',
    path: '/closures/:closureId',
    access: { permission: 'facility:manage' },
    handler: async (req, res) => {
      res.json(await onlineBooking.deleteClosure(getCtx(req), parse(idSchema, req.params.closureId)));
    },
  },
];

export const onlineBookingRoutes = buildRouter('/api/online-booking', routes);
