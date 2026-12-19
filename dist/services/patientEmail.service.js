"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.effectiveMeetingLink = effectiveMeetingLink;
exports.queueAppointmentEmail = queueAppointmentEmail;
exports.afterCommit = afterCommit;
exports.assertMeetingLinkFree = assertMeetingLinkFree;
exports.listVisitEmails = listVisitEmails;
exports.resendVisitEmail = resendVisitEmail;
exports.getEmailSettings = getEmailSettings;
exports.updateEmailSettings = updateEmailSettings;
exports.sendTestEmail = sendTestEmail;
exports.listRecentEmails = listRecentEmails;
const audit_1 = require("../lib/audit");
const errors_1 = require("../lib/errors");
const mail_1 = require("../lib/mail");
const emailContent_1 = require("./emailContent");
const mailWorker_1 = require("./mailWorker");
const visit_rules_1 = require("./visit.rules");
/** The clinic's own row, read through the caller's membership (Organization is not clinic-scoped). */
async function clinicEmail(ctx, db) {
    const member = await db.organizationMember.findUnique({
        where: { userId_organizationId: { userId: ctx.userId, organizationId: ctx.organizationId } },
        select: { organization: { select: { name: true, emailPatients: true, meetingLink: true } } },
    });
    if (!member)
        throw new errors_1.NotFoundError('Clinic');
    return member.organization;
}
/** The video room of a Vaidya's online consultations: their own, else the clinic's. */
function effectiveMeetingLink(doctorLink, clinicLink) {
    return doctorLink || clinicLink || null;
}
async function queueAppointmentEmail(ctx, tx, visitId, kind, opts = {}) {
    if (!(0, mail_1.mailAvailableFor)(ctx.organizationId))
        return { status: 'unavailable' };
    const clinic = await clinicEmail(ctx, tx);
    if (!clinic.emailPatients)
        return { status: 'off' };
    const visit = await tx.visit.findUnique({
        where: { id: visitId },
        select: {
            id: true,
            date: true,
            duration: true,
            doctor: true,
            isOnline: true,
            patient: { select: { name: true, patientCode: true, email: true } },
            facility: { select: { name: true, address: true, phone: true } },
            doctorMember: { select: { meetingLink: true } },
        },
    });
    if (!visit)
        throw new errors_1.NotFoundError('Visit');
    const to = visit.patient.email?.trim().toLowerCase();
    if (!to)
        return { status: 'no-email' };
    const earlier = await tx.emailOutbox.count({ where: { visitId } });
    if (!opts.requested && earlier === 0)
        return { status: 'not-requested' };
    const end = new Date(visit.date.getTime() + visit.duration * 60_000);
    if (end.getTime() <= Date.now())
        return { status: 'past' };
    // A newer email about the same appointment replaces one that has not gone out yet.
    await tx.emailOutbox.updateMany({ where: { visitId, status: 'Pending' }, data: { status: 'Superseded' } });
    const settings = (0, mail_1.mailSettings)();
    const content = (0, emailContent_1.renderAppointmentEmail)({
        kind,
        clinicName: clinic.name,
        branch: visit.facility,
        patient: { name: visit.patient.name, patientCode: visit.patient.patientCode },
        doctorName: visit.doctor,
        start: visit.date,
        durationMinutes: visit.duration,
        timeZone: ctx.timezone,
        isOnline: visit.isOnline,
        meetingLink: effectiveMeetingLink(visit.doctorMember?.meetingLink, clinic.meetingLink),
        replyTo: settings.replyTo ?? null,
        previousStart: opts.previousStart,
        visitId,
        sequence: earlier,
    });
    const row = await tx.emailOutbox.create({
        data: {
            organizationId: ctx.organizationId,
            visitId,
            kind: `appointment.${kind}`,
            toEmail: to,
            toName: visit.patient.name,
            cc: settings.cc.filter((c) => c !== to),
            replyTo: settings.replyTo ?? null,
            fromName: settings.fromName ?? clinic.name,
            subject: content.subject,
            html: content.html,
            text: content.text,
            ics: content.ics,
            nextAttemptAt: new Date(),
            expiresAt: end,
            createdById: ctx.userId,
        },
        select: { id: true },
    });
    return { status: 'queued', id: row.id, to };
}
/** Sends after the caller's transaction has committed. */
function afterCommit(outcome) {
    if (outcome?.status === 'queued')
        (0, mailWorker_1.kickMailWorker)();
}
/**
 * Online consultations of one clinic share its meeting link (unless a Vaidya has their own),
 * so two of them on the same link must not overlap. Bookings that take a link queue on one
 * lock per clinic, so two desks cannot take the same room for the same time.
 */
async function assertMeetingLinkFree(ctx, tx, input) {
    if (input.allowShared)
        return;
    const clinic = await clinicEmail(ctx, tx);
    const doctor = input.doctorId
        ? await tx.organizationMember.findUnique({
            where: { userId_organizationId: { userId: input.doctorId, organizationId: ctx.organizationId } },
            select: { meetingLink: true },
        })
        : null;
    const link = effectiveMeetingLink(doctor?.meetingLink, clinic.meetingLink);
    if (!link)
        return;
    await tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtext(${`meeting-link:${ctx.organizationId}`}))`;
    const start = input.start.getTime();
    const end = start + input.durationMinutes * 60_000;
    const nearby = await tx.visit.findMany({
        where: {
            isOnline: true,
            status: { not: 'Cancelled' },
            ...(input.visitId ? { id: { not: input.visitId } } : {}),
            date: { lt: new Date(end), gt: new Date(start - 24 * 3_600_000) },
        },
        select: { id: true, date: true, duration: true, doctor: true, doctorMember: { select: { meetingLink: true } } },
        orderBy: { date: 'asc' },
    });
    const clashes = nearby.filter((v) => v.date.getTime() + v.duration * 60_000 > start && effectiveMeetingLink(v.doctorMember?.meetingLink, clinic.meetingLink) === link);
    if (clashes.length === 0)
        return;
    const first = clashes[0];
    const firstEnd = new Date(first.date.getTime() + first.duration * 60_000);
    throw new errors_1.ConflictError(`The meeting link is already taken then: ${first.doctor} has an online consultation ${(0, emailContent_1.clockTime)(first.date, ctx.timezone)}–${(0, emailContent_1.clockTime)(firstEnd, ctx.timezone)}. ` +
        'Pick another time, or give each Vaidya their own meeting link (Settings → Staff).', 'MEETING_LINK_BUSY', {
        canConfirm: true,
        conflicts: clashes.map((c) => ({ id: c.id, date: c.date, duration: c.duration, doctor: c.doctor })),
    });
}
// ── Appointment email history and resend ─────────────────────────────────────
const historySelect = {
    id: true,
    kind: true,
    toEmail: true,
    cc: true,
    subject: true,
    status: true,
    attempts: true,
    lastError: true,
    createdAt: true,
    sentAt: true,
};
async function listVisitEmails(ctx, visitId) {
    await (0, visit_rules_1.loadVisit)(ctx, ctx.db, visitId);
    return ctx.db.emailOutbox.findMany({ where: { visitId }, orderBy: { createdAt: 'desc' }, take: 50, select: historySelect });
}
const NOT_QUEUED = {
    unavailable: ['Email is not set up for this clinic.', 'EMAIL_UNAVAILABLE'],
    off: ['Patient emails are switched off. Turn them on in Settings → Patient emails.', 'EMAIL_OFF'],
    'no-email': ['This patient has no email address. Add it on their profile first.', 'PATIENT_NO_EMAIL'],
    'not-requested': ['Nothing to send.', 'EMAIL_NOT_REQUESTED'],
    past: ['This appointment is already over.', 'APPOINTMENT_OVER'],
};
/** Send the patient the current details again (or the cancellation, for a cancelled one). */
async function resendVisitEmail(ctx, visitId) {
    const outcome = await ctx.db.$transaction(async (tx) => {
        const visit = await (0, visit_rules_1.loadVisit)(ctx, tx, visitId);
        if (visit.status === 'Completed')
            throw new errors_1.BadRequestError('This visit is already completed.', 'APPOINTMENT_OVER');
        const kind = visit.status === 'Cancelled' ? 'cancelled' : 'confirmed';
        const result = await queueAppointmentEmail(ctx, tx, visitId, kind, { requested: true });
        if (result.status !== 'queued') {
            const [msg, code] = NOT_QUEUED[result.status];
            throw new errors_1.BadRequestError(msg, code);
        }
        await (0, audit_1.audit)(ctx, { action: 'appointment.email', entityType: 'Visit', entityId: visitId, facilityId: visit.facilityId, metadata: { kind, to: result.to } }, tx);
        return result;
    });
    afterCommit(outcome);
    return outcome;
}
// ── Clinic settings ──────────────────────────────────────────────────────────
async function getEmailSettings(ctx) {
    const clinic = await clinicEmail(ctx, ctx.db);
    const available = (0, mail_1.mailAvailableFor)(ctx.organizationId);
    const s = (0, mail_1.mailSettings)();
    return {
        /** The server can email this clinic's patients. */
        available,
        /** Patient emails are on (available and switched on). */
        enabled: available && clinic.emailPatients,
        switchedOn: clinic.emailPatients,
        meetingLink: clinic.meetingLink,
        sender: available && s.from ? { address: s.from, name: s.fromName ?? clinic.name } : null,
        replyTo: available ? s.replyTo ?? null : null,
        cc: available ? s.cc : [],
    };
}
async function updateEmailSettings(ctx, data) {
    if (data.emailPatients && !(0, mail_1.mailAvailableFor)(ctx.organizationId)) {
        throw new errors_1.BadRequestError('Email is not set up for this clinic on the server.', 'EMAIL_UNAVAILABLE');
    }
    await ctx.db.$transaction(async (tx) => {
        const before = await clinicEmail(ctx, tx);
        // Through the member relation, so the write is pinned to this clinic.
        await tx.organizationMember.update({
            where: { userId_organizationId: { userId: ctx.userId, organizationId: ctx.organizationId } },
            data: { organization: { update: data } },
        });
        await (0, audit_1.audit)(ctx, {
            action: 'organization.patient-emails',
            entityType: 'Organization',
            entityId: ctx.organizationId,
            changes: (0, audit_1.diffFields)(before, data, ['emailPatients', 'meetingLink']),
        }, tx);
    });
    return getEmailSettings(ctx);
}
const TESTS_PER_HOUR = 10;
/** Sends a test email now and reports what happened. */
async function sendTestEmail(ctx, to) {
    if (!(0, mail_1.mailAvailableFor)(ctx.organizationId))
        throw new errors_1.BadRequestError('Email is not set up for this clinic on the server.', 'EMAIL_UNAVAILABLE');
    const user = await ctx.db.organizationMember.findUnique({
        where: { userId_organizationId: { userId: ctx.userId, organizationId: ctx.organizationId } },
        select: { user: { select: { email: true } } },
    });
    const address = (to ?? user?.user.email ?? '').trim().toLowerCase();
    if (!address)
        throw new errors_1.BadRequestError('Enter an address to send the test to.', 'EMAIL_REQUIRED');
    const lastHour = await ctx.db.emailOutbox.count({ where: { kind: 'test', createdAt: { gte: new Date(Date.now() - 3_600_000) } } });
    if (lastHour >= TESTS_PER_HOUR) {
        throw new errors_1.BadRequestError(`At most ${TESTS_PER_HOUR} test emails an hour. Please try again later.`, 'TOO_MANY_TEST_EMAILS');
    }
    const clinic = await clinicEmail(ctx, ctx.db);
    const s = (0, mail_1.mailSettings)();
    const content = (0, emailContent_1.renderTestEmail)({ clinicName: clinic.name, sentBy: ctx.userName, meetingLink: clinic.meetingLink, timeZone: ctx.timezone });
    const row = await ctx.db.$transaction(async (tx) => {
        const created = await tx.emailOutbox.create({
            data: {
                organizationId: ctx.organizationId,
                kind: 'test',
                toEmail: address,
                cc: s.cc.filter((c) => c !== address),
                replyTo: s.replyTo ?? null,
                fromName: s.fromName ?? clinic.name,
                subject: content.subject,
                html: content.html,
                text: content.text,
                ics: content.ics,
                nextAttemptAt: new Date(),
                createdById: ctx.userId,
            },
            select: { id: true },
        });
        await (0, audit_1.audit)(ctx, { action: 'organization.test-email', entityType: 'Organization', entityId: ctx.organizationId, metadata: { to: address } }, tx);
        return created;
    });
    const result = await (0, mailWorker_1.sendQueuedNow)(row.id);
    return { id: result.id, to: result.toEmail, cc: result.cc, status: result.status, error: result.lastError };
}
/** The clinic's recent patient emails, newest first (Settings). */
async function listRecentEmails(ctx, limit = 30) {
    return ctx.db.emailOutbox.findMany({
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: {
            ...historySelect,
            visitId: true,
            visit: { select: { date: true, patient: { select: { name: true, patientCode: true } } } },
        },
    });
}
