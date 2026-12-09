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
async function listBookingRequests(ctx, p, status) {
    const and = [(0, context_1.facilityScope)(ctx)];
    if (status)
        and.push({ status });
    const where = { AND: and };
    const [data, total] = await Promise.all([
        ctx.db.bookingRequest.findMany({
            where,
            ...(0, http_1.paginate)(p),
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
    return { data, meta: (0, http_1.pageMeta)(p, total) };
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
