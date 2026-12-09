import type { RequestContext } from '../auth/context';
import { canAccessFacility } from '../auth/context';
import type { TenantTx } from '../lib/tenantDb';
import { ConflictError, ForbiddenError, NotFoundError } from '../lib/errors';

export const VISIT_STATUSES = ['Scheduled', 'Waiting', 'In Consultation', 'Completed', 'Cancelled'] as const;
export type VisitStatus = (typeof VISIT_STATUSES)[number];

/**
 * Allowed status changes. Completed → In Consultation is a "reopen" (needs a
 * reason, audited). Cancelled → Scheduled is a "restore" (slot re-checked).
 */
export const TRANSITIONS: Record<VisitStatus, readonly VisitStatus[]> = {
  Scheduled: ['Waiting', 'In Consultation', 'Cancelled'],
  Waiting: ['Scheduled', 'In Consultation', 'Cancelled'],
  'In Consultation': ['Waiting', 'Completed'],
  Completed: ['In Consultation'],
  Cancelled: ['Scheduled'],
};

export interface VisitLike {
  id: string;
  status: string;
  doctorId: string | null;
  doctor: string;
  facilityId: string | null;
  patientId: string;
}

/** Only the assigned doctor (or an ADMIN) may do clinical work on a visit. */
export function assertAssignedOrAdmin(ctx: RequestContext, visit: VisitLike, action = 'do this'): void {
  if (ctx.role === 'ADMIN') return;
  if (!visit.doctorId || visit.doctorId !== ctx.userId) {
    throw new ForbiddenError(
      `This visit is assigned to ${visit.doctor || 'another doctor'}. Only the assigned doctor or an admin can ${action}. Take the visit over first.`,
      'NOT_ASSIGNED_DOCTOR',
    );
  }
}

/** Clinical records are frozen once a visit is completed or cancelled. */
export function assertClinicallyWritable(visit: VisitLike): void {
  if (visit.status === 'Completed') {
    throw new ConflictError('This visit is completed and its record is locked. Reopen the visit to make changes.', 'VISIT_LOCKED');
  }
  if (visit.status === 'Cancelled') {
    throw new ConflictError('This visit was cancelled; clinical notes cannot be added to it.', 'VISIT_CANCELLED');
  }
}

/**
 * Loads a visit of THIS clinic that the caller's branch access allows.
 * Wrong clinic, wrong branch or wrong patient all look like "not found", so the
 * response never reveals that the id exists elsewhere.
 */
export async function loadVisit(ctx: RequestContext, db: TenantTx, visitId: string, patientId?: string) {
  const visit = await db.visit.findUnique({ where: { id: visitId } });
  if (!visit || (patientId && visit.patientId !== patientId) || !canAccessFacility(ctx, visit.facilityId)) {
    throw new NotFoundError('Visit');
  }
  return visit;
}
