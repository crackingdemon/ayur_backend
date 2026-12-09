"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.assertDoctorAssignable = assertDoctorAssignable;
exports.checkDoctorAvailability = checkDoctorAvailability;
const errors_1 = require("../lib/errors");
const time_1 = require("../lib/time");
/**
 * The single place that decides whether a doctor can take a slot.
 *
 * Hard rules (never overridable):
 *   - doctor is a member of THIS clinic, ACTIVE, and a clinician
 *   - doctor works at the branch (has branch access, or is a clinic ADMIN)
 *   - doctor is not on leave
 * Soft rules (409 unless the user confirms with force=true, e.g. walk-in overbooking):
 *   - slot is inside the doctor's working hours (if any hours are configured)
 *   - slot does not overlap another non-cancelled visit of the same doctor
 *
 * A per-doctor transaction-scoped advisory lock serialises bookings, so two
 * receptionists booking the same doctor at the same moment cannot both pass
 * the overlap check.
 */
async function assertDoctorAssignable(ctx, tx, doctorId, facilityId) {
    const member = await tx.organizationMember.findUnique({
        where: { userId_organizationId: { userId: doctorId, organizationId: ctx.organizationId } },
        include: { user: { select: { name: true } } },
    });
    if (!member)
        throw new errors_1.BadRequestError('The selected doctor is not part of this clinic.', 'DOCTOR_NOT_IN_CLINIC');
    if (member.status !== 'ACTIVE') {
        throw new errors_1.BadRequestError(`${member.user.name} is not active in this clinic.`, 'DOCTOR_INACTIVE');
    }
    if (!member.isClinician) {
        throw new errors_1.BadRequestError(`${member.user.name} is not set up as a clinician.`, 'NOT_CLINICIAN');
    }
    if (facilityId && member.role !== 'ADMIN') {
        const access = await tx.userFacilityAccess.findUnique({
            where: { userId_facilityId: { userId: doctorId, facilityId } },
        });
        if (!access) {
            const facility = await tx.facility.findUnique({ where: { id: facilityId }, select: { name: true } });
            throw new errors_1.BadRequestError(`${member.user.name} does not work at ${facility?.name ?? 'this branch'}.`, 'DOCTOR_NOT_AT_BRANCH');
        }
    }
    return { userId: member.userId, name: member.user.name, role: member.role };
}
const MAX_DURATION_MS = 12 * 60 * 60 * 1000;
async function checkDoctorAvailability(ctx, tx, input) {
    // Serialise all bookings for this doctor until the transaction ends.
    const lockKey = `${ctx.organizationId}:${input.doctorId}`;
    await tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
    const start = input.start;
    const end = new Date(start.getTime() + input.durationMinutes * 60_000);
    const leave = await tx.doctorLeave.findFirst({
        where: { userId: input.doctorId, startAt: { lt: end }, endAt: { gt: start } },
    });
    if (leave) {
        throw new errors_1.ConflictError(`${input.doctorName} is on leave at that time.`, 'DOCTOR_ON_LEAVE', {
            leave: { startAt: leave.startAt, endAt: leave.endAt, reason: leave.reason },
        });
    }
    if (input.force)
        return;
    const schedules = await tx.doctorSchedule.findMany({ where: { userId: input.doctorId } });
    if (schedules.length > 0) {
        const local = (0, time_1.zonedParts)(start, ctx.timezone);
        const startMin = local.hour * 60 + local.minute;
        const endMin = startMin + input.durationMinutes;
        const today = schedules.filter((s) => s.facilityId === input.facilityId && s.dayOfWeek === local.weekday);
        const fits = today.some((s) => s.startMinute <= startMin && endMin <= s.endMinute);
        if (!fits) {
            throw new errors_1.ConflictError(`This time is outside ${input.doctorName}'s working hours at this branch.`, 'OUTSIDE_SCHEDULE', {
                workingHours: today.map((s) => ({ start: (0, time_1.minutesToHHMM)(s.startMinute), end: (0, time_1.minutesToHHMM)(s.endMinute) })),
                canForce: true,
            });
        }
    }
    const candidates = await tx.visit.findMany({
        where: {
            doctorId: input.doctorId,
            status: { not: 'Cancelled' },
            date: { lt: end, gt: new Date(start.getTime() - MAX_DURATION_MS) },
            ...(input.excludeVisitId ? { id: { not: input.excludeVisitId } } : {}),
        },
        select: { id: true, date: true, duration: true, patient: { select: { name: true } } },
    });
    const overlapping = candidates.filter((v) => v.date.getTime() + v.duration * 60_000 > start.getTime());
    if (overlapping.length > 0) {
        throw new errors_1.ConflictError(`${input.doctorName} already has an appointment at that time.`, 'DOCTOR_SLOT_CONFLICT', {
            conflicts: overlapping.map((v) => ({ id: v.id, date: v.date, duration: v.duration, patientName: v.patient.name })),
            canForce: true,
        });
    }
}
