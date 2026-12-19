import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { idSchema, meetingLinkSchema, optionalEmail, optionalText, parse, requiredText, strictObject } from '../lib/http';
import * as facilityService from '../services/facility.service';
import * as patientEmail from '../services/patientEmail.service';

const facilitySchema = strictObject({
  name: requiredText(120),
  type: optionalText(40),
  address: optionalText(300),
  phone: optionalText(30),
  onlineBooking: z.boolean().optional(),
  /** Short code used in patient IDs (MAI → MAI-2026-0001). Made from the name when left out. */
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z][A-Z0-9]{1,4}$/, 'Use 2–5 letters or digits, starting with a letter (e.g. MAI)')
    .optional(),
});

const routes: RouteDef[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'facility:read' },
    handler: async (req, res) => {
      res.json(await facilityService.listAccessibleFacilities(getCtx(req)));
    },
  },
  {
    method: 'get',
    path: '/my-access',
    access: { permission: 'facility:read' },
    handler: async (req, res) => {
      res.json(await facilityService.listAccessibleFacilities(getCtx(req)));
    },
  },
  {
    method: 'post',
    path: '/',
    access: { permission: 'facility:manage' },
    handler: async (req, res) => {
      const body = parse(facilitySchema, req.body);
      res.status(201).json(await facilityService.createFacility(getCtx(req), body));
    },
  },
  {
    method: 'patch',
    path: '/:facilityId',
    access: { permission: 'facility:manage' },
    handler: async (req, res) => {
      const facilityId = parse(idSchema, req.params.facilityId);
      const body = parse(facilitySchema.partial(), req.body);
      res.json(await facilityService.updateFacility(getCtx(req), facilityId, body));
    },
  },
  {
    method: 'post',
    path: '/switch',
    access: { permission: 'facility:read' },
    handler: async (req, res) => {
      const { facilityId } = parse(strictObject({ facilityId: idSchema }), req.body);
      await facilityService.setPrimaryFacility(getCtx(req), facilityId);
      res.json({ success: true });
    },
  },
];

export const facilityRoutes = buildRouter('/api/facilities', routes);

const orgRoutes: RouteDef[] = [
  {
    method: 'get',
    path: '/',
    access: 'authenticated',
    handler: async (req, res) => {
      res.json(await facilityService.getOrganization(getCtx(req)));
    },
  },
  {
    method: 'patch',
    path: '/',
    access: { permission: 'org:manage' },
    handler: async (req, res) => {
      const body = parse(
        strictObject({
          name: requiredText(120).optional(),
          address: z.string().trim().max(300).nullable().optional(),
          timezone: z.string().trim().min(1).max(64).optional(),
        }),
        req.body,
      );
      res.json(await facilityService.updateOrganization(getCtx(req), body));
    },
  },
  {
    // Patient emails: on/off, meeting link, and the sender the server uses (no secrets).
    method: 'get',
    path: '/patient-emails',
    access: 'authenticated',
    handler: async (req, res) => {
      res.json(await patientEmail.getEmailSettings(getCtx(req)));
    },
  },
  {
    method: 'patch',
    path: '/patient-emails',
    access: { permission: 'org:manage' },
    handler: async (req, res) => {
      const body = parse(strictObject({ emailPatients: z.boolean().optional(), meetingLink: meetingLinkSchema().optional() }), req.body);
      res.json(await patientEmail.updateEmailSettings(getCtx(req), body));
    },
  },
  {
    method: 'post',
    path: '/patient-emails/test',
    access: { permission: 'org:manage' },
    handler: async (req, res) => {
      const body = parse(strictObject({ to: optionalEmail() }), req.body ?? {});
      res.json(await patientEmail.sendTestEmail(getCtx(req), body.to));
    },
  },
  {
    method: 'get',
    path: '/patient-emails/log',
    access: { permission: 'org:manage' },
    handler: async (req, res) => {
      const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }), req.query);
      res.json(await patientEmail.listRecentEmails(getCtx(req), q.limit));
    },
  },
];

export const organizationRoutes = buildRouter('/api/organization', orgRoutes);
