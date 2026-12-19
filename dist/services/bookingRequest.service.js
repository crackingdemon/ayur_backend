"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.REQUEST_STATUSES = void 0;
exports.listBookingRequests = listBookingRequests;
exports.setBookingRequestStatus = setBookingRequestStatus;
const context_1 = require("../auth/context");
const audit_1 = require("../lib/audit");
const errors_1 = require("../lib/errors");
const http_1 = require("../lib/http");
exports.REQUEST_STATUSES = ['New', 'Converted', 'Dismissed'];
/** Name (any part, any case) or phone digits. */
function searchFilter(q) {
    const digits = q.replace(/\D/g, '');
    const or = [{ name: { contains: q, mode: 'insensitive' } }];
    if (q.includes('@'))
        or.push({ email: { contains: q.toLowerCase() } });
    if (digits.length >= 3)
        or.push({ phone: { contains: digits } });
    return { OR: or };
}
async function listBookingRequests(ctx, p, status, q) {
    const scope = (0, context_1.facilityScope)(ctx);
    const base = [scope];
    if (q)
        base.push(searchFilter(q));
    const where = { AND: status ? [...base, { status }] : base };
    const [data, total, grouped] = await Promise.all([
        ctx.db.bookingRequest.findMany({
            where,
            ...(0, http_1.paginate)(p),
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
    const counts = Object.fromEntries(exports.REQUEST_STATUSES.map((st) => [st, grouped.find((g) => g.status === st)?._count._all ?? 0]));
    return { data, meta: (0, http_1.pageMeta)(p, total), counts };
}
/** Dismiss a request or bring a dismissed one back. Conversion happens by booking it. */
async function setBookingRequestStatus(ctx, id, status) {
    const request = await ctx.db.bookingRequest.findUnique({ where: { id } });
    if (!request || !(0, context_1.canAccessFacility)(ctx, request.facilityId))
        throw new errors_1.NotFoundError('Booking request');
    if (request.status === status)
        return request;
    if (request.status === 'Converted') {
        throw new errors_1.ConflictError('This request was already booked as an appointment.', 'REQUEST_ALREADY_HANDLED');
    }
    return ctx.db.$transaction(async (tx) => {
        const updated = await tx.bookingRequest.updateMany({ where: { id, status: request.status }, data: { status } });
        if (updated.count === 0)
            throw new errors_1.ConflictError('This request was changed by someone else.', 'WRITE_CONFLICT');
        await (0, audit_1.audit)(ctx, {
            action: 'booking-request.status',
            entityType: 'BookingRequest',
            entityId: id,
            facilityId: request.facilityId,
            changes: { before: { status: request.status }, after: { status } },
        }, tx);
        return tx.bookingRequest.findUnique({ where: { id } });
    });
}
