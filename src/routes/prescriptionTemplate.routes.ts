import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { clearableText, idSchema, parse, requiredText, strictObject } from '../lib/http';
import * as templateService from '../services/prescriptionTemplate.service';

const itemSchema = strictObject({
  inventoryId: z.union([idSchema, z.null()]).optional(),
  name: requiredText(200),
  dosage: requiredText(200),
  frequency: clearableText(200),
  kala: clearableText(200),
  anupana: clearableText(200),
  duration: requiredText(100),
  quantity: z.number().int().min(1).max(100_000).nullable().optional(),
  instructions: clearableText(1000),
});

const templateSchema = strictObject({
  name: requiredText(120),
  items: z.array(itemSchema).max(100, 'Too many medicines in one template'),
  pathya: clearableText(5000),
  apathya: clearableText(5000),
  vihara: clearableText(5000),
  notes: clearableText(5000),
}).refine((t) => t.items.length > 0 || t.pathya || t.apathya || t.vihara || t.notes, {
  message: 'A template needs at least one medicine or some advice',
  path: ['items'],
});

const routes: RouteDef[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'prescription:read' },
    handler: async (req, res) => {
      res.json(await templateService.listTemplates(getCtx(req)));
    },
  },
  {
    method: 'post',
    path: '/',
    access: { permission: 'prescription:write' },
    idempotent: true,
    handler: async (req, res) => {
      res.status(201).json(await templateService.createTemplate(getCtx(req), parse(templateSchema, req.body)));
    },
  },
  {
    method: 'put',
    path: '/:id',
    access: { permission: 'prescription:write' },
    handler: async (req, res) => {
      res.json(await templateService.updateTemplate(getCtx(req), parse(idSchema, req.params.id), parse(templateSchema, req.body)));
    },
  },
  {
    method: 'delete',
    path: '/:id',
    access: { permission: 'prescription:write' },
    handler: async (req, res) => {
      res.json(await templateService.deleteTemplate(getCtx(req), parse(idSchema, req.params.id)));
    },
  },
];

export const prescriptionTemplateRoutes = buildRouter('/api/prescription-templates', routes);
