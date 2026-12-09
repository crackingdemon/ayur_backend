"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getTreatment = exports.DAY_STATUSES = void 0;
exports.listTreatments = listTreatments;
exports.createTreatment = createTreatment;
exports.updateDay = updateDay;
exports.setTreatmentStatus = setTreatmentStatus;
const context_1 = require("../auth/context");
const audit_1 = require("../lib/audit");
const errors_1 = require("../lib/errors");
const time_1 = require("../lib/time");
const visit_rules_1 = require("./visit.rules");
exports.DAY_STATUSES = ['Pending', 'Completed', 'Missed'];
const include = {
    patient: { select: { id: true, name: true, phone: true } },
    facility: { select: { id: true, name: true } },
    days: { orderBy: { dayNumber: 'asc' } },
};
async function listTreatments(ctx, f) {
    const and = [(0, context_1.facilityScope)(ctx)];
    if (f.status)
        and.push({ status: f.status });
    if (f.patientId)
        and.push({ patientId: f.patientId });
    if (f.facilityId)
        and.push({ facilityId: f.facilityId });
    return ctx.db.panchakarmaTreatment.findMany({ where: { AND: and }, include, orderBy: { createdAt: 'desc' }, take: 200 });
}
async function loadTreatment(ctx, id) {
    const t = await ctx.db.panchakarmaTreatment.findUnique({ where: { id }, include });
    if (!t || !(0, context_1.canAccessFacility)(ctx, t.facilityId))
        throw new errors_1.NotFoundError('Treatment');
    return t;
}
exports.getTreatment = loadTreatment;
async function createTreatment(ctx, input) {
    const days = input.days?.length
        ? input.days
        : Array.from({ length: input.totalDays }, (_, i) => ({ dayNumber: i + 1, notes: undefined }));
    const numbers = new Set(days.map((d) => d.dayNumber));
    if (numbers.size !== days.length || days.some((d) => d.dayNumber < 1 || d.dayNumber > input.totalDays)) {
        throw new errors_1.BadRequestError(`Day numbers must be unique and between 1 and ${input.totalDays}.`, 'BAD_DAYS');
    }
    if (input.startDate && !(0, time_1.isDateString)(input.startDate))
        throw new errors_1.BadRequestError('Start date must be YYYY-MM-DD.', 'BAD_DATE');
    return ctx.db.$transaction(async (tx) => {
        const patient = await tx.patient.findFirst({ where: { id: input.patientId, deletedAt: null }, select: { id: true } });
        if (!patient)
            throw new errors_1.NotFoundError('Patient');
        let facilityId = input.facilityId ?? ctx.facilityId;
        if (input.visitId) {
            const visit = await (0, visit_rules_1.loadVisit)(ctx, tx, input.visitId, input.patientId);
            (0, visit_rules_1.assertAssignedOrAdmin)(ctx, visit, 'start a treatment plan for this visit');
            facilityId = visit.facilityId ?? facilityId;
        }
        if (facilityId) {
            if (!(0, context_1.canAccessFacility)(ctx, facilityId))
                throw new errors_1.ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
            const exists = await tx.facility.findUnique({ where: { id: facilityId }, select: { id: true } });
            if (!exists)
                throw new errors_1.NotFoundError('Branch');
        }
        const treatment = await tx.panchakarmaTreatment.create({
            data: {
                organizationId: ctx.organizationId,
                patientId: input.patientId,
                visitId: input.visitId ?? null,
                facilityId: facilityId ?? null,
                name: input.name,
                startDate: input.startDate ? new Date(`${input.startDate}T00:00:00.000Z`) : null,
                totalDays: input.totalDays,
            },
        });
        await tx.panchakarmaDay.createMany({
            data: days.map((d) => ({
                organizationId: ctx.organizationId,
                treatmentId: treatment.id,
                dayNumber: d.dayNumber,
                notes: d.notes ?? '',
                date: input.startDate ? new Date(`${(0, time_1.addDays)(input.startDate, d.dayNumber - 1)}T00:00:00.000Z`) : null,
            })),
        });
        await (0, audit_1.audit)(ctx, {
            action: 'panchakarma.create',
            entityType: 'PanchakarmaTreatment',
            entityId: treatment.id,
            facilityId,
            changes: { after: { name: input.name, totalDays: input.totalDays, patientId: input.patientId, visitId: input.visitId ?? null } },
        }, tx);
        return tx.panchakarmaTreatment.findUnique({ where: { id: treatment.id }, include });
    });
}
async function updateDay(ctx, treatmentId, dayId, input) {
    const treatment = await loadTreatment(ctx, treatmentId);
    if (treatment.status !== 'Active') {
        throw new errors_1.ConflictError(`This treatment is ${treatment.status.toLowerCase()}; its days can no longer be changed.`, 'TREATMENT_CLOSED');
    }
    const before = treatment.days.find((d) => d.id === dayId);
    if (!before)
        throw new errors_1.NotFoundError('Treatment day');
    return ctx.db.$transaction(async (tx) => {
        // `treatmentId` in the filter: a day of another treatment can never be edited through this URL.
        const result = await tx.panchakarmaDay.updateMany({
            where: { id: dayId, treatmentId },
            data: { status: input.status, ...(input.notes !== undefined ? { notes: input.notes } : {}) },
        });
        if (result.count === 0)
            throw new errors_1.NotFoundError('Treatment day');
        await (0, audit_1.audit)(ctx, {
            action: 'panchakarma.day.update',
            entityType: 'PanchakarmaTreatment',
            entityId: treatmentId,
            facilityId: treatment.facilityId,
            changes: {
                before: { dayNumber: before.dayNumber, status: before.status, notes: before.notes },
                after: { dayNumber: before.dayNumber, status: input.status, notes: input.notes ?? before.notes },
            },
        }, tx);
        return tx.panchakarmaDay.findUnique({ where: { id: dayId } });
    });
}
async function setTreatmentStatus(ctx, id, status) {
    const treatment = await loadTreatment(ctx, id);
    if (treatment.status === status)
        return { success: true, treatment };
    if (treatment.status !== 'Active') {
        throw new errors_1.ConflictError(`This treatment is already ${treatment.status.toLowerCase()}.`, 'TREATMENT_CLOSED');
    }
    return ctx.db.$transaction(async (tx) => {
        const result = await tx.panchakarmaTreatment.updateMany({ where: { id, status: 'Active' }, data: { status } });
        if (result.count === 0)
            throw new errors_1.ConflictError('This treatment was changed by someone else.', 'WRITE_CONFLICT');
        await (0, audit_1.audit)(ctx, {
            action: status === 'Completed' ? 'panchakarma.complete' : 'panchakarma.cancel',
            entityType: 'PanchakarmaTreatment',
            entityId: id,
            facilityId: treatment.facilityId,
            changes: { before: { status: 'Active' }, after: { status } },
        }, tx);
        return { success: true, treatment: await tx.panchakarmaTreatment.findUnique({ where: { id }, include }) };
    });
}
