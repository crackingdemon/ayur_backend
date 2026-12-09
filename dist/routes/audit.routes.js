"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.auditRoutes = void 0;
const zod_1 = require("zod");
const registry_1 = require("./registry");
const context_1 = require("../auth/context");
const http_1 = require("../lib/http");
const time_1 = require("../lib/time");
const dateString = zod_1.z.string().refine(time_1.isDateString, 'Use YYYY-MM-DD');
const listQuery = http_1.paginationSchema.extend({
    entityType: zod_1.z.string().trim().max(60).optional(),
    entityId: http_1.idSchema.optional(),
    userId: http_1.idSchema.optional(),
    action: zod_1.z.string().trim().max(80).optional(),
    from: dateString.optional(),
    to: dateString.optional(), // inclusive
});
const routes = [
    {
        method: 'get',
        path: '/',
        access: { permission: 'audit:read' },
        handler: async (req, res) => {
            const ctx = (0, context_1.getCtx)(req);
            const q = (0, http_1.parse)(listQuery, req.query);
            const where = {
                ...(q.entityType ? { entityType: q.entityType } : {}),
                ...(q.entityId ? { entityId: q.entityId } : {}),
                ...(q.userId ? { userId: q.userId } : {}),
                ...(q.action ? { action: { startsWith: q.action } } : {}),
                ...(q.from || q.to
                    ? {
                        createdAt: {
                            ...(q.from ? { gte: (0, time_1.zonedToUtc)(q.from, '00:00', ctx.timezone) } : {}),
                            ...(q.to ? { lt: (0, time_1.zonedToUtc)((0, time_1.addDays)(q.to, 1), '00:00', ctx.timezone) } : {}),
                        },
                    }
                    : {}),
            };
            // ctx.db scopes this to the caller's clinic automatically.
            const [data, total] = await Promise.all([
                ctx.db.auditLog.findMany({ where, ...(0, http_1.paginate)(q), orderBy: { createdAt: 'desc' } }),
                ctx.db.auditLog.count({ where }),
            ]);
            res.json({ data, meta: (0, http_1.pageMeta)(q, total) });
        },
    },
];
exports.auditRoutes = (0, registry_1.buildRouter)('/api/audit', routes);
