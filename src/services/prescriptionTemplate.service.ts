import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/context';
import type { TenantTx } from '../lib/tenantDb';
import { audit } from '../lib/audit';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../lib/errors';

/**
 * Prescription templates: a named set of medicines + diet/lifestyle advice
 * (e.g. "Amavata – standard") that any doctor of the clinic can apply in one
 * click. Only the doctor who made a template, or an admin, may change or delete
 * it. Names are unique per clinic (case-insensitive), checked under a lock.
 *
 * Medicines from stock are stored by inventory id; when listed, each item is
 * returned with the CURRENT stock item (name, unit, stock, branch), or flagged
 * `missing` if that stock item no longer exists, so a template never silently
 * prescribes something the clinic no longer has.
 */

export interface TemplateItem {
  inventoryId?: string | null;
  name: string;
  dosage: string;
  frequency?: string | null;
  kala?: string | null;
  anupana?: string | null;
  duration: string;
  quantity?: number | null;
  instructions?: string | null;
}

export interface TemplateInput {
  name: string;
  items: TemplateItem[];
  pathya?: string | null;
  apathya?: string | null;
  vihara?: string | null;
  notes?: string | null;
}

const lock = (tx: TenantTx, key: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
const nameLock = (ctx: RequestContext, tx: TenantTx) => lock(tx, `prescription-template-name:${ctx.organizationId}`);

function cleanItems(items: TemplateItem[]): TemplateItem[] {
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

async function assertInventoryExists(tx: TenantTx, items: TemplateItem[]) {
  const ids = [...new Set(items.map((i) => i.inventoryId).filter((x): x is string => Boolean(x)))];
  if (!ids.length) return;
  const found = await tx.inventory.count({ where: { id: { in: ids } } });
  if (found !== ids.length) throw new BadRequestError('A medicine in this template does not exist in this clinic.', 'INVALID_INVENTORY');
}

async function assertNameFree(tx: TenantTx, name: string, exceptId?: string) {
  const clash = await tx.prescriptionTemplate.findFirst({
    where: { name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  if (clash) throw new ConflictError(`There is already a template called "${name}".`, 'TEMPLATE_NAME_TAKEN');
}

async function loadOwned(ctx: RequestContext, tx: TenantTx, id: string) {
  const t = await tx.prescriptionTemplate.findUnique({ where: { id } });
  if (!t) throw new NotFoundError('Template');
  if (ctx.role !== 'ADMIN' && t.createdById !== ctx.userId) {
    throw new ForbiddenError(`Only ${t.createdBy ?? 'the Vaidya who made it'} or an admin can change this template.`, 'TEMPLATE_NOT_YOURS');
  }
  return t;
}

const summary = (t: { name: string; items: unknown }) => ({ name: t.name, medicines: Array.isArray(t.items) ? t.items.length : 0 });

export async function listTemplates(ctx: RequestContext) {
  const templates = await ctx.db.prescriptionTemplate.findMany({ orderBy: { name: 'asc' } });
  const ids = [
    ...new Set(
      templates.flatMap((t) => (t.items as unknown as TemplateItem[]).map((i) => i.inventoryId).filter((x): x is string => Boolean(x))),
    ),
  ];
  const stock = ids.length
    ? await ctx.db.inventory.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, unit: true, type: true, stockCount: true, facilityId: true } })
    : [];
  const byId = new Map(stock.map((s) => [s.id, s]));
  return templates.map((t) => ({
    ...t,
    canEdit: ctx.role === 'ADMIN' || t.createdById === ctx.userId,
    items: (t.items as unknown as TemplateItem[]).map((i) => {
      if (!i.inventoryId) return { ...i, inventory: null, missing: false };
      const inv = byId.get(i.inventoryId);
      return inv ? { ...i, name: inv.name, inventory: inv, missing: false } : { ...i, inventoryId: null, inventory: null, missing: true };
    }),
  }));
}

export async function createTemplate(ctx: RequestContext, input: TemplateInput) {
  const items = cleanItems(input.items);
  return ctx.db.$transaction(async (tx) => {
    await nameLock(ctx, tx);
    await assertNameFree(tx, input.name);
    await assertInventoryExists(tx, items);
    const t = await tx.prescriptionTemplate.create({
      data: {
        organizationId: ctx.organizationId,
        name: input.name,
        items: items as unknown as Prisma.InputJsonValue,
        pathya: input.pathya ?? null,
        apathya: input.apathya ?? null,
        vihara: input.vihara ?? null,
        notes: input.notes ?? null,
        createdById: ctx.userId,
        createdBy: ctx.userName,
      },
    });
    await audit(ctx, { action: 'prescription-template.create', entityType: 'PrescriptionTemplate', entityId: t.id, changes: { after: summary(t) } }, tx);
    return t;
  });
}

export async function updateTemplate(ctx: RequestContext, id: string, input: TemplateInput) {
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
        items: items as unknown as Prisma.InputJsonValue,
        pathya: input.pathya ?? null,
        apathya: input.apathya ?? null,
        vihara: input.vihara ?? null,
        notes: input.notes ?? null,
      },
    });
    await audit(
      ctx,
      { action: 'prescription-template.update', entityType: 'PrescriptionTemplate', entityId: id, changes: { before: summary(before), after: summary(t) } },
      tx,
    );
    return t;
  });
}

export async function deleteTemplate(ctx: RequestContext, id: string) {
  return ctx.db.$transaction(async (tx) => {
    const before = await loadOwned(ctx, tx, id);
    await tx.prescriptionTemplate.deleteMany({ where: { id } });
    // The audit row keeps the full content, so a deleted template can be recreated.
    await audit(
      ctx,
      {
        action: 'prescription-template.delete',
        entityType: 'PrescriptionTemplate',
        entityId: id,
        changes: { before: { ...summary(before), items: before.items, pathya: before.pathya, apathya: before.apathya, vihara: before.vihara, notes: before.notes } },
      },
      tx,
    );
    return { success: true };
  });
}
