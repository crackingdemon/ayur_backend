import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { idSchema, pageMeta, paginate, paginationSchema, parse } from '../lib/http';
import { addDays, isDateString, zonedToUtc } from '../lib/time';

const dateString = z.string().refine(isDateString, 'Use YYYY-MM-DD');
const listQuery = paginationSchema.extend({
  entityType: z.string().trim().max(60).optional(),
  entityId: idSchema.optional(),
  userId: idSchema.optional(),
  action: z.string().trim().max(80).optional(),
  from: dateString.optional(),
  to: dateString.optional(), // inclusive
});

const routes: RouteDef[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'audit:read' },
    handler: async (req, res) => {
      const ctx = getCtx(req);
      const q = parse(listQuery, req.query);
      const where: Prisma.AuditLogWhereInput = {
        ...(q.entityType ? { entityType: q.entityType } : {}),
        ...(q.entityId ? { entityId: q.entityId } : {}),
        ...(q.userId ? { userId: q.userId } : {}),
        ...(q.action ? { action: { startsWith: q.action } } : {}),
        ...(q.from || q.to
          ? {
              createdAt: {
                ...(q.from ? { gte: zonedToUtc(q.from, '00:00', ctx.timezone) } : {}),
                ...(q.to ? { lt: zonedToUtc(addDays(q.to, 1), '00:00', ctx.timezone) } : {}),
              },
            }
          : {}),
      };
      // ctx.db scopes this to the caller's clinic automatically.
      const [data, total] = await Promise.all([
        ctx.db.auditLog.findMany({ where, ...paginate(q), orderBy: { createdAt: 'desc' } }),
        ctx.db.auditLog.count({ where }),
      ]);
      res.json({ data, meta: pageMeta(q, total) });
    },
  },
];

export const auditRoutes = buildRouter('/api/audit', routes);
