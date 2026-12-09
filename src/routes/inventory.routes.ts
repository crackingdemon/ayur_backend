import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { idSchema, paginationSchema, parse, requiredText, strictObject } from '../lib/http';
import { rupeesSchema } from '../lib/money';
import * as inventoryService from '../services/inventory.service';

const createSchema = strictObject({
  name: requiredText(200),
  type: requiredText(60),
  stockCount: z.number().int().min(0, 'Stock cannot be negative').max(10_000_000).optional(),
  unit: z.string().trim().max(30).optional(),
  price: rupeesSchema.optional(),
  facilityId: z.union([idSchema, z.null()]).optional(),
});

const updateSchema = strictObject({
  name: requiredText(200).optional(),
  type: requiredText(60).optional(),
  unit: z.string().trim().min(1).max(30).optional(),
  price: rupeesSchema.optional(),
});

const adjustSchema = strictObject({
  change: z
    .number()
    .int()
    .min(-10_000_000)
    .max(10_000_000)
    .refine((n) => n !== 0, 'Change cannot be zero'),
  type: z.enum(inventoryService.ADJUSTMENT_TYPES),
  reason: z.string().trim().min(3, 'Give a reason').max(500),
});

const listQuery = paginationSchema.extend({
  search: z.string().trim().max(100).optional(),
  status: z.enum(['low_stock', '']).optional(),
});

const routes: RouteDef[] = [
  {
    method: 'get',
    path: '/search',
    access: { anyOf: ['inventory:read', 'prescription:write'] },
    handler: async (req, res) => {
      const q = parse(z.string().trim().max(100).optional(), req.query.q) ?? '';
      res.json(await inventoryService.searchInventory(getCtx(req), q));
    },
  },
  {
    method: 'get',
    path: '/',
    access: { permission: 'inventory:read' },
    handler: async (req, res) => {
      const q = parse(listQuery, req.query);
      res.json(await inventoryService.listInventory(getCtx(req), q, q.search || undefined, q.status || undefined));
    },
  },
  {
    method: 'post',
    path: '/',
    access: { permission: 'inventory:write' },
    idempotent: true,
    handler: async (req, res) => {
      res.status(201).json(await inventoryService.createInventory(getCtx(req), parse(createSchema, req.body)));
    },
  },
  {
    method: 'patch',
    path: '/:id',
    access: { permission: 'inventory:write' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      res.json(await inventoryService.updateInventory(getCtx(req), id, parse(updateSchema, req.body)));
    },
  },
  {
    method: 'post',
    path: '/:id/adjust',
    access: { permission: 'inventory:write' },
    idempotent: true,
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      res.json(await inventoryService.adjustStock(getCtx(req), id, parse(adjustSchema, req.body)));
    },
  },
  {
    method: 'get',
    path: '/:id/ledger',
    access: { permission: 'inventory:read' },
    handler: async (req, res) => {
      const id = parse(idSchema, req.params.id);
      res.json(await inventoryService.getLedger(getCtx(req), id, parse(paginationSchema, req.query)));
    },
  },
];

export const inventoryRoutes = buildRouter('/api/inventory', routes);
