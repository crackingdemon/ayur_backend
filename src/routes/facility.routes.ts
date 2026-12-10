import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { idSchema, optionalText, parse, requiredText, strictObject } from '../lib/http';
import * as facilityService from '../services/facility.service';

const facilitySchema = strictObject({
  name: requiredText(120),
  type: optionalText(40),
  address: optionalText(300),
  phone: optionalText(30),
  onlineBooking: z.boolean().optional(),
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
];

export const organizationRoutes = buildRouter('/api/organization', orgRoutes);
