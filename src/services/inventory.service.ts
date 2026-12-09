import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/context';
import { canAccessFacility, facilityScope } from '../auth/context';
import { audit, diffFields } from '../lib/audit';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../lib/errors';
import { pageMeta, paginate, type Pagination } from '../lib/http';
import { paiseToDecimalString, toPaise } from '../lib/money';

export const LOW_STOCK_THRESHOLD = 20;
export const ADJUSTMENT_TYPES = ['RESTOCK', 'ADJUSTMENT', 'EXPIRED'] as const;
const ITEM_FIELDS = ['name', 'type', 'unit', 'price'] as const;

function scoped(ctx: RequestContext, extra: Prisma.InventoryWhereInput = {}): Prisma.InventoryWhereInput {
  return { AND: [facilityScope(ctx) as Prisma.InventoryWhereInput, extra] };
}

export async function searchInventory(ctx: RequestContext, q: string) {
  if (!q) return [];
  return ctx.db.inventory.findMany({
    where: scoped(ctx, { name: { contains: q, mode: 'insensitive' } }),
    take: 10,
    orderBy: { name: 'asc' },
  });
}

export async function listInventory(ctx: RequestContext, p: Pagination, search?: string, status?: string) {
  const extra: Prisma.InventoryWhereInput = {};
  if (search) extra.name = { contains: search, mode: 'insensitive' };
  if (status === 'low_stock') extra.stockCount = { lt: LOW_STOCK_THRESHOLD };
  const where = scoped(ctx, extra);
  const [data, total] = await Promise.all([
    ctx.db.inventory.findMany({ where, ...paginate(p), orderBy: { name: 'asc' }, include: { facility: { select: { id: true, name: true } } } }),
    ctx.db.inventory.count({ where }),
  ]);
  return { data, meta: pageMeta(p, total) };
}

async function loadItem(ctx: RequestContext, id: string) {
  const item = await ctx.db.inventory.findUnique({ where: { id } });
  if (!item || !canAccessFacility(ctx, item.facilityId)) throw new NotFoundError('Inventory item');
  return item;
}

export interface CreateInventoryInput {
  name: string;
  type: string;
  stockCount?: number;
  unit?: string;
  price?: number;
  /** undefined → active branch (or clinic-wide if none); null → clinic-wide stock. */
  facilityId?: string | null;
}

export async function createInventory(ctx: RequestContext, input: CreateInventoryInput) {
  const facilityId = input.facilityId === undefined ? ctx.facilityId : input.facilityId;
  // Clinic-wide stock is visible to every branch, so only someone who sees every branch may create it.
  if (facilityId === null && !ctx.allFacilities) {
    throw new ForbiddenError('Pick one of your branches for this stock item.', 'FACILITY_REQUIRED');
  }
  if (facilityId) {
    if (!canAccessFacility(ctx, facilityId)) throw new ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
    const facility = await ctx.db.facility.findUnique({ where: { id: facilityId }, select: { id: true } });
    if (!facility) throw new NotFoundError('Branch');
  }
  const stock = input.stockCount ?? 0;

  return ctx.db.$transaction(async (tx) => {
    const item = await tx.inventory.create({
      data: {
        organizationId: ctx.organizationId,
        facilityId,
        name: input.name,
        type: input.type,
        stockCount: stock,
        unit: input.unit || 'units',
        price: paiseToDecimalString(toPaise(input.price ?? 0)),
      },
    });
    if (stock > 0) {
      await tx.inventoryTransaction.create({
        data: {
          organizationId: ctx.organizationId,
          facilityId,
          inventoryId: item.id,
          userId: ctx.userId,
          type: 'RESTOCK',
          quantityChange: stock,
          reason: 'Opening stock',
        },
      });
    }
    await audit(ctx, { action: 'inventory.create', entityType: 'Inventory', entityId: item.id, facilityId, changes: { after: input } }, tx);
    return item;
  });
}

export async function updateInventory(
  ctx: RequestContext,
  id: string,
  input: { name?: string; type?: string; unit?: string; price?: number },
) {
  const before = await loadItem(ctx, id);
  const data: Prisma.InventoryUncheckedUpdateInput = {
    name: input.name,
    type: input.type,
    unit: input.unit,
    price: input.price === undefined ? undefined : paiseToDecimalString(toPaise(input.price)),
  };
  return ctx.db.$transaction(async (tx) => {
    const updated = await tx.inventory.update({ where: { id }, data });
    const changes = diffFields(
      { ...before, price: Number(before.price) } as Record<string, unknown>,
      input as Record<string, unknown>,
      ITEM_FIELDS,
    );
    if (changes) {
      await audit(ctx, { action: 'inventory.update', entityType: 'Inventory', entityId: id, facilityId: before.facilityId, changes }, tx);
    }
    return updated;
  });
}

/**
 * Manual stock change with a reason. Every change writes a ledger row, and a
 * decrease can never take stock below zero (conditional update).
 */
export async function adjustStock(
  ctx: RequestContext,
  id: string,
  input: { change: number; type: (typeof ADJUSTMENT_TYPES)[number]; reason: string },
) {
  const item = await loadItem(ctx, id);
  if ((input.type === 'RESTOCK' && input.change < 0) || (input.type === 'EXPIRED' && input.change > 0)) {
    throw new BadRequestError(
      input.type === 'RESTOCK' ? 'A restock must add stock.' : 'Expired stock must be a reduction.',
      'BAD_ADJUSTMENT',
    );
  }
  return ctx.db.$transaction(async (tx) => {
    const where: Prisma.InventoryWhereInput = input.change < 0 ? { id, stockCount: { gte: -input.change } } : { id };
    const result = await tx.inventory.updateMany({ where, data: { stockCount: { increment: input.change } } });
    if (result.count === 0) {
      const current = await tx.inventory.findUnique({ where: { id }, select: { stockCount: true } });
      throw new ConflictError(
        `Only ${current?.stockCount ?? 0} ${item.unit} of ${item.name} in stock; cannot remove ${-input.change}.`,
        'INSUFFICIENT_STOCK',
        { available: current?.stockCount ?? 0 },
      );
    }
    await tx.inventoryTransaction.create({
      data: {
        organizationId: ctx.organizationId,
        facilityId: item.facilityId,
        inventoryId: id,
        userId: ctx.userId,
        type: input.type,
        quantityChange: input.change,
        reason: input.reason,
      },
    });
    const updated = await tx.inventory.findUnique({ where: { id } });
    await audit(
      ctx,
      {
        action: 'inventory.adjust',
        entityType: 'Inventory',
        entityId: id,
        facilityId: item.facilityId,
        changes: { before: { stockCount: item.stockCount }, after: { stockCount: updated?.stockCount } },
        metadata: { type: input.type, change: input.change, reason: input.reason },
      },
      tx,
    );
    return updated;
  });
}

export async function getLedger(ctx: RequestContext, id: string, p: Pagination) {
  await loadItem(ctx, id);
  const where = { inventoryId: id };
  const [data, total] = await Promise.all([
    ctx.db.inventoryTransaction.findMany({
      where,
      ...paginate(p),
      orderBy: { createdAt: 'desc' },
      include: { user: { select: { id: true, name: true } } },
    }),
    ctx.db.inventoryTransaction.count({ where }),
  ]);
  return { data, meta: pageMeta(p, total) };
}
