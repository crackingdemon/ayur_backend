"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ADJUSTMENT_TYPES = exports.LOW_STOCK_THRESHOLD = void 0;
exports.searchInventory = searchInventory;
exports.listInventory = listInventory;
exports.createInventory = createInventory;
exports.updateInventory = updateInventory;
exports.adjustStock = adjustStock;
exports.getLedger = getLedger;
const context_1 = require("../auth/context");
const audit_1 = require("../lib/audit");
const errors_1 = require("../lib/errors");
const http_1 = require("../lib/http");
const money_1 = require("../lib/money");
exports.LOW_STOCK_THRESHOLD = 20;
exports.ADJUSTMENT_TYPES = ['RESTOCK', 'ADJUSTMENT', 'EXPIRED'];
const ITEM_FIELDS = ['name', 'type', 'unit', 'price'];
function scoped(ctx, extra = {}) {
    return { AND: [(0, context_1.facilityScope)(ctx), extra] };
}
async function searchInventory(ctx, q) {
    if (!q)
        return [];
    return ctx.db.inventory.findMany({
        where: scoped(ctx, { name: { contains: q, mode: 'insensitive' } }),
        take: 10,
        orderBy: { name: 'asc' },
    });
}
async function listInventory(ctx, p, search, status) {
    const extra = {};
    if (search)
        extra.name = { contains: search, mode: 'insensitive' };
    if (status === 'low_stock')
        extra.stockCount = { lt: exports.LOW_STOCK_THRESHOLD };
    const where = scoped(ctx, extra);
    const [data, total] = await Promise.all([
        ctx.db.inventory.findMany({ where, ...(0, http_1.paginate)(p), orderBy: { name: 'asc' }, include: { facility: { select: { id: true, name: true } } } }),
        ctx.db.inventory.count({ where }),
    ]);
    return { data, meta: (0, http_1.pageMeta)(p, total) };
}
async function loadItem(ctx, id) {
    const item = await ctx.db.inventory.findUnique({ where: { id } });
    if (!item || !(0, context_1.canAccessFacility)(ctx, item.facilityId))
        throw new errors_1.NotFoundError('Inventory item');
    return item;
}
async function createInventory(ctx, input) {
    const facilityId = input.facilityId === undefined ? ctx.facilityId : input.facilityId;
    // Clinic-wide stock is visible to every branch, so only someone who sees every branch may create it.
    if (facilityId === null && !ctx.allFacilities) {
        throw new errors_1.ForbiddenError('Pick one of your branches for this stock item.', 'FACILITY_REQUIRED');
    }
    if (facilityId) {
        if (!(0, context_1.canAccessFacility)(ctx, facilityId))
            throw new errors_1.ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
        const facility = await ctx.db.facility.findUnique({ where: { id: facilityId }, select: { id: true } });
        if (!facility)
            throw new errors_1.NotFoundError('Branch');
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
                price: (0, money_1.paiseToDecimalString)((0, money_1.toPaise)(input.price ?? 0)),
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
        await (0, audit_1.audit)(ctx, { action: 'inventory.create', entityType: 'Inventory', entityId: item.id, facilityId, changes: { after: input } }, tx);
        return item;
    });
}
async function updateInventory(ctx, id, input) {
    const before = await loadItem(ctx, id);
    const data = {
        name: input.name,
        type: input.type,
        unit: input.unit,
        price: input.price === undefined ? undefined : (0, money_1.paiseToDecimalString)((0, money_1.toPaise)(input.price)),
    };
    return ctx.db.$transaction(async (tx) => {
        const updated = await tx.inventory.update({ where: { id }, data });
        const changes = (0, audit_1.diffFields)({ ...before, price: Number(before.price) }, input, ITEM_FIELDS);
        if (changes) {
            await (0, audit_1.audit)(ctx, { action: 'inventory.update', entityType: 'Inventory', entityId: id, facilityId: before.facilityId, changes }, tx);
        }
        return updated;
    });
}
/**
 * Manual stock change with a reason. Every change writes a ledger row, and a
 * decrease can never take stock below zero (conditional update).
 */
async function adjustStock(ctx, id, input) {
    const item = await loadItem(ctx, id);
    if ((input.type === 'RESTOCK' && input.change < 0) || (input.type === 'EXPIRED' && input.change > 0)) {
        throw new errors_1.BadRequestError(input.type === 'RESTOCK' ? 'A restock must add stock.' : 'Expired stock must be a reduction.', 'BAD_ADJUSTMENT');
    }
    return ctx.db.$transaction(async (tx) => {
        const where = input.change < 0 ? { id, stockCount: { gte: -input.change } } : { id };
        const result = await tx.inventory.updateMany({ where, data: { stockCount: { increment: input.change } } });
        if (result.count === 0) {
            const current = await tx.inventory.findUnique({ where: { id }, select: { stockCount: true } });
            throw new errors_1.ConflictError(`Only ${current?.stockCount ?? 0} ${item.unit} of ${item.name} in stock; cannot remove ${-input.change}.`, 'INSUFFICIENT_STOCK', { available: current?.stockCount ?? 0 });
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
        await (0, audit_1.audit)(ctx, {
            action: 'inventory.adjust',
            entityType: 'Inventory',
            entityId: id,
            facilityId: item.facilityId,
            changes: { before: { stockCount: item.stockCount }, after: { stockCount: updated?.stockCount } },
            metadata: { type: input.type, change: input.change, reason: input.reason },
        }, tx);
        return updated;
    });
}
async function getLedger(ctx, id, p) {
    await loadItem(ctx, id);
    const where = { inventoryId: id };
    const [data, total] = await Promise.all([
        ctx.db.inventoryTransaction.findMany({
            where,
            ...(0, http_1.paginate)(p),
            orderBy: { createdAt: 'desc' },
            include: { user: { select: { id: true, name: true } } },
        }),
        ctx.db.inventoryTransaction.count({ where }),
    ]);
    return { data, meta: (0, http_1.pageMeta)(p, total) };
}
