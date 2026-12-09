import { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/context';
import type { TenantTx } from './tenantDb';
import { prisma } from './prisma';

/**
 * Append-only audit trail (the DB trigger blocks UPDATE/DELETE).
 * Writes happen inside the same transaction as the change they describe when a
 * transaction client is passed, so a change can never exist without its log.
 */
export interface AuditEntry {
  action: string;
  entityType?: string;
  entityId?: string;
  facilityId?: string | null;
  changes?: unknown;
  metadata?: unknown;
}

function toJson(value: unknown): Prisma.InputJsonValue | undefined {
  if (value === undefined || value === null) return undefined;
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

export async function audit(ctx: RequestContext, entry: AuditEntry, client?: TenantTx): Promise<void> {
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
export async function auditSystem(
  entry: AuditEntry & {
    organizationId?: string | null;
    userId?: string | null;
    ip?: string;
    userAgent?: string;
    requestId?: string;
  },
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<void> {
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
export function diffFields<T extends Record<string, unknown>>(
  before: Partial<T> | null | undefined,
  after: Partial<T>,
  fields: readonly (keyof T)[],
): { before: Partial<T>; after: Partial<T> } | null {
  const b: Partial<T> = {};
  const a: Partial<T> = {};
  let changed = false;
  for (const f of fields) {
    const prev = before ? before[f] : undefined;
    const next = after[f];
    if (next === undefined) continue;
    if (JSON.stringify(prev ?? null) !== JSON.stringify(next ?? null)) {
      b[f] = (prev ?? null) as T[keyof T];
      a[f] = next as T[keyof T];
      changed = true;
    }
  }
  return changed ? { before: b, after: a } : null;
}
