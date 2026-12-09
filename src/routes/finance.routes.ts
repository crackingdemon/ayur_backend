import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { idSchema, optionalText, paginationSchema, parse, requiredText, strictObject } from '../lib/http';
import { rupeesSchema } from '../lib/money';
import { isDateString, zonedToUtc, addDays } from '../lib/time';
import * as financeService from '../services/finance.service';

const dateString = z.string().refine(isDateString, 'Use YYYY-MM-DD');

const createSchema = strictObject({
  type: z.enum(financeService.TRANSACTION_TYPES),
  amount: rupeesSchema.refine((n) => n > 0, 'Amount must be more than zero'),
  category: requiredText(100),
  description: optionalText(1000),
  date: dateString.optional(),
  facilityId: z.union([idSchema, z.null()]).optional(),
});

const listQuery = paginationSchema.extend({
  type: z.enum(financeService.TRANSACTION_TYPES).optional(),
  from: dateString.optional(),
  to: dateString.optional(), // inclusive
});

const routes: RouteDef[] = [
  {
    method: 'get',
    path: '/transactions',
    access: { permission: 'finance:read' },
    handler: async (req, res) => {
      const ctx = getCtx(req);
      const q = parse(listQuery, req.query);
      res.json(
        await financeService.listTransactions(ctx, q, {
          type: q.type,
          from: q.from ? zonedToUtc(q.from, '00:00', ctx.timezone) : undefined,
          to: q.to ? zonedToUtc(addDays(q.to, 1), '00:00', ctx.timezone) : undefined,
        }),
      );
    },
  },
  {
    method: 'post',
    path: '/transactions',
    access: { permission: 'finance:write' },
    idempotent: true,
    handler: async (req, res) => {
      const ctx = getCtx(req);
      const body = parse(createSchema, req.body);
      // A dated entry is placed at noon clinic time so it never slips into the neighbouring day.
      const date = body.date ? zonedToUtc(body.date, '12:00', ctx.timezone) : undefined;
      res.status(201).json(await financeService.addTransaction(ctx, { ...body, date }));
    },
  },
];

export const financeRoutes = buildRouter('/api/finance', routes);
