import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/context';
import { canAccessFacility, facilityScope } from '../auth/context';
import { audit } from '../lib/audit';
import { ConflictError, NotFoundError } from '../lib/errors';
import { pageMeta, paginate, type Pagination } from '../lib/http';

export const REQUEST_STATUSES = ['New', 'Converted', 'Dismissed'] as const;

export async function listBookingRequests(ctx: RequestContext, p: Pagination, status?: string) {
  const and: Prisma.BookingRequestWhereInput[] = [facilityScope(ctx) as Prisma.BookingRequestWhereInput];
  if (status) and.push({ status });
  const where: Prisma.BookingRequestWhereInput = { AND: and };
  const [data, total] = await Promise.all([
    ctx.db.bookingRequest.findMany({
      where,
      ...paginate(p),
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        facilityId: true,
        name: true,
        phone: true,
        preferredDate: true,
        preferredTime: true,
        message: true,
        status: true,
        visitId: true,
        createdAt: true,
        facility: { select: { id: true, name: true } },
        visit: { select: { id: true, date: true, doctor: true, status: true } },
      },
    }),
    ctx.db.bookingRequest.count({ where }),
  ]);
  return { data, meta: pageMeta(p, total) };
}

/** Dismiss a request or bring a dismissed one back. Conversion happens by booking it. */
export async function setBookingRequestStatus(ctx: RequestContext, id: string, status: 'New' | 'Dismissed') {
  const request = await ctx.db.bookingRequest.findUnique({ where: { id } });
  if (!request || !canAccessFacility(ctx, request.facilityId)) throw new NotFoundError('Booking request');
  if (request.status === status) return request;
  if (request.status === 'Converted') {
    throw new ConflictError('This request was already booked as an appointment.', 'REQUEST_ALREADY_HANDLED');
  }
  return ctx.db.$transaction(async (tx) => {
    const updated = await tx.bookingRequest.updateMany({ where: { id, status: request.status }, data: { status } });
    if (updated.count === 0) throw new ConflictError('This request was changed by someone else.', 'WRITE_CONFLICT');
    await audit(
      ctx,
      {
        action: 'booking-request.status',
        entityType: 'BookingRequest',
        entityId: id,
        facilityId: request.facilityId,
        changes: { before: { status: request.status }, after: { status } },
      },
      tx,
    );
    return tx.bookingRequest.findUnique({ where: { id } });
  });
}
