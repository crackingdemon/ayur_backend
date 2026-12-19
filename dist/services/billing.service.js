"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PAYMENT_METHODS = exports.INVOICE_STATUSES = void 0;
exports.nextInvoiceNumber = nextInvoiceNumber;
exports.priceLine = priceLine;
exports.insertInvoice = insertInvoice;
exports.getPatientPendingBills = getPatientPendingBills;
exports.createInvoice = createInvoice;
exports.processPayment = processPayment;
exports.cancelInvoice = cancelInvoice;
exports.assertBranchAllowed = assertBranchAllowed;
const context_1 = require("../auth/context");
const audit_1 = require("../lib/audit");
const errors_1 = require("../lib/errors");
const money_1 = require("../lib/money");
const time_1 = require("../lib/time");
exports.INVOICE_STATUSES = ['Unpaid', 'Paid', 'Cancelled'];
exports.PAYMENT_METHODS = ['Cash', 'UPI', 'Card', 'Cash/Card', 'Bank Transfer', 'Other'];
/**
 * Next invoice number for the clinic's current financial year, e.g.
 * INV/2026-27/00042. Atomic (INSERT … ON CONFLICT … RETURNING) and inside the
 * caller's transaction, so numbers are unique and gap-free even under load.
 */
async function nextInvoiceNumber(ctx, tx) {
    const fy = (0, time_1.fiscalYear)(new Date(), ctx.timezone);
    const rows = await tx.$queryRaw `
    INSERT INTO "InvoiceSequence" ("organizationId", "fiscalYear", "lastNumber")
    VALUES (${ctx.organizationId}, ${fy}, 1)
    ON CONFLICT ("organizationId", "fiscalYear")
    DO UPDATE SET "lastNumber" = "InvoiceSequence"."lastNumber" + 1
    RETURNING "lastNumber"`;
    return `INV/${fy}/${String(rows[0].lastNumber).padStart(5, '0')}`;
}
function priceLine(description, quantity, unitPaise, discountPaise) {
    const gross = unitPaise * quantity;
    if (discountPaise > gross) {
        throw new errors_1.BadRequestError(`Discount on "${description}" is larger than its price.`, 'DISCOUNT_TOO_LARGE');
    }
    return { description, quantity, unitPaise, discountPaise, totalPaise: gross - discountPaise };
}
/** Creates an invoice + items from already-priced lines. */
async function insertInvoice(ctx, tx, input) {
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
            subTotal: (0, money_1.paiseToDecimalString)(subTotal),
            discount: (0, money_1.paiseToDecimalString)(discount),
            totalAmount: (0, money_1.paiseToDecimalString)(total),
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
            unitPrice: (0, money_1.paiseToDecimalString)(l.unitPaise),
            discount: (0, money_1.paiseToDecimalString)(l.discountPaise),
            totalPrice: (0, money_1.paiseToDecimalString)(l.totalPaise),
        })),
    });
    await (0, audit_1.audit)(ctx, {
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
                subTotal: (0, money_1.paiseToRupees)(subTotal),
                discount: (0, money_1.paiseToRupees)(discount),
                total: (0, money_1.paiseToRupees)(total),
            },
        },
    }, tx);
    return tx.invoice.findUnique({ where: { id: invoice.id }, include: { items: true } });
}
async function getPatientPendingBills(ctx, patientId) {
    const patient = await ctx.db.patient.findFirst({ where: { id: patientId, deletedAt: null }, select: { id: true } });
    if (!patient)
        throw new errors_1.NotFoundError('Patient');
    const [unbilledPrescriptions, unpaidInvoices] = await Promise.all([
        // Dispensed before this release (no automatic invoice) and never billed.
        ctx.db.prescription.findMany({
            where: { AND: [{ patientId, status: 'Dispensed', invoice: null }, (0, context_1.facilityScope)(ctx)] },
            include: { items: { include: { inventory: true } }, visit: { include: { diagnosis: true } } },
            orderBy: { createdAt: 'desc' },
        }),
        ctx.db.invoice.findMany({
            where: { AND: [{ patientId, status: 'Unpaid' }, (0, context_1.facilityScope)(ctx)] },
            include: { items: true, prescription: { select: { id: true, visitId: true } } },
            orderBy: { createdAt: 'desc' },
        }),
    ]);
    return { unbilledPrescriptions, unpaidInvoices };
}
async function createInvoice(ctx, patientId, input) {
    return ctx.db.$transaction(async (tx) => {
        const patient = await tx.patient.findFirst({ where: { id: patientId, deletedAt: null }, select: { id: true } });
        if (!patient)
            throw new errors_1.NotFoundError('Patient');
        let facilityId = ctx.facilityId;
        if (input.prescriptionId) {
            const rx = await tx.prescription.findUnique({ where: { id: input.prescriptionId }, include: { invoice: { select: { id: true } } } });
            if (!rx || rx.patientId !== patientId || !(0, context_1.canAccessFacility)(ctx, rx.facilityId))
                throw new errors_1.NotFoundError('Prescription');
            if (rx.invoice)
                throw new errors_1.ConflictError('This prescription has already been billed.', 'ALREADY_BILLED');
            facilityId = rx.facilityId ?? facilityId;
        }
        const inventoryIds = [...new Set(input.items.map((i) => i.inventoryId).filter((x) => Boolean(x)))];
        const inventory = inventoryIds.length ? await tx.inventory.findMany({ where: { id: { in: inventoryIds } } }) : [];
        if (inventory.length !== inventoryIds.length)
            throw new errors_1.BadRequestError('A medicine on this bill does not exist in this clinic.', 'INVALID_INVENTORY');
        const priceOf = new Map(inventory.map((i) => [i.id, (0, money_1.toPaise)(i.price)]));
        const lines = input.items.map((item) => {
            const unit = item.inventoryId ? priceOf.get(item.inventoryId) : (0, money_1.toPaise)(item.unitPrice ?? 0);
            return priceLine(item.description, item.quantity, unit, (0, money_1.toPaise)(item.discount ?? 0));
        });
        // The client shows a total before checkout. If the server's total differs
        // (stale price, tampering) refuse instead of silently charging another amount.
        const subTotal = lines.reduce((s, l) => s + l.unitPaise * l.quantity, 0);
        const discount = lines.reduce((s, l) => s + l.discountPaise, 0);
        const mismatch = (input.subTotal !== undefined && (0, money_1.toPaise)(input.subTotal) !== subTotal) ||
            (input.discount !== undefined && (0, money_1.toPaise)(input.discount) !== discount) ||
            (input.totalAmount !== undefined && (0, money_1.toPaise)(input.totalAmount) !== subTotal - discount);
        if (mismatch) {
            throw new errors_1.ConflictError('Prices have changed. Please review the bill again.', 'PRICE_MISMATCH', {
                subTotal: (0, money_1.paiseToRupees)(subTotal),
                discount: (0, money_1.paiseToRupees)(discount),
                totalAmount: (0, money_1.paiseToRupees)(subTotal - discount),
            });
        }
        return insertInvoice(ctx, tx, { patientId, facilityId, prescriptionId: input.prescriptionId, lines });
    });
}
async function loadInvoice(ctx, tx, invoiceId) {
    const invoice = await tx.invoice.findUnique({ where: { id: invoiceId } });
    if (!invoice || !(0, context_1.canAccessFacility)(ctx, invoice.facilityId))
        throw new errors_1.NotFoundError('Invoice');
    return invoice;
}
async function processPayment(ctx, invoiceId, paymentMethod) {
    return ctx.db.$transaction(async (tx) => {
        const invoice = await loadInvoice(ctx, tx, invoiceId);
        if (invoice.status === 'Paid')
            throw new errors_1.ConflictError('This invoice is already paid.', 'ALREADY_PAID');
        if (invoice.status === 'Cancelled')
            throw new errors_1.ConflictError('This invoice was cancelled.', 'INVOICE_CANCELLED');
        // Conditional update: a concurrent second payment matches 0 rows and fails,
        // so income can never be recorded twice.
        const paidAt = new Date();
        const claimed = await tx.invoice.updateMany({
            where: { id: invoiceId, status: 'Unpaid' },
            data: { status: 'Paid', paymentMethod, paidAt },
        });
        if (claimed.count === 0)
            throw new errors_1.ConflictError('This invoice is already paid.', 'ALREADY_PAID');
        if ((0, money_1.toPaise)(invoice.totalAmount) > 0) {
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
        await (0, audit_1.audit)(ctx, {
            action: 'invoice.pay',
            entityType: 'Invoice',
            entityId: invoiceId,
            facilityId: invoice.facilityId,
            changes: { before: { status: invoice.status }, after: { status: 'Paid', paymentMethod } },
            metadata: { amount: invoice.totalAmount },
        }, tx);
        return tx.invoice.findUnique({ where: { id: invoiceId }, include: { items: true } });
    });
}
async function cancelInvoice(ctx, invoiceId, reason) {
    return ctx.db.$transaction(async (tx) => {
        const invoice = await loadInvoice(ctx, tx, invoiceId);
        if (invoice.status !== 'Unpaid') {
            throw new errors_1.ConflictError('Only unpaid invoices can be cancelled.', 'NOT_CANCELLABLE');
        }
        const updated = await tx.invoice.updateMany({ where: { id: invoiceId, status: 'Unpaid' }, data: { status: 'Cancelled' } });
        if (updated.count === 0)
            throw new errors_1.ConflictError('This invoice was changed by someone else.', 'WRITE_CONFLICT');
        await (0, audit_1.audit)(ctx, {
            action: 'invoice.cancel',
            entityType: 'Invoice',
            entityId: invoiceId,
            facilityId: invoice.facilityId,
            changes: { before: { status: 'Unpaid' }, after: { status: 'Cancelled' } },
            metadata: { reason },
        }, tx);
        return tx.invoice.findUnique({ where: { id: invoiceId }, include: { items: true } });
    });
}
function assertBranchAllowed(ctx, facilityId) {
    if (!(0, context_1.canAccessFacility)(ctx, facilityId))
        throw new errors_1.ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
}
