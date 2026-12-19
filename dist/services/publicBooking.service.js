"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.GENDERS = void 0;
exports.getPublicClinic = getPublicClinic;
exports.getPublicSlots = getPublicSlots;
exports.createBookingRequest = createBookingRequest;
const prisma_1 = require("../lib/prisma");
const errors_1 = require("../lib/errors");
const mail_1 = require("../lib/mail");
const time_1 = require("../lib/time");
const onlineBooking_service_1 = require("./onlineBooking.service");
/**
 * Public (no login) booking page. This is the ONLY code path that looks a
 * clinic up by slug without a session, so it uses the base client and returns
 * strictly public fields. Patients submit a *request*; staff turn it into an
 * appointment (with a real doctor and slot check) from the inbox.
 *
 * Only branches with online booking switched on are shown or accepted; when a
 * branch has online booking hours, a request must name one of its free slots,
 * and it then holds that slot (see onlineBooking.service) until staff book or
 * dismiss it.
 */
async function clinicBySlug(slug) {
    const org = await prisma_1.prisma.organization.findUnique({
        where: { slug },
        select: {
            id: true,
            name: true,
            address: true,
            slug: true,
            timezone: true,
            emailPatients: true,
            facilities: { select: { id: true, name: true, address: true, phone: true, onlineBooking: true }, orderBy: { createdAt: 'asc' } },
        },
    });
    if (!org)
        throw new errors_1.NotFoundError('Clinic');
    const listed = org.facilities.filter((f) => f.onlineBooking);
    // Clinics that email patients ask for an address: that is how the confirmation (and meeting link) reaches them.
    const emailRequired = org.emailPatients && (0, mail_1.mailAvailableFor)(org.id);
    return { org, listed, bookingOpen: org.facilities.length === 0 || listed.length > 0, emailRequired };
}
const NO_RULES = { slotMinutes: 30, capacity: 1, hours: [], closures: [] };
/** Online booking rules of the listed branches (base client: organizationId always explicit). */
async function loadRules(organizationId, facilityIds, today) {
    const [facilities, hours, closures] = await Promise.all([
        prisma_1.prisma.facility.findMany({
            where: { organizationId, id: { in: facilityIds } },
            select: { id: true, onlineSlotMinutes: true, onlineSlotCapacity: true },
        }),
        prisma_1.prisma.onlineBookingHours.findMany({
            where: { organizationId, facilityId: { in: facilityIds } },
            select: { facilityId: true, dayOfWeek: true, startMinute: true, endMinute: true },
        }),
        prisma_1.prisma.onlineBookingClosure.findMany({
            where: { organizationId, facilityId: { in: facilityIds }, endDate: { gte: today } },
            select: { facilityId: true, startDate: true, endDate: true },
        }),
    ]);
    const rules = new Map();
    for (const f of facilities)
        rules.set(f.id, { slotMinutes: f.onlineSlotMinutes, capacity: f.onlineSlotCapacity, hours: [], closures: [] });
    for (const h of hours)
        rules.get(h.facilityId)?.hours.push(h);
    for (const c of closures)
        rules.get(c.facilityId)?.closures.push(c);
    return rules;
}
/** What already holds time at these branches between two clinic days (base client: organizationId always explicit). */
async function loadBusy(db, organizationId, facilityIds, from, to, timeZone) {
    if (facilityIds.length === 0)
        return (0, onlineBooking_service_1.busyByBranch)({ requests: [], visits: [] }, timeZone);
    const [requests, visits] = await Promise.all([
        db.bookingRequest.findMany({
            where: { organizationId, facilityId: { in: facilityIds }, ...(0, onlineBooking_service_1.holdingRequestWhere)(from, to) },
            select: { facilityId: true, preferredDate: true, preferredTime: true },
        }),
        db.visit.findMany({
            where: { organizationId, facilityId: { in: facilityIds }, ...(0, onlineBooking_service_1.holdingVisitWhere)(from, to, timeZone) },
            select: { facilityId: true, date: true, duration: true },
        }),
    ]);
    return (0, onlineBooking_service_1.busyByBranch)({ requests, visits }, timeZone);
}
/** The branch a public request/slot lookup is about. A hidden branch is treated exactly like an unknown one. */
function resolveBranch(listed, rules, facilityId) {
    if (facilityId) {
        if (!listed.some((f) => f.id === facilityId))
            throw new errors_1.BadRequestError('Unknown branch.', 'UNKNOWN_BRANCH');
        return { facilityId, rules: rules.get(facilityId) ?? NO_RULES };
    }
    // Only one branch on the page: the request belongs to it even if the form did not say so.
    if (listed.length === 1)
        return { facilityId: listed[0].id, rules: rules.get(listed[0].id) ?? NO_RULES };
    if (listed.some((f) => (0, onlineBooking_service_1.hasFixedHours)(rules.get(f.id) ?? NO_RULES))) {
        throw new errors_1.BadRequestError('Please choose a branch.', 'BRANCH_REQUIRED');
    }
    return { facilityId: null, rules: NO_RULES };
}
async function getPublicClinic(slug) {
    const { org, listed, bookingOpen, emailRequired } = await clinicBySlug(slug);
    const now = (0, onlineBooking_service_1.clinicNow)(org.timezone);
    const rules = await loadRules(org.id, listed.map((f) => f.id), now.today);
    const lastDate = (0, time_1.addDays)(now.today, onlineBooking_service_1.MAX_DAYS_AHEAD);
    const withHours = listed.filter((f) => (0, onlineBooking_service_1.hasFixedHours)(rules.get(f.id) ?? NO_RULES)).map((f) => f.id);
    const busy = await loadBusy(prisma_1.prisma, org.id, withHours, now.today, lastDate, org.timezone);
    return {
        name: org.name,
        address: org.address,
        slug: org.slug,
        timezone: org.timezone,
        bookingOpen,
        emailRequired,
        today: now.today,
        lastDate,
        facilities: listed.map((f) => {
            const r = rules.get(f.id) ?? NO_RULES;
            return {
                id: f.id,
                name: f.name,
                address: f.address,
                phone: f.phone,
                booking: {
                    fixedHours: (0, onlineBooking_service_1.hasFixedHours)(r),
                    slotMinutes: r.slotMinutes,
                    /** Days with at least one free slot (fixed hours only). */
                    openDates: (0, onlineBooking_service_1.hasFixedHours)(r) ? (0, onlineBooking_service_1.openDates)(r, now, busy.get(f.id)) : null,
                    /** Days the branch takes no requests. */
                    closed: r.closures.map((c) => ({ startDate: c.startDate, endDate: c.endDate })),
                },
            };
        }),
    };
}
/** Free slots of one branch on one day, as the public page offers them. */
async function getPublicSlots(slug, facilityId, date) {
    const { org, listed, bookingOpen } = await clinicBySlug(slug);
    if (!bookingOpen)
        throw new errors_1.BadRequestError('This clinic is not taking online requests right now. Please call the clinic.', 'BOOKING_CLOSED');
    const now = (0, onlineBooking_service_1.clinicNow)(org.timezone);
    const rules = await loadRules(org.id, listed.map((f) => f.id), now.today);
    const branch = resolveBranch(listed, rules, facilityId);
    if (!branch.facilityId || !(0, onlineBooking_service_1.hasFixedHours)(branch.rules))
        return { date, fixedHours: false, slots: [] };
    const busy = await loadBusy(prisma_1.prisma, org.id, [branch.facilityId], date, date, org.timezone);
    return { date, fixedHours: true, slots: (0, onlineBooking_service_1.slotsOn)(branch.rules, date, now, busy.get(branch.facilityId)?.get(date)) };
}
exports.GENDERS = ['Male', 'Female', 'Other'];
const MAX_OPEN_PER_PHONE = 3;
async function createBookingRequest(slug, input, ip) {
    const { org, listed, bookingOpen, emailRequired } = await clinicBySlug(slug);
    const received = { ok: true, message: 'Request received. The clinic will contact you to confirm a time.' };
    // Bots fill every field; answer exactly like a success so they learn nothing.
    if (input.website)
        return received;
    if (!bookingOpen) {
        throw new errors_1.BadRequestError('This clinic is not taking online requests right now. Please call the clinic.', 'BOOKING_CLOSED');
    }
    if (emailRequired && !input.email) {
        throw new errors_1.BadRequestError('Please enter your email address. Your confirmation is sent there.', 'EMAIL_REQUIRED');
    }
    const now = (0, onlineBooking_service_1.clinicNow)(org.timezone);
    if (input.preferredDate) {
        if (input.preferredDate < now.today)
            throw new errors_1.BadRequestError('Please choose today or a later date.', 'DATE_IN_PAST');
        if (input.preferredDate > (0, time_1.addDays)(now.today, onlineBooking_service_1.MAX_DAYS_AHEAD)) {
            throw new errors_1.BadRequestError(`Bookings open up to ${onlineBooking_service_1.MAX_DAYS_AHEAD} days ahead.`, 'DATE_TOO_FAR');
        }
    }
    const rules = await loadRules(org.id, listed.map((f) => f.id), now.today);
    const branch = resolveBranch(listed, rules, input.facilityId);
    (0, onlineBooking_service_1.assertRequestFits)(branch.rules, input.preferredDate, input.preferredTime, now);
    // A request for a fixed-hours slot holds it, so it is claimed under a lock.
    const slot = branch.facilityId && (0, onlineBooking_service_1.hasFixedHours)(branch.rules) && input.preferredDate && input.preferredTime
        ? { facilityId: branch.facilityId, date: input.preferredDate, time: input.preferredTime }
        : null;
    return prisma_1.prisma.$transaction(async (tx) => {
        // Same phone: one request at a time, so the duplicate and per-phone checks below are exact.
        await tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtext(${`online-phone:${org.id}:${input.phone}`}))`;
        // Same branch-day: concurrent requests (and staff bookings) queue here, so the last place goes to one person only.
        if (slot)
            await tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtext(${(0, onlineBooking_service_1.slotLockKey)(org.id, slot.facilityId, slot.date)}))`;
        const dayAgo = new Date(Date.now() - 24 * 3600 * 1000);
        const open = await tx.bookingRequest.findMany({
            where: { organizationId: org.id, phone: input.phone, status: 'New', createdAt: { gte: dayAgo } },
            select: { preferredDate: true, preferredTime: true },
        });
        // Same person re-submitting the same request: keep one row.
        if (open.some((r) => r.preferredDate === (input.preferredDate ?? null) && r.preferredTime === (input.preferredTime ?? null))) {
            return received;
        }
        if (slot) {
            // The person already holds this very slot (asked earlier): nothing new to hold.
            const own = await tx.bookingRequest.findFirst({
                where: { organizationId: org.id, facilityId: slot.facilityId, phone: input.phone, status: 'New', preferredDate: slot.date, preferredTime: slot.time },
                select: { id: true },
            });
            if (own)
                return received;
        }
        if (open.length >= MAX_OPEN_PER_PHONE) {
            throw new errors_1.BadRequestError('You already have pending requests with this clinic. They will contact you soon.', 'TOO_MANY_REQUESTS');
        }
        if (slot) {
            const busy = await loadBusy(tx, org.id, [slot.facilityId], slot.date, slot.date, org.timezone);
            (0, onlineBooking_service_1.assertSlotFree)(branch.rules, slot.date, slot.time, now, busy.get(slot.facilityId)?.get(slot.date));
        }
        await tx.bookingRequest.create({
            data: {
                organizationId: org.id,
                facilityId: branch.facilityId,
                name: input.name,
                phone: input.phone,
                email: input.email ?? null,
                age: input.age,
                gender: input.gender ?? null,
                preferredDate: input.preferredDate ?? null,
                preferredTime: input.preferredTime ?? null,
                message: input.message ?? null,
                ip: ip ?? null,
            },
        });
        return received;
    });
}
