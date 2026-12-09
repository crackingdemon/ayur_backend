import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/context';
import { canAccessFacility, facilityScope } from '../auth/context';
import type { TenantTx } from '../lib/tenantDb';
import { audit, diffFields } from '../lib/audit';
import { BadRequestError, ConflictError, NotFoundError } from '../lib/errors';
import { pageMeta, paginate, type Pagination } from '../lib/http';
import { paiseToDecimalString, toPaise } from '../lib/money';
import { assertAssignedOrAdmin, assertClinicallyWritable, loadVisit } from './visit.rules';
import { insertInvoice, priceLine, type PricedLine } from './billing.service';

export const PRESCRIPTION_FIELDS = ['pathya', 'apathya', 'vihara', 'notes', 'followUpDate'] as const;

export interface PrescriptionItemInput {
  inventoryId?: string;
  customMedicineName?: string;
  dosage: string;
  frequency?: string;
  kala?: string;
  anupana?: string;
  duration: string;
  quantity?: number;
  instructions?: string;
}

export interface SavePrescriptionInput {
  pathya?: string;
  apathya?: string;
  vihara?: string;
  notes?: string;
  followUpDate?: Date | null;
  items: PrescriptionItemInput[];
}

const fullInclude = {
  items: { include: { inventory: true } },
  invoice: { select: { id: true, invoiceNumber: true, status: true, totalAmount: true } },
} satisfies Prisma.PrescriptionInclude;

/**
 * Inventory used on a prescription must belong to the visit's branch, or be
 * clinic-wide stock (facilityId null). Medicines of another branch cannot be
 * prescribed/dispensed against this visit.
 */
function assertInventoryUsable(
  ctx: RequestContext,
  branchId: string | null,
  inv: { name: string; facilityId: string | null },
): void {
  const ok = branchId ? inv.facilityId === null || inv.facilityId === branchId : canAccessFacility(ctx, inv.facilityId);
  if (!ok) {
    throw new ConflictError(`"${inv.name}" is stocked at a different branch.`, 'INVENTORY_OTHER_BRANCH');
  }
}

function summarizeItems(items: { inventoryId: string | null; customMedicineName: string | null; quantity: number | null; dosage: string }[]) {
  return items.map((i) => ({ inventoryId: i.inventoryId, name: i.customMedicineName, quantity: i.quantity, dosage: i.dosage }));
}

export async function savePrescription(ctx: RequestContext, visitId: string, input: SavePrescriptionInput) {
  return ctx.db.$transaction(async (tx) => {
    const visit = await loadVisit(ctx, tx, visitId);
    assertClinicallyWritable(visit);
    assertAssignedOrAdmin(ctx, visit, 'write the prescription');

    const existing = await tx.prescription.findUnique({ where: { visitId }, include: { items: true } });
    if (existing?.status === 'Dispensed') {
      throw new ConflictError('This prescription has already been dispensed and can no longer be changed.', 'ALREADY_DISPENSED');
    }

    for (const item of input.items) {
      if (!item.inventoryId && !item.customMedicineName) {
        throw new BadRequestError('Each medicine needs an inventory item or a name.', 'MEDICINE_REQUIRED');
      }
    }
    const inventoryIds = [...new Set(input.items.map((i) => i.inventoryId).filter((x): x is string => Boolean(x)))];
    if (inventoryIds.length) {
      const inventory = await tx.inventory.findMany({ where: { id: { in: inventoryIds } }, select: { id: true, name: true, facilityId: true } });
      if (inventory.length !== inventoryIds.length) {
        throw new BadRequestError('A medicine on this prescription does not exist in this clinic.', 'INVALID_INVENTORY');
      }
      inventory.forEach((inv) => assertInventoryUsable(ctx, visit.facilityId, inv));
    }

    const fields = {
      pathya: input.pathya ?? null,
      apathya: input.apathya ?? null,
      vihara: input.vihara ?? null,
      notes: input.notes ?? null,
      followUpDate: input.followUpDate ?? null,
    };
    const prescription = existing
      ? await tx.prescription.update({ where: { id: existing.id }, data: fields })
      : await tx.prescription.create({
          data: {
            ...fields,
            organizationId: ctx.organizationId,
            patientId: visit.patientId,
            visitId,
            facilityId: visit.facilityId,
          },
        });

    await tx.prescriptionItem.deleteMany({ where: { prescriptionId: prescription.id } });
    if (input.items.length) {
      await tx.prescriptionItem.createMany({
        data: input.items.map((i) => ({
          organizationId: ctx.organizationId,
          prescriptionId: prescription.id,
          inventoryId: i.inventoryId ?? null,
          customMedicineName: i.inventoryId ? null : (i.customMedicineName ?? null),
          dosage: i.dosage,
          frequency: i.frequency ?? null,
          kala: i.kala ?? null,
          anupana: i.anupana ?? null,
          duration: i.duration,
          quantity: i.quantity ?? null,
          instructions: i.instructions ?? null,
        })),
      });
    }

    const beforeItems = existing ? summarizeItems(existing.items) : [];
    const afterItems = summarizeItems(
      input.items.map((i) => ({
        inventoryId: i.inventoryId ?? null,
        customMedicineName: i.inventoryId ? null : (i.customMedicineName ?? null),
        quantity: i.quantity ?? null,
        dosage: i.dosage,
      })),
    );
    const fieldDiff = diffFields(
      (existing ?? null) as Record<string, unknown> | null,
      fields as Record<string, unknown>,
      PRESCRIPTION_FIELDS,
    );
    const itemsChanged = JSON.stringify(beforeItems) !== JSON.stringify(afterItems);
    await audit(
      ctx,
      {
        action: existing ? 'prescription.update' : 'prescription.create',
        entityType: 'Prescription',
        entityId: prescription.id,
        facilityId: visit.facilityId,
        changes: {
          before: { ...(fieldDiff?.before ?? {}), ...(itemsChanged ? { items: beforeItems } : {}) },
          after: { ...(fieldDiff?.after ?? {}), ...(itemsChanged ? { items: afterItems } : {}) },
        },
        metadata: { visitId },
      },
      tx,
    );

    return tx.prescription.findUnique({ where: { id: prescription.id }, include: fullInclude });
  });
}

export async function getPrescriptionForVisit(ctx: RequestContext, visitId: string) {
  const visit = await loadVisit(ctx, ctx.db, visitId);
  const prescription = await ctx.db.prescription.findUnique({ where: { visitId: visit.id }, include: fullInclude });
  if (!prescription) throw new NotFoundError('Prescription');
  await audit(ctx, { action: 'prescription.view', entityType: 'Prescription', entityId: prescription.id, facilityId: visit.facilityId });
  return prescription;
}

export async function listPrescriptions(ctx: RequestContext, p: Pagination, search?: string, status?: string) {
  const and: Prisma.PrescriptionWhereInput[] = [facilityScope(ctx) as Prisma.PrescriptionWhereInput];
  if (search) and.push({ patient: { name: { contains: search, mode: 'insensitive' } } });
  if (status) and.push({ status });
  const where: Prisma.PrescriptionWhereInput = { AND: and };
  const [data, total] = await Promise.all([
    ctx.db.prescription.findMany({
      where,
      ...paginate(p),
      orderBy: { createdAt: 'desc' },
      include: {
        // Only what the pharmacy list needs — not the patient's medical history.
        visit: { select: { id: true, date: true, doctor: true, doctorId: true, status: true, patient: { select: { id: true, name: true, phone: true, age: true, gender: true } } } },
        ...fullInclude,
      },
    }),
    ctx.db.prescription.count({ where }),
  ]);
  return { data, meta: pageMeta(p, total) };
}

export interface DispenseLineInput {
  quantity: number;
  /** Only for custom (non-inventory) medicines; inventory items always use the stored price. */
  unitPrice?: number;
  discount?: number;
}

/**
 * Dispense = hand over medicines + deduct stock + record the sale + raise the bill,
 * all in ONE transaction:
 *  1. claim the prescription (Pending → Dispensed) with a conditional update, so
 *     two pharmacists clicking at once cannot dispense twice;
 *  2. for each inventory line, decrement stock only if enough is left (atomic
 *     `stockCount >= qty` check) and write a SALE ledger row;
 *  3. price every line on the server and create a numbered invoice.
 * Any failure (e.g. insufficient stock) rolls everything back.
 */
export async function dispensePrescription(ctx: RequestContext, prescriptionId: string, overrides: Record<string, DispenseLineInput> = {}) {
  return ctx.db.$transaction(async (tx) => {
    const rx = await tx.prescription.findUnique({
      where: { id: prescriptionId },
      include: { items: { include: { inventory: true } }, invoice: { select: { id: true } } },
    });
    if (!rx || !canAccessFacility(ctx, rx.facilityId)) throw new NotFoundError('Prescription');
    if (rx.status === 'Dispensed') throw new ConflictError('This prescription has already been dispensed.', 'ALREADY_DISPENSED');

    const known = new Set(rx.items.map((i) => i.id));
    const unknown = Object.keys(overrides).filter((id) => !known.has(id));
    if (unknown.length) throw new BadRequestError('Some items are not part of this prescription.', 'UNKNOWN_ITEM', { itemIds: unknown });

    const claimed = await tx.prescription.updateMany({
      where: { id: prescriptionId, status: 'Pending' },
      data: { status: 'Dispensed', dispensedAt: new Date(), dispensedById: ctx.userId },
    });
    if (claimed.count === 0) throw new ConflictError('This prescription has already been dispensed.', 'ALREADY_DISPENSED');

    // Consistent lock order across concurrent dispenses avoids deadlocks.
    const items = [...rx.items].sort((a, b) => (a.inventoryId ?? '').localeCompare(b.inventoryId ?? '') || a.id.localeCompare(b.id));
    const lines: PricedLine[] = [];

    for (const item of items) {
      const o = overrides[item.id];
      const quantity = o?.quantity ?? item.quantity ?? 0;
      let unitPaise: number;
      let description: string;

      if (item.inventoryId && item.inventory) {
        const inv = item.inventory;
        assertInventoryUsable(ctx, rx.facilityId, inv);
        unitPaise = toPaise(inv.price);
        description = inv.name;
        if (quantity > 0) {
          const updated = await tx.inventory.updateMany({
            where: { id: inv.id, stockCount: { gte: quantity } },
            data: { stockCount: { decrement: quantity } },
          });
          if (updated.count === 0) {
            const current = await tx.inventory.findUnique({ where: { id: inv.id }, select: { stockCount: true } });
            throw new ConflictError(
              `Not enough stock for ${inv.name}: ${current?.stockCount ?? 0} ${inv.unit} left, ${quantity} requested.`,
              'INSUFFICIENT_STOCK',
              { inventoryId: inv.id, available: current?.stockCount ?? 0, requested: quantity },
            );
          }
          await tx.inventoryTransaction.create({
            data: {
              organizationId: ctx.organizationId,
              facilityId: inv.facilityId ?? rx.facilityId,
              inventoryId: inv.id,
              userId: ctx.userId,
              type: 'SALE',
              quantityChange: -quantity,
              reason: `Dispensed for prescription ${rx.id}`,
            },
          });
        }
      } else {
        unitPaise = toPaise(o?.unitPrice ?? item.unitPrice ?? 0);
        description = item.customMedicineName || 'Medicine';
      }

      const discountPaise = toPaise(o?.discount ?? 0);
      const line = priceLine(description, quantity, unitPaise, quantity > 0 ? discountPaise : 0);
      await tx.prescriptionItem.update({
        where: { id: item.id },
        data: {
          quantity,
          unitPrice: paiseToDecimalString(line.unitPaise),
          discount: paiseToDecimalString(line.discountPaise),
          totalPrice: paiseToDecimalString(line.totalPaise),
        },
      });
      if (quantity > 0) lines.push(line);
    }

    let invoice = null;
    if (lines.length && !rx.invoice) {
      invoice = await insertInvoice(ctx, tx as TenantTx, {
        patientId: rx.patientId,
        facilityId: rx.facilityId,
        prescriptionId: rx.id,
        lines,
      });
    }

    await audit(
      ctx,
      {
        action: 'prescription.dispense',
        entityType: 'Prescription',
        entityId: rx.id,
        facilityId: rx.facilityId,
        changes: { before: { status: 'Pending' }, after: { status: 'Dispensed' } },
        metadata: {
          items: items.map((i) => ({ itemId: i.id, quantity: overrides[i.id]?.quantity ?? i.quantity ?? 0 })),
          invoiceId: invoice?.id ?? null,
        },
      },
      tx,
    );

    const prescription = await tx.prescription.findUnique({ where: { id: rx.id }, include: fullInclude });
    return { success: true, message: 'Prescription dispensed', prescription, invoice };
  });
}
