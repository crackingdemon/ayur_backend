import type { RequestContext } from '../auth/context';
import { canAccessFacility, facilityScope } from '../auth/context';
import type { TenantTx } from '../lib/tenantDb';
import { audit } from '../lib/audit';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../lib/errors';
import { paiseToDecimalString, paiseToRupees, toPaise } from '../lib/money';
import { fiscalYear } from '../lib/time';

export const INVOICE_STATUSES = ['Unpaid', 'Paid', 'Cancelled'] as const;
export const PAYMENT_METHODS = ['Cash', 'UPI', 'Card', 'Cash/Card', 'Bank Transfer', 'Other'] as const;

/**
 * Next invoice number for the clinic's current financial year, e.g.
 * INV/2026-27/00042. Atomic (INSERT … ON CONFLICT … RETURNING) and inside the
 * caller's transaction, so numbers are unique and gap-free even under load.
 */
export async function nextInvoiceNumber(ctx: RequestContext, tx: TenantTx): Promise<string> {
  const fy = fiscalYear(new Date(), ctx.timezone);
  const rows = await tx.$queryRaw<{ lastNumber: number }[]>`
    INSERT INTO "InvoiceSequence" ("organizationId", "fiscalYear", "lastNumber")
    VALUES (${ctx.organizationId}, ${fy}, 1)
    ON CONFLICT ("organizationId", "fiscalYear")
    DO UPDATE SET "lastNumber" = "InvoiceSequence"."lastNumber" + 1
    RETURNING "lastNumber"`;
  return `INV/${fy}/${String(rows[0].lastNumber).padStart(5, '0')}`;
}

export interface LineInput {
  description: string;
  quantity: number;
  unitPrice?: number; // rupees; ignored for inventory lines (server price is used)
  discount?: number; // rupees, for the whole line
  inventoryId?: string;
}

export interface PricedLine {
  description: string;
  quantity: number;
  unitPaise: number;
  discountPaise: number;
  totalPaise: number;
}

export function priceLine(description: string, quantity: number, unitPaise: number, discountPaise: number): PricedLine {
  const gross = unitPaise * quantity;
  if (discountPaise > gross) {
    throw new BadRequestError(`Discount on "${description}" is larger than its price.`, 'DISCOUNT_TOO_LARGE');
  }
  return { description, quantity, unitPaise, discountPaise, totalPaise: gross - discountPaise };
}

/** Creates an invoice + items from already-priced lines. */
export async function insertInvoice(
  ctx: RequestContext,
  tx: TenantTx,
  input: {
    patientId: string;
    facilityId: string | null;
    prescriptionId?: string | null;
    panchakarmaId?: string | null;
    lines: PricedLine[];
  },
) {
  const subTotal = input.lines.reduce((s, l) => s + l.unitPaise * l.quantity, 0);
  const discount = input.lines.reduce((s, l) => s + l.discountPaise, 0);
  const total = subTotal - discount;
  const invoiceNumber = await nextInvoiceNumber(ctx, tx);
  const zero = total === 0;

  const invoice = await tx.invoice.create({
    data: {
      organizationId: ctx.organizationId,
      patientId: input.patientId,
      facilityId: input.facilityId,
      prescriptionId: input.prescriptionId ?? null,
      panchakarmaId: input.panchakarmaId ?? null,
      invoiceNumber,
      subTotal: paiseToDecimalString(subTotal),
      discount: paiseToDecimalString(discount),
      totalAmount: paiseToDecimalString(total),
      // Nothing to collect on a ₹0 invoice.
      status: zero ? 'Paid' : 'Unpaid',
      paymentMethod: zero ? 'No charge' : null,
      paidAt: zero ? new Date() : null,
    },
  });
  await tx.invoiceItem.createMany({
    data: input.lines.map((l) => ({
      invoiceId: invoice.id,
      organizationId: ctx.organizationId,
      description: l.description,
      quantity: l.quantity,
      unitPrice: paiseToDecimalString(l.unitPaise),
      discount: paiseToDecimalString(l.discountPaise),
      totalPrice: paiseToDecimalString(l.totalPaise),
    })),
  });
  await audit(
    ctx,
    {
      action: 'invoice.create',
      entityType: 'Invoice',
      entityId: invoice.id,
      facilityId: input.facilityId,
      changes: {
        after: {
          invoiceNumber,
          patientId: input.patientId,
          prescriptionId: input.prescriptionId ?? null,
          panchakarmaId: input.panchakarmaId ?? null,
          subTotal: paiseToRupees(subTotal),
          discount: paiseToRupees(discount),
          total: paiseToRupees(total),
        },
      },
    },
    tx,
  );
  return tx.invoice.findUnique({ where: { id: invoice.id }, include: { items: true } });
}

export async function getPatientPendingBills(ctx: RequestContext, patientId: string) {
  const patient = await ctx.db.patient.findFirst({ where: { id: patientId, deletedAt: null }, select: { id: true } });
  if (!patient) throw new NotFoundError('Patient');

  const [unbilledPrescriptions, unpaidInvoices] = await Promise.all([
    // Dispensed before this release (no automatic invoice) and never billed.
    ctx.db.prescription.findMany({
      where: { AND: [{ patientId, status: 'Dispensed', invoice: null }, facilityScope(ctx)] },
      include: { items: { include: { inventory: true } }, visit: { include: { diagnosis: true } } },
      orderBy: { createdAt: 'desc' },
    }),
    ctx.db.invoice.findMany({
      where: { AND: [{ patientId, status: 'Unpaid' }, facilityScope(ctx)] },
      include: { items: true, prescription: { select: { id: true, visitId: true } } },
      orderBy: { createdAt: 'desc' },
    }),
  ]);
  return { unbilledPrescriptions, unpaidInvoices };
}

export async function createInvoice(
  ctx: RequestContext,
  patientId: string,
  input: {
    prescriptionId?: string;
    items: LineInput[];
    subTotal?: number;
    discount?: number;
    totalAmount?: number;
  },
) {
  return ctx.db.$transaction(async (tx) => {
    const patient = await tx.patient.findFirst({ where: { id: patientId, deletedAt: null }, select: { id: true } });
    if (!patient) throw new NotFoundError('Patient');

    let facilityId: string | null = ctx.facilityId;
    if (input.prescriptionId) {
      const rx = await tx.prescription.findUnique({ where: { id: input.prescriptionId }, include: { invoice: { select: { id: true } } } });
      if (!rx || rx.patientId !== patientId || !canAccessFacility(ctx, rx.facilityId)) throw new NotFoundError('Prescription');
      if (rx.invoice) throw new ConflictError('This prescription has already been billed.', 'ALREADY_BILLED');
      facilityId = rx.facilityId ?? facilityId;
    }

    const inventoryIds = [...new Set(input.items.map((i) => i.inventoryId).filter((x): x is string => Boolean(x)))];
    const inventory = inventoryIds.length ? await tx.inventory.findMany({ where: { id: { in: inventoryIds } } }) : [];
    if (inventory.length !== inventoryIds.length) throw new BadRequestError('A medicine on this bill does not exist in this clinic.', 'INVALID_INVENTORY');
    const priceOf = new Map(inventory.map((i) => [i.id, toPaise(i.price)]));

    const lines = input.items.map((item) => {
      const unit = item.inventoryId ? priceOf.get(item.inventoryId)! : toPaise(item.unitPrice ?? 0);
      return priceLine(item.description, item.quantity, unit, toPaise(item.discount ?? 0));
    });

    // The client shows a total before checkout. If the server's total differs
    // (stale price, tampering) refuse instead of silently charging another amount.
    const subTotal = lines.reduce((s, l) => s + l.unitPaise * l.quantity, 0);
    const discount = lines.reduce((s, l) => s + l.discountPaise, 0);
    const mismatch =
      (input.subTotal !== undefined && toPaise(input.subTotal) !== subTotal) ||
      (input.discount !== undefined && toPaise(input.discount) !== discount) ||
      (input.totalAmount !== undefined && toPaise(input.totalAmount) !== subTotal - discount);
    if (mismatch) {
      throw new ConflictError('Prices have changed. Please review the bill again.', 'PRICE_MISMATCH', {
        subTotal: paiseToRupees(subTotal),
        discount: paiseToRupees(discount),
        totalAmount: paiseToRupees(subTotal - discount),
      });
    }

    return insertInvoice(ctx, tx, { patientId, facilityId, prescriptionId: input.prescriptionId, lines });
  });
}

async function loadInvoice(ctx: RequestContext, tx: TenantTx, invoiceId: string) {
  const invoice = await tx.invoice.findUnique({ where: { id: invoiceId } });
  if (!invoice || !canAccessFacility(ctx, invoice.facilityId)) throw new NotFoundError('Invoice');
  return invoice;
}

export async function processPayment(ctx: RequestContext, invoiceId: string, paymentMethod: string) {
  return ctx.db.$transaction(async (tx) => {
    const invoice = await loadInvoice(ctx, tx, invoiceId);
    if (invoice.status === 'Paid') throw new ConflictError('This invoice is already paid.', 'ALREADY_PAID');
    if (invoice.status === 'Cancelled') throw new ConflictError('This invoice was cancelled.', 'INVOICE_CANCELLED');

    // Conditional update: a concurrent second payment matches 0 rows and fails,
    // so income can never be recorded twice.
    const paidAt = new Date();
    const claimed = await tx.invoice.updateMany({
      where: { id: invoiceId, status: 'Unpaid' },
      data: { status: 'Paid', paymentMethod, paidAt },
    });
    if (claimed.count === 0) throw new ConflictError('This invoice is already paid.', 'ALREADY_PAID');

    if (toPaise(invoice.totalAmount) > 0) {
      await tx.financialTransaction.create({
        data: {
          organizationId: ctx.organizationId,
          facilityId: invoice.facilityId,
          invoiceId: invoice.id,
          type: 'INCOME',
          amount: invoice.totalAmount,
          category: 'Clinic Revenue',
          description: `Payment for ${invoice.invoiceNumber ?? invoice.id} via ${paymentMethod}`,
          createdById: ctx.userId,
        },
      });
    }
    await audit(
      ctx,
      {
        action: 'invoice.pay',
        entityType: 'Invoice',
        entityId: invoiceId,
        facilityId: invoice.facilityId,
        changes: { before: { status: invoice.status }, after: { status: 'Paid', paymentMethod } },
        metadata: { amount: invoice.totalAmount },
      },
      tx,
    );
    return tx.invoice.findUnique({ where: { id: invoiceId }, include: { items: true } });
  });
}

export async function cancelInvoice(ctx: RequestContext, invoiceId: string, reason: string) {
  return ctx.db.$transaction(async (tx) => {
    const invoice = await loadInvoice(ctx, tx, invoiceId);
    if (invoice.status !== 'Unpaid') {
      throw new ConflictError('Only unpaid invoices can be cancelled.', 'NOT_CANCELLABLE');
    }
    const updated = await tx.invoice.updateMany({ where: { id: invoiceId, status: 'Unpaid' }, data: { status: 'Cancelled' } });
    if (updated.count === 0) throw new ConflictError('This invoice was changed by someone else.', 'WRITE_CONFLICT');
    await audit(
      ctx,
      {
        action: 'invoice.cancel',
        entityType: 'Invoice',
        entityId: invoiceId,
        facilityId: invoice.facilityId,
        changes: { before: { status: 'Unpaid' }, after: { status: 'Cancelled' } },
        metadata: { reason },
      },
      tx,
    );
    return tx.invoice.findUnique({ where: { id: invoiceId }, include: { items: true } });
  });
}

export function assertBranchAllowed(ctx: RequestContext, facilityId: string | null) {
  if (!canAccessFacility(ctx, facilityId)) throw new ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
}
