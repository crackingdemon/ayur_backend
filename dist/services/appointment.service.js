"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.bookAppointment = bookAppointment;
exports.getAppointmentsForDay = getAppointmentsForDay;
exports.getAppointmentsPaginated = getAppointmentsPaginated;
exports.updateStatus = updateStatus;
exports.reassignDoctor = reassignDoctor;
const context_1 = require("../auth/context");
const audit_1 = require("../lib/audit");
const errors_1 = require("../lib/errors");
const http_1 = require("../lib/http");
const time_1 = require("../lib/time");
const doctorAssignment_service_1 = require("./doctorAssignment.service");
const onlineBooking_service_1 = require("./onlineBooking.service");
const visit_rules_1 = require("./visit.rules");
const patientSummary = { select: { id: true, name: true, age: true, gender: true, phone: true } };
function resolveFacility(ctx, requested) {
    const facilityId = requested ?? ctx.facilityId ?? (ctx.accessibleFacilityIds.length === 1 ? ctx.accessibleFacilityIds[0] : null);
    if (!facilityId)
        throw new errors_1.BadRequestError('Please select a branch for this appointment.', 'BRANCH_REQUIRED');
    if (!ctx.accessibleFacilityIds.includes(facilityId)) {
        throw new errors_1.ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
    }
    return facilityId;
}
async function bookAppointment(ctx, input) {
    const facilityId = resolveFacility(ctx, input.facilityId);
    const start = (0, time_1.zonedToUtc)(input.date, input.time, ctx.timezone);
    return ctx.db.$transaction(async (tx) => {
        if (input.bookingRequestId) {
            // Fail fast with the real reason; the conditional update below still guards races.
            const request = await tx.bookingRequest.findUnique({ where: { id: input.bookingRequestId }, select: { status: true, facilityId: true } });
            if (!request || !(0, context_1.canAccessFacility)(ctx, request.facilityId))
                throw new errors_1.NotFoundError('Booking request');
            if (request.status !== 'New')
                throw new errors_1.ConflictError('That online request was already handled.', 'REQUEST_ALREADY_HANDLED');
        }
        let patientId;
        if (input.isNewPatient) {
            if (!input.name || !input.phone || input.age === undefined || !input.gender) {
                throw new errors_1.BadRequestError('Name, phone, age and gender are required for a new patient.', 'PATIENT_DETAILS_REQUIRED');
            }
            const patient = await tx.patient.create({
                data: { organizationId: ctx.organizationId, name: input.name, phone: input.phone, age: input.age, gender: input.gender },
            });
            patientId = patient.id;
            await (0, audit_1.audit)(ctx, { action: 'patient.create', entityType: 'Patient', entityId: patient.id, facilityId, metadata: { via: 'booking' } }, tx);
        }
        else {
            if (!input.patientId)
                throw new errors_1.BadRequestError('Select an existing patient.', 'PATIENT_REQUIRED');
            // Scoped client: another clinic's patient id simply is not found.
            const patient = await tx.patient.findFirst({ where: { id: input.patientId, deletedAt: null }, select: { id: true } });
            if (!patient)
                throw new errors_1.NotFoundError('Patient');
            patientId = patient.id;
        }
        const doctor = await (0, doctorAssignment_service_1.assertDoctorAssignable)(ctx, tx, input.doctorId, facilityId);
        await (0, doctorAssignment_service_1.checkDoctorAvailability)(ctx, tx, {
            doctorId: doctor.userId,
            doctorName: doctor.name,
            facilityId,
            start,
            durationMinutes: input.duration,
            force: input.force,
        });
        // Queue with online requests for this branch-day, so the public page never hands out a place taken here.
        await tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtext(${(0, onlineBooking_service_1.slotLockKey)(ctx.organizationId, facilityId, input.date)}))`;
        const visit = await tx.visit.create({
            data: {
                organizationId: ctx.organizationId,
                facilityId,
                patientId,
                date: start,
                doctor: doctor.name,
                doctorId: doctor.userId,
                reason: input.reason,
                type: input.source,
                duration: input.duration,
                status: 'Scheduled',
            },
            include: { patient: patientSummary },
        });
        if (input.bookingRequestId) {
            const converted = await tx.bookingRequest.updateMany({
                where: { id: input.bookingRequestId, status: 'New' },
                data: { status: 'Converted', visitId: visit.id },
            });
            if (converted.count === 0)
                throw new errors_1.ConflictError('That online request was already handled.', 'REQUEST_ALREADY_HANDLED');
        }
        await (0, audit_1.audit)(ctx, {
            action: 'appointment.create',
            entityType: 'Visit',
            entityId: visit.id,
            facilityId,
            changes: { after: { patientId, doctorId: doctor.userId, date: start, duration: input.duration, reason: input.reason } },
            metadata: { forced: Boolean(input.force), bookingRequestId: input.bookingRequestId },
        }, tx);
        return visit;
    });
}
function doctorFilter(ctx, doctorId) {
    if (!doctorId)
        return {};
    return { doctorId: doctorId === 'me' ? ctx.userId : doctorId };
}
async function getAppointmentsForDay(ctx, opts) {
    const { start, end } = (0, time_1.zonedDayRange)(ctx.timezone, opts.date);
    return ctx.db.visit.findMany({
        where: { AND: [(0, context_1.facilityScope)(ctx), doctorFilter(ctx, opts.doctorId), { date: { gte: start, lt: end } }] },
        include: { patient: patientSummary },
        orderBy: { date: 'asc' },
    });
}
async function getAppointmentsPaginated(ctx, p, opts) {
    const where = {
        AND: [(0, context_1.facilityScope)(ctx), doctorFilter(ctx, opts.doctorId), opts.status ? { status: opts.status } : {}],
    };
    const [data, total] = await Promise.all([
        ctx.db.visit.findMany({ where, ...(0, http_1.paginate)(p), include: { patient: patientSummary }, orderBy: { date: 'desc' } }),
        ctx.db.visit.count({ where }),
    ]);
    return { data, meta: (0, http_1.pageMeta)(p, total) };
}
async function updateStatus(ctx, visitId, to, reason) {
    return ctx.db.$transaction(async (tx) => {
        const visit = await (0, visit_rules_1.loadVisit)(ctx, tx, visitId);
        const from = visit.status;
        if (from === to)
            return tx.visit.findUnique({ where: { id: visitId }, include: { patient: patientSummary } });
        if (!visit_rules_1.TRANSITIONS[from]?.includes(to)) {
            throw new errors_1.ConflictError(`A visit cannot move from "${from}" to "${to}".`, 'INVALID_TRANSITION', {
                allowed: visit_rules_1.TRANSITIONS[from] ?? [],
            });
        }
        const isReopen = from === 'Completed';
        if (to === 'Completed' || isReopen) {
            (0, visit_rules_1.assertAssignedOrAdmin)(ctx, visit, isReopen ? 'reopen this visit' : 'complete this visit');
        }
        else if (ctx.role === 'DOCTOR' && visit.doctorId !== ctx.userId) {
            throw new errors_1.ForbiddenError(`This visit is assigned to ${visit.doctor}.`, 'NOT_ASSIGNED_DOCTOR');
        }
        if (isReopen && (!reason || reason.trim().length < 3)) {
            throw new errors_1.BadRequestError('Give a reason for reopening a completed visit.', 'REASON_REQUIRED');
        }
        if (from === 'Cancelled' && visit.doctorId) {
            // Restoring a cancelled visit must not silently double-book the doctor.
            await (0, doctorAssignment_service_1.checkDoctorAvailability)(ctx, tx, {
                doctorId: visit.doctorId,
                doctorName: visit.doctor,
                facilityId: visit.facilityId,
                start: visit.date,
                durationMinutes: visit.duration,
                excludeVisitId: visit.id,
            });
        }
        const now = new Date();
        const data = { status: to };
        if (to === 'Waiting' && !visit.checkInTime)
            data.checkInTime = now;
        if (to === 'Completed' || to === 'Cancelled')
            data.checkoutTime = now;
        if (isReopen)
            data.checkoutTime = null;
        // Conditional update: fails if someone else changed the status meanwhile.
        const updated = await tx.visit.updateMany({ where: { id: visitId, status: from }, data });
        if (updated.count === 0)
            throw new errors_1.ConflictError('This visit was updated by someone else. Refresh and try again.', 'WRITE_CONFLICT');
        await (0, audit_1.audit)(ctx, {
            action: isReopen ? 'visit.reopen' : 'visit.status',
            entityType: 'Visit',
            entityId: visitId,
            facilityId: visit.facilityId,
            changes: { before: { status: from }, after: { status: to } },
            metadata: reason ? { reason } : undefined,
        }, tx);
        return tx.visit.findUnique({ where: { id: visitId }, include: { patient: patientSummary } });
    });
}
async function reassignDoctor(ctx, visitId, input) {
    return ctx.db.$transaction(async (tx) => {
        const visit = await (0, visit_rules_1.loadVisit)(ctx, tx, visitId);
        if (!['Scheduled', 'Waiting', 'In Consultation'].includes(visit.status)) {
            throw new errors_1.ConflictError(`A ${visit.status.toLowerCase()} visit cannot be reassigned.`, 'NOT_REASSIGNABLE');
        }
        if (ctx.role === 'DOCTOR' && input.doctorId !== ctx.userId) {
            throw new errors_1.ForbiddenError('Doctors can only take a visit over themselves.', 'DOCTOR_SELF_ONLY');
        }
        if (visit.doctorId === input.doctorId) {
            throw new errors_1.BadRequestError('The visit is already assigned to this doctor.', 'NO_CHANGE');
        }
        if (!(0, context_1.canAccessFacility)(ctx, visit.facilityId))
            throw new errors_1.NotFoundError('Visit');
        const doctor = await (0, doctorAssignment_service_1.assertDoctorAssignable)(ctx, tx, input.doctorId, visit.facilityId);
        await (0, doctorAssignment_service_1.checkDoctorAvailability)(ctx, tx, {
            doctorId: doctor.userId,
            doctorName: doctor.name,
            facilityId: visit.facilityId,
            start: visit.date,
            durationMinutes: visit.duration,
            excludeVisitId: visit.id,
            force: input.force,
        });
        const updated = await tx.visit.updateMany({
            where: { id: visitId, status: visit.status, doctorId: visit.doctorId },
            data: { doctorId: doctor.userId, doctor: doctor.name },
        });
        if (updated.count === 0)
            throw new errors_1.ConflictError('This visit was updated by someone else. Refresh and try again.', 'WRITE_CONFLICT');
        await (0, audit_1.audit)(ctx, {
            action: 'visit.reassign',
            entityType: 'Visit',
            entityId: visitId,
            facilityId: visit.facilityId,
            changes: {
                before: { doctorId: visit.doctorId, doctor: visit.doctor },
                after: { doctorId: doctor.userId, doctor: doctor.name },
            },
            metadata: { reason: input.reason, forced: Boolean(input.force) },
        }, tx);
        return tx.visit.findUnique({ where: { id: visitId }, include: { patient: patientSummary } });
    });
}
