import { z } from 'zod';
import { UserRole } from '@prisma/client';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { idSchema, meetingLinkSchema, optionalText, parse, requiredText, strictObject } from '../lib/http';
import { rupeesSchema } from '../lib/money';
import { isDateString, isTimeString } from '../lib/time';
import * as staffService from '../services/staff.service';

const roleSchema = z.enum([UserRole.ADMIN, UserRole.DOCTOR, UserRole.RECEPTIONIST, UserRole.PHARMACIST]);

const createStaffSchema = strictObject({
  name: requiredText(120),
  email: z.string().trim().toLowerCase().pipe(z.email('Enter a valid email address').max(254)),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  role: roleSchema,
  facilityIds: z.array(idSchema).max(100).optional(),
  isClinician: z.boolean().optional(),
  registrationNumber: optionalText(60),
  specialization: optionalText(120),
  consultationFee: rupeesSchema.optional(),
});

const updateStaffSchema = strictObject({
  role: roleSchema.optional(),
  status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
  isClinician: z.boolean().optional(),
  registrationNumber: z.string().trim().max(60).nullable().optional(),
  specialization: z.string().trim().max(120).nullable().optional(),
  consultationFee: rupeesSchema.nullable().optional(),
  /** This Vaidya's own video room for online consultations; null = use the clinic's. */
  meetingLink: meetingLinkSchema().optional(),
});

const time = z.string().refine((v) => isTimeString(v) || v === '24:00', 'Time must be HH:mm');
const scheduleSchema = strictObject({
  facilityId: idSchema,
  blocks: z
    .array(strictObject({ dayOfWeek: z.number().int().min(0).max(6), start: time, end: time }))
    .max(50),
});

const date = z.string().refine(isDateString, 'Date must be YYYY-MM-DD');
const leaveSchema = strictObject({ startDate: date, endDate: date, reason: optionalText(300) });

const routes: RouteDef[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'staff:read' },
    handler: async (req, res) => {
      res.json(await staffService.listStaff(getCtx(req)));
    },
  },
  {
    // Clinicians for the "assign doctor" dropdown.
    method: 'get',
    path: '/doctors',
    access: { anyOf: ['staff:read', 'appointment:read'] },
    handler: async (req, res) => {
      res.json(await staffService.listClinicians(getCtx(req)));
    },
  },
  {
    method: 'post',
    path: '/',
    access: { permission: 'staff:manage' },
    handler: async (req, res) => {
      const body = parse(createStaffSchema, req.body);
      res.status(201).json(await staffService.createStaff(getCtx(req), body));
    },
  },
  {
    method: 'patch',
    path: '/:userId',
    access: { permission: 'staff:manage' },
    handler: async (req, res) => {
      const userId = parse(idSchema, req.params.userId);
      const body = parse(updateStaffSchema, req.body);
      res.json(await staffService.updateStaff(getCtx(req), userId, body));
    },
  },
  {
    method: 'post',
    path: '/:userId/facilities/:facilityId',
    access: { permission: 'staff:manage' },
    handler: async (req, res) => {
      const userId = parse(idSchema, req.params.userId);
      const facilityId = parse(idSchema, req.params.facilityId);
      await staffService.setFacilityAccess(getCtx(req), userId, facilityId, true);
      res.json({ success: true });
    },
  },
  {
    method: 'delete',
    path: '/:userId/facilities/:facilityId',
    access: { permission: 'staff:manage' },
    handler: async (req, res) => {
      const userId = parse(idSchema, req.params.userId);
      const facilityId = parse(idSchema, req.params.facilityId);
      await staffService.setFacilityAccess(getCtx(req), userId, facilityId, false);
      res.json({ success: true });
    },
  },
  {
    method: 'get',
    path: '/:userId/schedule',
    access: { anyOf: ['staff:read', 'appointment:read'] },
    handler: async (req, res) => {
      const userId = parse(idSchema, req.params.userId);
      res.json(await staffService.getSchedule(getCtx(req), userId));
    },
  },
  {
    // Self-service for clinicians, or anyone with schedule:manage (checked in the service).
    method: 'put',
    path: '/:userId/schedule',
    access: 'authenticated',
    handler: async (req, res) => {
      const userId = parse(idSchema, req.params.userId);
      const body = parse(scheduleSchema, req.body);
      res.json(await staffService.setSchedule(getCtx(req), userId, body.facilityId, body.blocks));
    },
  },
  {
    method: 'post',
    path: '/:userId/leaves',
    access: 'authenticated',
    handler: async (req, res) => {
      const userId = parse(idSchema, req.params.userId);
      const body = parse(leaveSchema, req.body);
      res.status(201).json(await staffService.addLeave(getCtx(req), userId, body));
    },
  },
  {
    method: 'delete',
    path: '/:userId/leaves/:leaveId',
    access: 'authenticated',
    handler: async (req, res) => {
      const userId = parse(idSchema, req.params.userId);
      const leaveId = parse(idSchema, req.params.leaveId);
      await staffService.deleteLeave(getCtx(req), userId, leaveId);
      res.json({ success: true });
    },
  },
];

export const userRoutes = buildRouter('/api/users', routes);
