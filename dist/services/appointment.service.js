"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.assertNotInPast = assertNotInPast;
exports.bookAppointment = bookAppointment;
exports.getAppointmentsForDay = getAppointmentsForDay;
exports.getDoctorDay = getDoctorDay;
exports.getAppointmentsPaginated = getAppointmentsPaginated;
exports.updateStatus = updateStatus;
exports.reassignDoctor = reassignDoctor;
exports.rescheduleAppointment = rescheduleAppointment;
exports.setOnline = setOnline;
const context_1 = require("../auth/context");
const audit_1 = require("../lib/audit");
const errors_1 = require("../lib/errors");
const http_1 = require("../lib/http");
const time_1 = require("../lib/time");
const doctorAssignment_service_1 = require("./doctorAssignment.service");
const onlineBooking_service_1 = require("./onlineBooking.service");
const patientCode_service_1 = require("./patientCode.service");
const patientEmail_service_1 = require("./patientEmail.service");
const visit_rules_1 = require("./visit.rules");
const patientSummary = { select: { id: true, patientCode: true, name: true, age: true, gender: true, phone: true, email: true } };
/** A few minutes' grace so "now" typed at the desk is not treated as the past. */
const PAST_GRACE_MS = 5 * 60_000;
/**
 * Appointments are for today or later. An earlier time today is refused unless the
 * desk confirms it already happened (allowPast); an earlier date is always refused.
 */
function assertNotInPast(ctx, date, start, allowPast) {
    if (date < (0, time_1.todayInZone)(ctx.timezone)) {
        throw new errors_1.BadRequestError('That date has already passed. Pick today or a later date.', 'DATE_IN_PAST');
    }
    if (!allowPast && start.getTime() < Date.now() - PAST_GRACE_MS) {
        throw new errors_1.ConflictError('That time has already passed today.', 'TIME_PASSED', { canConfirm: true });
    }
}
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
    assertNotInPast(ctx, input.date, start, input.allowPast);
    const result = await ctx.db.$transaction(async (tx) => {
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
            // Registered at the branch of this booking: its code goes into the patient ID.
            const code = await (0, patientCode_service_1.allocatePatientCode)(tx, { organizationId: ctx.organizationId, timeZone: ctx.timezone, facilityId });
            const patient = await tx.patient.create({
                data: {
                    organizationId: ctx.organizationId,
                    ...code,
                    name: input.name,
                    phone: input.phone,
                    email: input.email ?? null,
                    age: input.age,
                    gender: input.gender,
                },
            });
            patientId = patient.id;
            await (0, audit_1.audit)(ctx, { action: 'patient.create', entityType: 'Patient', entityId: patient.id, facilityId, metadata: { via: 'booking', patientCode: patient.patientCode } }, tx);
        }
        else {
            if (!input.patientId)
                throw new errors_1.BadRequestError('Select an existing patient.', 'PATIENT_REQUIRED');
            // Scoped client: another clinic's patient id simply is not found.
            const patient = await tx.patient.findFirst({ where: { id: input.patientId, deletedAt: null }, select: { id: true, email: true } });
            if (!patient)
                throw new errors_1.NotFoundError('Patient');
            patientId = patient.id;
            // A new or corrected address typed at the desk is kept on the patient's record.
            if (input.email && input.email !== patient.email) {
                await tx.patient.update({ where: { id: patient.id }, data: { email: input.email } });
                await (0, audit_1.audit)(ctx, { action: 'patient.update', entityType: 'Patient', entityId: patient.id, facilityId, changes: { before: { email: patient.email }, after: { email: input.email } }, metadata: { via: 'booking' } }, tx);
            }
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
        if (input.isOnline) {
            await (0, patientEmail_service_1.assertMeetingLinkFree)(ctx, tx, { doctorId: doctor.userId, start, durationMinutes: input.duration, allowShared: input.allowSharedLink });
        }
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
                isOnline: Boolean(input.isOnline),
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
            changes: { after: { patientId, doctorId: doctor.userId, date: start, duration: input.duration, reason: input.reason, isOnline: Boolean(input.isOnline) } },
            metadata: {
                forced: Boolean(input.force),
                recordedLate: Boolean(input.allowPast),
                bookingRequestId: input.bookingRequestId,
                sharedMeetingLink: Boolean(input.allowSharedLink),
            },
        }, tx);
        const email = input.notifyPatient
            ? await (0, patientEmail_service_1.queueAppointmentEmail)(ctx, tx, visit.id, 'confirmed', { requested: true })
            : { status: 'not-requested' };
        // The patient as saved (an address typed at the desk may have just been added).
        const patient = await tx.patient.findUniqueOrThrow({ where: { id: patientId }, ...patientSummary });
        return { ...visit, patient, email };
    });
    (0, patientEmail_service_1.afterCommit)(result.email);
    return result;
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
/**
 * One Vaidya's day for the booking screen: working hours at the branch, leave, and
 * what is already booked (at every branch, since a Vaidya cannot be in two places).
 * Patients at branches the caller cannot see are shown only as "Busy".
 */
async function getDoctorDay(ctx, opts) {
    const facilityId = resolveFacility(ctx, opts.facilityId);
    const doctor = await ctx.db.organizationMember.findFirst({
        where: { userId: opts.doctorId, status: 'ACTIVE', isClinician: true },
        select: { userId: true, user: { select: { name: true } } },
    });
    if (!doctor)
        throw new errors_1.NotFoundError('Vaidya');
    const { start, end } = (0, time_1.zonedDayRange)(ctx.timezone, opts.date);
    const weekday = (0, time_1.weekdayOf)(opts.date);
    const [schedules, hasAnySchedule, leaves, visits] = await Promise.all([
        ctx.db.doctorSchedule.findMany({
            where: { userId: opts.doctorId, facilityId, dayOfWeek: weekday },
            orderBy: { startMinute: 'asc' },
        }),
        ctx.db.doctorSchedule.count({ where: { userId: opts.doctorId } }),
        ctx.db.doctorLeave.findMany({ where: { userId: opts.doctorId, startAt: { lt: end }, endAt: { gt: start } } }),
        ctx.db.visit.findMany({
            where: {
                doctorId: opts.doctorId,
                status: { not: 'Cancelled' },
                date: { lt: end, gt: new Date(start.getTime() - 12 * 60 * 60 * 1000) },
            },
            select: { id: true, date: true, duration: true, facilityId: true, status: true, patient: { select: { name: true } } },
            orderBy: { date: 'asc' },
        }),
    ]);
    // Minutes from the clinic's midnight, clamped to the day.
    const dayMinutes = (d) => Math.max(0, Math.min(24 * 60, Math.round((d.getTime() - start.getTime()) / 60_000)));
    return {
        date: opts.date,
        doctorName: doctor.user.name,
        // No hours set anywhere means the clinic does not use working hours for this Vaidya: any time is open.
        hasSchedule: hasAnySchedule > 0,
        workingHours: schedules.map((s) => ({ start: s.startMinute, end: s.endMinute })),
        leave: leaves.map((l) => ({ start: dayMinutes(l.startAt), end: dayMinutes(l.endAt), reason: l.reason })),
        booked: visits
            .filter((v) => v.date.getTime() + v.duration * 60_000 > start.getTime())
            .map((v) => {
            const visible = !v.facilityId || (0, context_1.canAccessFacility)(ctx, v.facilityId);
            return {
                id: visible ? v.id : null,
                start: dayMinutes(v.date),
                end: dayMinutes(new Date(v.date.getTime() + v.duration * 60_000)),
                time: (0, time_1.minutesToHHMM)(dayMinutes(v.date)),
                patientName: visible ? v.patient.name : null,
                status: v.status,
                otherBranch: v.facilityId !== facilityId,
            };
        }),
    };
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
    const result = await ctx.db.$transaction(async (tx) => {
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
        if (from === 'Cancelled' && visit.isOnline) {
            await (0, patientEmail_service_1.assertMeetingLinkFree)(ctx, tx, { visitId: visit.id, doctorId: visit.doctorId, start: visit.date, durationMinutes: visit.duration });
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
        const email = to === 'Cancelled'
            ? await (0, patientEmail_service_1.queueAppointmentEmail)(ctx, tx, visitId, 'cancelled')
            : from === 'Cancelled'
                ? await (0, patientEmail_service_1.queueAppointmentEmail)(ctx, tx, visitId, 'restored')
                : undefined;
        const saved = await tx.visit.findUniqueOrThrow({ where: { id: visitId }, include: { patient: patientSummary } });
        return email ? { ...saved, email } : saved;
    });
    (0, patientEmail_service_1.afterCommit)(result.email);
    return result;
}
async function reassignDoctor(ctx, visitId, input) {
    const result = await ctx.db.$transaction(async (tx) => {
        const visit = await (0, visit_rules_1.loadVisit)(ctx, tx, visitId);
        if (!['Scheduled', 'Waiting', 'In Consultation'].includes(visit.status)) {
            throw new errors_1.ConflictError(`A ${visit.status.toLowerCase()} visit cannot be reassigned.`, 'NOT_REASSIGNABLE');
        }
        // A doctor may take any visit over, or hand one of their own visits to a colleague;
        // moving another doctor's visit to a third doctor is for admins and the front desk.
        if (ctx.role === 'DOCTOR' && input.doctorId !== ctx.userId && visit.doctorId !== ctx.userId) {
            throw new errors_1.ForbiddenError('Vaidyas can take a visit over, or hand over their own visits. Ask the front desk to move this one.', 'DOCTOR_SELF_ONLY');
        }
        if (visit.doctorId === input.doctorId) {
            throw new errors_1.BadRequestError('The visit is already assigned to this Vaidya.', 'NO_CHANGE');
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
        if (visit.isOnline) {
            // The new Vaidya may use another meeting room (their own link).
            await (0, patientEmail_service_1.assertMeetingLinkFree)(ctx, tx, {
                visitId: visit.id,
                doctorId: doctor.userId,
                start: visit.date,
                durationMinutes: visit.duration,
                allowShared: input.allowSharedLink,
            });
        }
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
            metadata: { reason: input.reason, forced: Boolean(input.force), sharedMeetingLink: Boolean(input.allowSharedLink) },
        }, tx);
        const email = visit.status === 'Scheduled' ? await (0, patientEmail_service_1.queueAppointmentEmail)(ctx, tx, visitId, 'updated') : undefined;
        const saved = await tx.visit.findUniqueOrThrow({ where: { id: visitId }, include: { patient: patientSummary } });
        return email ? { ...saved, email } : saved;
    });
    (0, patientEmail_service_1.afterCommit)(result.email);
    return result;
}
const pad = (n) => String(n).padStart(2, '0');
/**
 * Moves a scheduled appointment (time, length and/or branch). Same doctor: their
 * leave, hours and other appointments are checked exactly as for a new booking,
 * and the move queues behind online requests for the new branch-day.
 */
async function rescheduleAppointment(ctx, visitId, input) {
    const result = await ctx.db.$transaction(async (tx) => {
        const visit = await (0, visit_rules_1.loadVisit)(ctx, tx, visitId);
        if (visit.status !== 'Scheduled') {
            throw new errors_1.ConflictError(visit.status === 'Waiting'
                ? 'The patient has already checked in. Move the visit back to Scheduled first to change its time.'
                : `A ${visit.status.toLowerCase()} visit cannot be moved.`, 'NOT_RESCHEDULABLE');
        }
        if (ctx.role === 'DOCTOR' && visit.doctorId !== ctx.userId) {
            throw new errors_1.ForbiddenError(`This visit is assigned to ${visit.doctor || 'another Vaidya'}. Only they or the front desk can move it.`, 'NOT_ASSIGNED_DOCTOR');
        }
        const facilityId = input.facilityId ?? visit.facilityId ?? resolveFacility(ctx);
        if (!ctx.accessibleFacilityIds.includes(facilityId))
            throw new errors_1.ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
        if (facilityId !== visit.facilityId) {
            const exists = await tx.facility.findUnique({ where: { id: facilityId }, select: { id: true } });
            if (!exists)
                throw new errors_1.NotFoundError('Branch');
            const records = await tx.prescription.count({ where: { visitId } });
            if (records > 0)
                throw new errors_1.ConflictError('This visit already has a prescription, so its branch cannot change.', 'HAS_RECORDS');
        }
        const start = (0, time_1.zonedToUtc)(input.date, input.time, ctx.timezone);
        // Only a new time is checked: changing just the length of a visit already under way is fine.
        if (start.getTime() !== visit.date.getTime())
            assertNotInPast(ctx, input.date, start, input.allowPast);
        if (start.getTime() === visit.date.getTime() && input.duration === visit.duration && facilityId === visit.facilityId) {
            throw new errors_1.BadRequestError('Nothing changed: the appointment is already at that time.', 'NO_CHANGE');
        }
        if (visit.doctorId) {
            const doctor = await (0, doctorAssignment_service_1.assertDoctorAssignable)(ctx, tx, visit.doctorId, facilityId);
            await (0, doctorAssignment_service_1.checkDoctorAvailability)(ctx, tx, {
                doctorId: doctor.userId,
                doctorName: doctor.name,
                facilityId,
                start,
                durationMinutes: input.duration,
                excludeVisitId: visit.id,
                force: input.force,
            });
        }
        await tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtext(${(0, onlineBooking_service_1.slotLockKey)(ctx.organizationId, facilityId, input.date)}))`;
        if (visit.isOnline) {
            await (0, patientEmail_service_1.assertMeetingLinkFree)(ctx, tx, {
                visitId: visit.id,
                doctorId: visit.doctorId,
                start,
                durationMinutes: input.duration,
                allowShared: input.allowSharedLink,
            });
        }
        const updated = await tx.visit.updateMany({
            where: { id: visitId, status: 'Scheduled', date: visit.date, doctorId: visit.doctorId },
            data: { date: start, duration: input.duration, facilityId },
        });
        if (updated.count === 0)
            throw new errors_1.ConflictError('This visit was updated by someone else. Refresh and try again.', 'WRITE_CONFLICT');
        const was = (0, time_1.zonedParts)(visit.date, ctx.timezone);
        await (0, audit_1.audit)(ctx, {
            action: 'appointment.reschedule',
            entityType: 'Visit',
            entityId: visitId,
            facilityId,
            changes: {
                before: { date: visit.date, local: `${was.year}-${pad(was.month)}-${pad(was.day)} ${pad(was.hour)}:${pad(was.minute)}`, duration: visit.duration, facilityId: visit.facilityId },
                after: { date: start, local: `${input.date} ${input.time}`, duration: input.duration, facilityId },
            },
            metadata: { reason: input.reason, forced: Boolean(input.force), sharedMeetingLink: Boolean(input.allowSharedLink) },
        }, tx);
        const email = await (0, patientEmail_service_1.queueAppointmentEmail)(ctx, tx, visitId, 'rescheduled', { previousStart: visit.date });
        const saved = await tx.visit.findUniqueOrThrow({ where: { id: visitId }, include: { patient: patientSummary } });
        return { ...saved, email };
    });
    (0, patientEmail_service_1.afterCommit)(result.email);
    return result;
}
/** Make a scheduled appointment an online consultation, or in person again. */
async function setOnline(ctx, visitId, input) {
    const result = await ctx.db.$transaction(async (tx) => {
        const visit = await (0, visit_rules_1.loadVisit)(ctx, tx, visitId);
        if (visit.status !== 'Scheduled') {
            throw new errors_1.ConflictError(`A ${visit.status.toLowerCase()} visit cannot be changed to ${input.isOnline ? 'online' : 'in person'}.`, 'NOT_EDITABLE');
        }
        if (ctx.role === 'DOCTOR' && visit.doctorId !== ctx.userId) {
            throw new errors_1.ForbiddenError(`This visit is assigned to ${visit.doctor || 'another Vaidya'}. Only they or the front desk can change it.`, 'NOT_ASSIGNED_DOCTOR');
        }
        if (visit.isOnline === input.isOnline) {
            throw new errors_1.BadRequestError(`This appointment is already ${input.isOnline ? 'online' : 'in person'}.`, 'NO_CHANGE');
        }
        if (input.isOnline) {
            await (0, patientEmail_service_1.assertMeetingLinkFree)(ctx, tx, {
                visitId: visit.id,
                doctorId: visit.doctorId,
                start: visit.date,
                durationMinutes: visit.duration,
                allowShared: input.allowSharedLink,
            });
        }
        const updated = await tx.visit.updateMany({ where: { id: visitId, status: 'Scheduled', isOnline: visit.isOnline }, data: { isOnline: input.isOnline } });
        if (updated.count === 0)
            throw new errors_1.ConflictError('This visit was updated by someone else. Refresh and try again.', 'WRITE_CONFLICT');
        await (0, audit_1.audit)(ctx, {
            action: 'appointment.online',
            entityType: 'Visit',
            entityId: visitId,
            facilityId: visit.facilityId,
            changes: { before: { isOnline: visit.isOnline }, after: { isOnline: input.isOnline } },
            metadata: { sharedMeetingLink: Boolean(input.allowSharedLink) },
        }, tx);
        const email = await (0, patientEmail_service_1.queueAppointmentEmail)(ctx, tx, visitId, 'updated');
        const saved = await tx.visit.findUniqueOrThrow({ where: { id: visitId }, include: { patient: patientSummary } });
        return { ...saved, email };
    });
    (0, patientEmail_service_1.afterCommit)(result.email);
    return result;
}
