"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TRANSITIONS = exports.VISIT_STATUSES = void 0;
exports.assertAssignedOrAdmin = assertAssignedOrAdmin;
exports.assertClinicallyWritable = assertClinicallyWritable;
exports.loadVisit = loadVisit;
const context_1 = require("../auth/context");
const errors_1 = require("../lib/errors");
exports.VISIT_STATUSES = ['Scheduled', 'Waiting', 'In Consultation', 'Completed', 'Cancelled'];
/**
 * Allowed status changes. Completed → In Consultation is a "reopen" (needs a
 * reason, audited). Cancelled → Scheduled is a "restore" (slot re-checked).
 */
exports.TRANSITIONS = {
    Scheduled: ['Waiting', 'In Consultation', 'Cancelled'],
    Waiting: ['Scheduled', 'In Consultation', 'Cancelled'],
    'In Consultation': ['Waiting', 'Completed'],
    Completed: ['In Consultation'],
    Cancelled: ['Scheduled'],
};
/** Only the assigned doctor (or an ADMIN) may do clinical work on a visit. */
function assertAssignedOrAdmin(ctx, visit, action = 'do this') {
    if (ctx.role === 'ADMIN')
        return;
    if (!visit.doctorId || visit.doctorId !== ctx.userId) {
        throw new errors_1.ForbiddenError(`This visit is assigned to ${visit.doctor || 'another doctor'}. Only the assigned doctor or an admin can ${action}. Take the visit over first.`, 'NOT_ASSIGNED_DOCTOR');
    }
}
/** Clinical records are frozen once a visit is completed or cancelled. */
function assertClinicallyWritable(visit) {
    if (visit.status === 'Completed') {
        throw new errors_1.ConflictError('This visit is completed and its record is locked. Reopen the visit to make changes.', 'VISIT_LOCKED');
    }
    if (visit.status === 'Cancelled') {
        throw new errors_1.ConflictError('This visit was cancelled; clinical notes cannot be added to it.', 'VISIT_CANCELLED');
    }
}
/**
 * Loads a visit of THIS clinic that the caller's branch access allows.
 * Wrong clinic, wrong branch or wrong patient all look like "not found", so the
 * response never reveals that the id exists elsewhere.
 */
async function loadVisit(ctx, db, visitId, patientId) {
    const visit = await db.visit.findUnique({ where: { id: visitId } });
    if (!visit || (patientId && visit.patientId !== patientId) || !(0, context_1.canAccessFacility)(ctx, visit.facilityId)) {
        throw new errors_1.NotFoundError('Visit');
    }
    return visit;
}
