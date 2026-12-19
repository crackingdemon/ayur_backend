import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/context';
import { canAccessFacility, facilityScope } from '../auth/context';
import { audit } from '../lib/audit';
import { ConflictError, NotFoundError } from '../lib/errors';
import { pageMeta, paginate, type Pagination } from '../lib/http';

export const REQUEST_STATUSES = ['New', 'Converted', 'Dismissed'] as const;

/** Name (any part, any case) or phone digits. */
function searchFilter(q: string): Prisma.BookingRequestWhereInput {
  const digits = q.replace(/\D/g, '');
  const or: Prisma.BookingRequestWhereInput[] = [{ name: { contains: q, mode: 'insensitive' } }];
  if (q.includes('@')) or.push({ email: { contains: q.toLowerCase() } });
  if (digits.length >= 3) or.push({ phone: { contains: digits } });
  return { OR: or };
}

export async function listBookingRequests(ctx: RequestContext, p: Pagination, status?: string, q?: string) {
  const scope = facilityScope(ctx) as Prisma.BookingRequestWhereInput;
  const base: Prisma.BookingRequestWhereInput[] = [scope];
  if (q) base.push(searchFilter(q));
  const where: Prisma.BookingRequestWhereInput = { AND: status ? [...base, { status }] : base };
  const [data, total, grouped] = await Promise.all([
    ctx.db.bookingRequest.findMany({
      where,
      ...paginate(p),
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        facilityId: true,
        name: true,
        phone: true,
        email: true,
        age: true,
        gender: true,
        preferredDate: true,
        preferredTime: true,
        message: true,
        status: true,
        visitId: true,
        createdAt: true,
        facility: { select: { id: true, name: true, onlineSlotMinutes: true } },
        visit: { select: { id: true, date: true, doctor: true, status: true } },
      },
    }),
    ctx.db.bookingRequest.count({ where }),
    ctx.db.bookingRequest.groupBy({ by: ['status'], where: { AND: base }, _count: { _all: true } }),
  ]);
  const counts = Object.fromEntries(REQUEST_STATUSES.map((st) => [st, grouped.find((g) => g.status === st)?._count._all ?? 0]));
  return { data, meta: pageMeta(p, total), counts };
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
