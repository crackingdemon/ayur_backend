"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.audit = audit;
exports.auditSystem = auditSystem;
exports.diffFields = diffFields;
const prisma_1 = require("./prisma");
function toJson(value) {
    if (value === undefined || value === null)
        return undefined;
    return JSON.parse(JSON.stringify(value));
}
async function audit(ctx, entry, client) {
    const db = client ?? ctx.db;
    await db.auditLog.create({
        data: {
            organizationId: ctx.organizationId,
            userId: ctx.userId,
            facilityId: entry.facilityId === undefined ? ctx.facilityId : entry.facilityId,
            action: entry.action,
            entityType: entry.entityType,
            entityId: entry.entityId,
            changes: toJson(entry.changes),
            metadata: toJson(entry.metadata),
            ip: ctx.ip,
            userAgent: ctx.userAgent,
            requestId: ctx.requestId,
        },
    });
}
/** For events outside a clinic context (login attempts, signup). */
async function auditSystem(entry, client = prisma_1.prisma) {
    await client.auditLog.create({
        data: {
            organizationId: entry.organizationId ?? null,
            userId: entry.userId ?? null,
            facilityId: entry.facilityId ?? null,
            action: entry.action,
            entityType: entry.entityType,
            entityId: entry.entityId,
            changes: toJson(entry.changes),
            metadata: toJson(entry.metadata),
            ip: entry.ip,
            userAgent: entry.userAgent,
            requestId: entry.requestId,
        },
    });
}
/**
 * Before/after of only the fields that changed. Stored in AuditLog.changes, this
 * is the version history of clinical records (EMR, diagnosis, prescription).
 */
function diffFields(before, after, fields) {
    const b = {};
    const a = {};
    let changed = false;
    for (const f of fields) {
        const prev = before ? before[f] : undefined;
        const next = after[f];
        if (next === undefined)
            continue;
        if (JSON.stringify(prev ?? null) !== JSON.stringify(next ?? null)) {
            b[f] = (prev ?? null);
            a[f] = next;
            changed = true;
        }
    }
    return changed ? { before: b, after: a } : null;
}
