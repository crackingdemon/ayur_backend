"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.listTemplates = listTemplates;
exports.createTemplate = createTemplate;
exports.updateTemplate = updateTemplate;
exports.deleteTemplate = deleteTemplate;
const audit_1 = require("../lib/audit");
const errors_1 = require("../lib/errors");
const lock = (tx, key) => tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtext(${key}))`;
const nameLock = (ctx, tx) => lock(tx, `prescription-template-name:${ctx.organizationId}`);
function cleanItems(items) {
    return items.map((i) => ({
        inventoryId: i.inventoryId || null,
        name: i.name.trim(),
        dosage: i.dosage.trim(),
        frequency: i.frequency?.trim() || null,
        kala: i.kala?.trim() || null,
        anupana: i.anupana?.trim() || null,
        duration: i.duration.trim(),
        quantity: i.quantity ?? null,
        instructions: i.instructions?.trim() || null,
    }));
}
async function assertInventoryExists(tx, items) {
    const ids = [...new Set(items.map((i) => i.inventoryId).filter((x) => Boolean(x)))];
    if (!ids.length)
        return;
    const found = await tx.inventory.count({ where: { id: { in: ids } } });
    if (found !== ids.length)
        throw new errors_1.BadRequestError('A medicine in this template does not exist in this clinic.', 'INVALID_INVENTORY');
}
async function assertNameFree(tx, name, exceptId) {
    const clash = await tx.prescriptionTemplate.findFirst({
        where: { name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
        select: { id: true },
    });
    if (clash)
        throw new errors_1.ConflictError(`There is already a template called "${name}".`, 'TEMPLATE_NAME_TAKEN');
}
async function loadOwned(ctx, tx, id) {
    const t = await tx.prescriptionTemplate.findUnique({ where: { id } });
    if (!t)
        throw new errors_1.NotFoundError('Template');
    if (ctx.role !== 'ADMIN' && t.createdById !== ctx.userId) {
        throw new errors_1.ForbiddenError(`Only ${t.createdBy ?? 'the Vaidya who made it'} or an admin can change this template.`, 'TEMPLATE_NOT_YOURS');
    }
    return t;
}
const summary = (t) => ({ name: t.name, medicines: Array.isArray(t.items) ? t.items.length : 0 });
async function listTemplates(ctx) {
    const templates = await ctx.db.prescriptionTemplate.findMany({ orderBy: { name: 'asc' } });
    const ids = [
        ...new Set(templates.flatMap((t) => t.items.map((i) => i.inventoryId).filter((x) => Boolean(x)))),
    ];
    const stock = ids.length
        ? await ctx.db.inventory.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, unit: true, type: true, stockCount: true, facilityId: true } })
        : [];
    const byId = new Map(stock.map((s) => [s.id, s]));
    return templates.map((t) => ({
        ...t,
        canEdit: ctx.role === 'ADMIN' || t.createdById === ctx.userId,
        items: t.items.map((i) => {
            if (!i.inventoryId)
                return { ...i, inventory: null, missing: false };
            const inv = byId.get(i.inventoryId);
            return inv ? { ...i, name: inv.name, inventory: inv, missing: false } : { ...i, inventoryId: null, inventory: null, missing: true };
        }),
    }));
}
async function createTemplate(ctx, input) {
    const items = cleanItems(input.items);
    return ctx.db.$transaction(async (tx) => {
        await nameLock(ctx, tx);
        await assertNameFree(tx, input.name);
        await assertInventoryExists(tx, items);
        const t = await tx.prescriptionTemplate.create({
            data: {
                organizationId: ctx.organizationId,
                name: input.name,
                items: items,
                pathya: input.pathya ?? null,
                apathya: input.apathya ?? null,
                vihara: input.vihara ?? null,
                notes: input.notes ?? null,
                createdById: ctx.userId,
                createdBy: ctx.userName,
            },
        });
        await (0, audit_1.audit)(ctx, { action: 'prescription-template.create', entityType: 'PrescriptionTemplate', entityId: t.id, changes: { after: summary(t) } }, tx);
        return t;
    });
}
async function updateTemplate(ctx, id, input) {
    const items = cleanItems(input.items);
    return ctx.db.$transaction(async (tx) => {
        await nameLock(ctx, tx);
        const before = await loadOwned(ctx, tx, id);
        await assertNameFree(tx, input.name, id);
        await assertInventoryExists(tx, items);
        const t = await tx.prescriptionTemplate.update({
            where: { id },
            data: {
                name: input.name,
                items: items,
                pathya: input.pathya ?? null,
                apathya: input.apathya ?? null,
                vihara: input.vihara ?? null,
                notes: input.notes ?? null,
            },
        });
        await (0, audit_1.audit)(ctx, { action: 'prescription-template.update', entityType: 'PrescriptionTemplate', entityId: id, changes: { before: summary(before), after: summary(t) } }, tx);
        return t;
    });
}
async function deleteTemplate(ctx, id) {
    return ctx.db.$transaction(async (tx) => {
        const before = await loadOwned(ctx, tx, id);
        await tx.prescriptionTemplate.deleteMany({ where: { id } });
        // The audit row keeps the full content, so a deleted template can be recreated.
        await (0, audit_1.audit)(ctx, {
            action: 'prescription-template.delete',
            entityType: 'PrescriptionTemplate',
            entityId: id,
            changes: { before: { ...summary(before), items: before.items, pathya: before.pathya, apathya: before.apathya, vihara: before.vihara, notes: before.notes } },
        }, tx);
        return { success: true };
    });
}
