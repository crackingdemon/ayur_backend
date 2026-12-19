"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PRESCRIPTION_FIELDS = void 0;
exports.savePrescription = savePrescription;
exports.getPreviousPrescription = getPreviousPrescription;
exports.getPrescriptionForVisit = getPrescriptionForVisit;
exports.listPrescriptions = listPrescriptions;
exports.dispensePrescription = dispensePrescription;
const context_1 = require("../auth/context");
const audit_1 = require("../lib/audit");
const errors_1 = require("../lib/errors");
const http_1 = require("../lib/http");
const money_1 = require("../lib/money");
const visit_rules_1 = require("./visit.rules");
const billing_service_1 = require("./billing.service");
const panchakarma_service_1 = require("./panchakarma.service");
const patient_service_1 = require("./patient.service");
const patientCode_service_1 = require("./patientCode.service");
exports.PRESCRIPTION_FIELDS = ['pathya', 'apathya', 'vihara', 'notes', 'followUpDate'];
const fullInclude = {
    items: { include: { inventory: true } },
    invoice: { select: { id: true, invoiceNumber: true, status: true, totalAmount: true } },
};
/**
 * Inventory used on a prescription must belong to the visit's branch, or be
 * clinic-wide stock (facilityId null). Medicines of another branch cannot be
 * prescribed/dispensed against this visit.
 */
function assertInventoryUsable(ctx, branchId, inv) {
    const ok = branchId ? inv.facilityId === null || inv.facilityId === branchId : (0, context_1.canAccessFacility)(ctx, inv.facilityId);
    if (!ok) {
        throw new errors_1.ConflictError(`"${inv.name}" is stocked at a different branch.`, 'INVENTORY_OTHER_BRANCH');
    }
}
function summarizeItems(items) {
    return items.map((i) => ({ inventoryId: i.inventoryId, name: i.customMedicineName, quantity: i.quantity, dosage: i.dosage }));
}
/**
 * Saves the prescription of a visit — and, in the SAME transaction, the visit's
 * diagnosis and a Panchakarma course if the doctor ordered one. Either all of
 * it is saved or none of it, so a failure can never leave a prescription
 * without its course (or a course without its prescription).
 */
async function savePrescription(ctx, visitId, input) {
    if (input.diagnosis)
        (0, context_1.assertPermission)(ctx, 'emr:write');
    if (input.panchakarma)
        (0, context_1.assertPermission)(ctx, 'panchakarma:write');
    return ctx.db.$transaction(async (tx) => {
        const visit = await (0, visit_rules_1.loadVisit)(ctx, tx, visitId);
        (0, visit_rules_1.assertClinicallyWritable)(visit);
        (0, visit_rules_1.assertAssignedOrAdmin)(ctx, visit, 'write the prescription');
        const existing = await tx.prescription.findUnique({ where: { visitId }, include: { items: true } });
        if (existing?.status === 'Dispensed') {
            throw new errors_1.ConflictError('This prescription has already been dispensed and can no longer be changed.', 'ALREADY_DISPENSED');
        }
        for (const item of input.items) {
            if (!item.inventoryId && !item.customMedicineName) {
                throw new errors_1.BadRequestError('Each medicine needs an inventory item or a name.', 'MEDICINE_REQUIRED');
            }
        }
        const inventoryIds = [...new Set(input.items.map((i) => i.inventoryId).filter((x) => Boolean(x)))];
        if (inventoryIds.length) {
            const inventory = await tx.inventory.findMany({ where: { id: { in: inventoryIds } }, select: { id: true, name: true, facilityId: true } });
            if (inventory.length !== inventoryIds.length) {
                throw new errors_1.BadRequestError('A medicine on this prescription does not exist in this clinic.', 'INVALID_INVENTORY');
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
        const afterItems = summarizeItems(input.items.map((i) => ({
            inventoryId: i.inventoryId ?? null,
            customMedicineName: i.inventoryId ? null : (i.customMedicineName ?? null),
            quantity: i.quantity ?? null,
            dosage: i.dosage,
        })));
        const fieldDiff = (0, audit_1.diffFields)((existing ?? null), fields, exports.PRESCRIPTION_FIELDS);
        const itemsChanged = JSON.stringify(beforeItems) !== JSON.stringify(afterItems);
        await (0, audit_1.audit)(ctx, {
            action: existing ? 'prescription.update' : 'prescription.create',
            entityType: 'Prescription',
            entityId: prescription.id,
            facilityId: visit.facilityId,
            changes: {
                before: { ...(fieldDiff?.before ?? {}), ...(itemsChanged ? { items: beforeItems } : {}) },
                after: { ...(fieldDiff?.after ?? {}), ...(itemsChanged ? { items: afterItems } : {}) },
            },
            metadata: { visitId },
        }, tx);
        if (input.diagnosis) {
            const data = Object.fromEntries(Object.entries(input.diagnosis).filter(([, v]) => v !== undefined));
            if (Object.keys(data).length) {
                const before = await tx.diagnosis.findUnique({ where: { visitId } });
                await tx.diagnosis.upsert({
                    where: { visitId },
                    create: { ...data, visitId, organizationId: ctx.organizationId },
                    update: data,
                });
                const changes = (0, audit_1.diffFields)(before, data, patient_service_1.DIAGNOSIS_FIELDS);
                if (changes) {
                    await (0, audit_1.audit)(ctx, { action: `diagnosis.${before ? 'update' : 'create'}`, entityType: 'diagnosis', entityId: visitId, facilityId: visit.facilityId, changes }, tx);
                }
            }
        }
        const createdTreatment = input.panchakarma
            ? await (0, panchakarma_service_1.createTreatmentInTx)(ctx, tx, { ...input.panchakarma, patientId: visit.patientId, visitId })
            : null;
        const saved = await tx.prescription.findUnique({ where: { id: prescription.id }, include: fullInclude });
        return { ...saved, createdTreatment };
    });
}
/** The patient's most recent prescription from an EARLIER visit (to copy into this one), or null. */
async function getPreviousPrescription(ctx, visitId) {
    const visit = await (0, visit_rules_1.loadVisit)(ctx, ctx.db, visitId);
    const previous = await ctx.db.prescription.findFirst({
        where: { AND: [(0, context_1.facilityScope)(ctx), { patientId: visit.patientId, visitId: { not: visitId }, visit: { date: { lt: visit.date } } }] },
        orderBy: { visit: { date: 'desc' } },
        include: { ...fullInclude, visit: { select: { id: true, date: true, doctor: true } } },
    });
    if (previous)
        await (0, audit_1.audit)(ctx, { action: 'prescription.view', entityType: 'Prescription', entityId: previous.id, facilityId: previous.facilityId, metadata: { copyInto: visitId } });
    return { prescription: previous };
}
async function getPrescriptionForVisit(ctx, visitId) {
    const visit = await (0, visit_rules_1.loadVisit)(ctx, ctx.db, visitId);
    const prescription = await ctx.db.prescription.findUnique({ where: { visitId: visit.id }, include: fullInclude });
    if (!prescription)
        throw new errors_1.NotFoundError('Prescription');
    await (0, audit_1.audit)(ctx, { action: 'prescription.view', entityType: 'Prescription', entityId: prescription.id, facilityId: visit.facilityId });
    return prescription;
}
/** "mai20260012" → "MAI-2026-0012"; null when the text is not a patient ID without dashes. */
function dashedCode(search) {
    const m = (0, patientCode_service_1.normalizeCode)(search).match(/^([A-Z][A-Z0-9]{1,4}?)(\d{4})(\d{4,})$/);
    return m && /^[A-Za-z0-9]+$/.test(search.trim()) ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
async function listPrescriptions(ctx, p, search, status) {
    const and = [(0, context_1.facilityScope)(ctx)];
    if (search) {
        and.push({
            patient: {
                OR: [
                    { name: { contains: search, mode: 'insensitive' } },
                    // Patient IDs ("MAI-2026-0012", "mai20260012"); a digit is required so "Mai" is only a name search.
                    ...(/\d/.test(search) ? [{ patientCode: { contains: search.trim(), mode: 'insensitive' } }] : []),
                    ...(dashedCode(search) ? [{ patientCode: { contains: dashedCode(search), mode: 'insensitive' } }] : []),
                ],
            },
        });
    }
    if (status)
        and.push({ status });
    const where = { AND: and };
    const [data, total] = await Promise.all([
        ctx.db.prescription.findMany({
            where,
            ...(0, http_1.paginate)(p),
            orderBy: { createdAt: 'desc' },
            include: {
                // Only what the pharmacy list needs — not the patient's medical history.
                visit: { select: { id: true, date: true, doctor: true, doctorId: true, status: true, patient: { select: { id: true, patientCode: true, name: true, phone: true, age: true, gender: true } } } },
                ...fullInclude,
            },
        }),
        ctx.db.prescription.count({ where }),
    ]);
    return { data, meta: (0, http_1.pageMeta)(p, total) };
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
async function dispensePrescription(ctx, prescriptionId, overrides = {}) {
    return ctx.db.$transaction(async (tx) => {
        const rx = await tx.prescription.findUnique({
            where: { id: prescriptionId },
            include: { items: { include: { inventory: true } }, invoice: { select: { id: true } } },
        });
        if (!rx || !(0, context_1.canAccessFacility)(ctx, rx.facilityId))
            throw new errors_1.NotFoundError('Prescription');
        if (rx.status === 'Dispensed')
            throw new errors_1.ConflictError('This prescription has already been dispensed.', 'ALREADY_DISPENSED');
        const known = new Set(rx.items.map((i) => i.id));
        const unknown = Object.keys(overrides).filter((id) => !known.has(id));
        if (unknown.length)
            throw new errors_1.BadRequestError('Some items are not part of this prescription.', 'UNKNOWN_ITEM', { itemIds: unknown });
        const claimed = await tx.prescription.updateMany({
            where: { id: prescriptionId, status: 'Pending' },
            data: { status: 'Dispensed', dispensedAt: new Date(), dispensedById: ctx.userId },
        });
        if (claimed.count === 0)
            throw new errors_1.ConflictError('This prescription has already been dispensed.', 'ALREADY_DISPENSED');
        // Consistent lock order across concurrent dispenses avoids deadlocks.
        const items = [...rx.items].sort((a, b) => (a.inventoryId ?? '').localeCompare(b.inventoryId ?? '') || a.id.localeCompare(b.id));
        const lines = [];
        for (const item of items) {
            const o = overrides[item.id];
            const quantity = o?.quantity ?? item.quantity ?? 0;
            let unitPaise;
            let description;
            if (item.inventoryId && item.inventory) {
                const inv = item.inventory;
                assertInventoryUsable(ctx, rx.facilityId, inv);
                unitPaise = (0, money_1.toPaise)(inv.price);
                description = inv.name;
                if (quantity > 0) {
                    const updated = await tx.inventory.updateMany({
                        where: { id: inv.id, stockCount: { gte: quantity } },
                        data: { stockCount: { decrement: quantity } },
                    });
                    if (updated.count === 0) {
                        const current = await tx.inventory.findUnique({ where: { id: inv.id }, select: { stockCount: true } });
                        throw new errors_1.ConflictError(`Not enough stock for ${inv.name}: ${current?.stockCount ?? 0} ${inv.unit} left, ${quantity} requested.`, 'INSUFFICIENT_STOCK', { inventoryId: inv.id, available: current?.stockCount ?? 0, requested: quantity });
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
            }
            else {
                unitPaise = (0, money_1.toPaise)(o?.unitPrice ?? item.unitPrice ?? 0);
                description = item.customMedicineName || 'Medicine';
            }
            const discountPaise = (0, money_1.toPaise)(o?.discount ?? 0);
            const line = (0, billing_service_1.priceLine)(description, quantity, unitPaise, quantity > 0 ? discountPaise : 0);
            await tx.prescriptionItem.update({
                where: { id: item.id },
                data: {
                    quantity,
                    unitPrice: (0, money_1.paiseToDecimalString)(line.unitPaise),
                    discount: (0, money_1.paiseToDecimalString)(line.discountPaise),
                    totalPrice: (0, money_1.paiseToDecimalString)(line.totalPaise),
                },
            });
            if (quantity > 0)
                lines.push(line);
        }
        let invoice = null;
        if (lines.length && !rx.invoice) {
            invoice = await (0, billing_service_1.insertInvoice)(ctx, tx, {
                patientId: rx.patientId,
                facilityId: rx.facilityId,
                prescriptionId: rx.id,
                lines,
            });
        }
        await (0, audit_1.audit)(ctx, {
            action: 'prescription.dispense',
            entityType: 'Prescription',
            entityId: rx.id,
            facilityId: rx.facilityId,
            changes: { before: { status: 'Pending' }, after: { status: 'Dispensed' } },
            metadata: {
                items: items.map((i) => ({ itemId: i.id, quantity: overrides[i.id]?.quantity ?? i.quantity ?? 0 })),
                invoiceId: invoice?.id ?? null,
            },
        }, tx);
        const prescription = await tx.prescription.findUnique({ where: { id: rx.id }, include: fullInclude });
        return { success: true, message: 'Prescription dispensed', prescription, invoice };
    });
}
