"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getPublicClinic = getPublicClinic;
exports.createBookingRequest = createBookingRequest;
const prisma_1 = require("../lib/prisma");
const errors_1 = require("../lib/errors");
const time_1 = require("../lib/time");
/**
 * Public (no login) booking page. This is the ONLY code path that looks a
 * clinic up by slug without a session, so it uses the base client and returns
 * strictly public fields. Patients submit a *request*; staff turn it into an
 * appointment (with a real doctor and slot check) from the inbox.
 */
async function getPublicClinic(slug) {
    const org = await prisma_1.prisma.organization.findUnique({
        where: { slug },
        select: {
            name: true,
            address: true,
            slug: true,
            timezone: true,
            facilities: { select: { id: true, name: true, address: true, phone: true }, orderBy: { createdAt: 'asc' } },
        },
    });
    if (!org)
        throw new errors_1.NotFoundError('Clinic');
    return { ...org, today: (0, time_1.todayInZone)(org.timezone) };
}
const MAX_DAYS_AHEAD = 180;
const MAX_OPEN_PER_PHONE = 3;
async function createBookingRequest(slug, input, ip) {
    const org = await prisma_1.prisma.organization.findUnique({ where: { slug }, select: { id: true, timezone: true } });
    if (!org)
        throw new errors_1.NotFoundError('Clinic');
    const received = { ok: true, message: 'Request received. The clinic will contact you to confirm a time.' };
    // Bots fill every field; answer exactly like a success so they learn nothing.
    if (input.website)
        return received;
    if (input.preferredDate) {
        const today = (0, time_1.todayInZone)(org.timezone);
        if (input.preferredDate < today)
            throw new errors_1.BadRequestError('Please choose today or a later date.', 'DATE_IN_PAST');
        if (input.preferredDate > (0, time_1.addDays)(today, MAX_DAYS_AHEAD)) {
            throw new errors_1.BadRequestError(`Bookings open up to ${MAX_DAYS_AHEAD} days ahead.`, 'DATE_TOO_FAR');
        }
    }
    if (input.facilityId) {
        const facility = await prisma_1.prisma.facility.findFirst({ where: { id: input.facilityId, organizationId: org.id }, select: { id: true } });
        if (!facility)
            throw new errors_1.BadRequestError('Unknown branch.', 'UNKNOWN_BRANCH');
    }
    const dayAgo = new Date(Date.now() - 24 * 3600 * 1000);
    const open = await prisma_1.prisma.bookingRequest.findMany({
        where: { organizationId: org.id, phone: input.phone, status: 'New', createdAt: { gte: dayAgo } },
        select: { preferredDate: true, preferredTime: true },
    });
    // Same person re-submitting the same request: keep one row.
    if (open.some((r) => r.preferredDate === (input.preferredDate ?? null) && r.preferredTime === (input.preferredTime ?? null))) {
        return received;
    }
    if (open.length >= MAX_OPEN_PER_PHONE) {
        throw new errors_1.BadRequestError('You already have pending requests with this clinic. They will contact you soon.', 'TOO_MANY_REQUESTS');
    }
    await prisma_1.prisma.bookingRequest.create({
        data: {
            organizationId: org.id,
            facilityId: input.facilityId ?? null,
            name: input.name,
            phone: input.phone,
            preferredDate: input.preferredDate ?? null,
            preferredTime: input.preferredTime ?? null,
            message: input.message ?? null,
            ip: ip ?? null,
        },
    });
    return received;
}
