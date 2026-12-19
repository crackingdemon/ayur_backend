"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getTreatment = exports.getPackage = exports.treatmentLock = exports.lock = exports.dateOnly = exports.MAX_SESSIONS_PER_DAY = exports.MAX_DAYS = exports.TREATMENT_STATUSES = exports.DAY_STATUSES = void 0;
exports.resolveSessions = resolveSessions;
exports.listPackages = listPackages;
exports.createPackage = createPackage;
exports.updatePackage = updatePackage;
exports.setPackageActive = setPackageActive;
exports.listTreatments = listTreatments;
exports.loadTreatment = loadTreatment;
exports.createTreatment = createTreatment;
exports.createTreatmentInTx = createTreatmentInTx;
exports.syncDayStatus = syncDayStatus;
exports.updateDay = updateDay;
exports.updateDayPlan = updateDayPlan;
exports.addDay = addDay;
exports.setTreatmentStatus = setTreatmentStatus;
exports.setPrice = setPrice;
exports.billTreatment = billTreatment;
const context_1 = require("../auth/context");
const audit_1 = require("../lib/audit");
const errors_1 = require("../lib/errors");
const money_1 = require("../lib/money");
const time_1 = require("../lib/time");
const billing_service_1 = require("./billing.service");
const visit_rules_1 = require("./visit.rules");
/**
 * Panchakarma: treatment packages (the clinic's price list of courses, e.g.
 * "7-day Detox") and the treatments prescribed to patients.
 *
 * A treatment's life:  Planned ──start──▶ Active ──▶ Completed
 *                         └──────────┴──────────▶ Cancelled
 * Days can only be ticked while Active. Name, days, plan and price are copied
 * from the package when prescribed, so editing a package never changes a
 * patient's course. A treatment has at most one open (unpaid or paid) invoice;
 * the database enforces that too (partial unique index).
 *
 * Every change to one treatment takes a per-treatment advisory lock, so two
 * people ticking, extending or billing it at the same moment are serialised.
 */
exports.DAY_STATUSES = ['Pending', 'Completed', 'Missed'];
exports.TREATMENT_STATUSES = ['Planned', 'Active', 'Completed', 'Cancelled'];
exports.MAX_DAYS = 90;
/** Therapies planned for one day (package day or course day). */
exports.MAX_SESSIONS_PER_DAY = 12;
const include = {
    patient: { select: { id: true, patientCode: true, name: true, phone: true, age: true, gender: true } },
    facility: { select: { id: true, name: true } },
    package: { select: { id: true, name: true } },
    visit: { select: { id: true, date: true, doctor: true, doctorId: true } },
    invoices: {
        select: { id: true, invoiceNumber: true, status: true, totalAmount: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
    },
    days: {
        orderBy: { dayNumber: 'asc' },
        include: {
            sessions: {
                orderBy: [{ startMinute: { sort: 'asc', nulls: 'last' } }, { sortOrder: 'asc' }],
                include: {
                    therapist: { select: { id: true, name: true, gender: true } },
                    assistant: { select: { id: true, name: true, gender: true } },
                    room: { select: { id: true, name: true } },
                },
            },
        },
    },
};
const packageInclude = {
    days: { orderBy: { dayNumber: 'asc' }, select: { dayNumber: true, plan: true } },
    sessions: {
        orderBy: [{ dayNumber: 'asc' }, { sortOrder: 'asc' }],
        select: { dayNumber: true, therapyId: true, name: true, phase: true, material: true, durationMinutes: true, sortOrder: true },
    },
    _count: { select: { treatments: true } },
};
const dateOnly = (d) => new Date(`${d}T00:00:00.000Z`);
exports.dateOnly = dateOnly;
const lock = (tx, key) => tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtext(${key}))`;
exports.lock = lock;
const treatmentLock = (ctx, tx, id) => (0, exports.lock)(tx, `panchakarma:${ctx.organizationId}:${id}`);
exports.treatmentLock = treatmentLock;
/** Resolves therapy ids to their name/phase/duration/material (one query for the whole plan). */
async function resolveSessions(tx, specs) {
    const ids = [...new Set(specs.map((s) => s.therapyId).filter((x) => Boolean(x)))];
    const therapies = ids.length ? await tx.therapy.findMany({ where: { id: { in: ids } } }) : [];
    const byId = new Map(therapies.map((t) => [t.id, t]));
    return specs.map((spec) => {
        const therapy = spec.therapyId ? byId.get(spec.therapyId) : undefined;
        if (spec.therapyId && !therapy)
            throw new errors_1.BadRequestError('A therapy in this plan does not exist in this clinic.', 'INVALID_THERAPY');
        const name = spec.name?.trim() || therapy?.name;
        if (!name)
            throw new errors_1.BadRequestError('Each therapy needs a name, or pick one from the therapy list.', 'NAME_REQUIRED');
        return {
            therapyId: therapy?.id ?? null,
            name,
            phase: therapy?.phase ?? null,
            durationMinutes: spec.durationMinutes ?? therapy?.durationMinutes ?? 45,
            material: spec.material !== undefined ? spec.material?.trim() || null : (therapy?.material ?? null),
        };
    });
}
/** The days whose therapy list was given, resolved. Day numbers were validated by planByDay. */
async function sessionsByDay(tx, days) {
    const out = new Map();
    for (const d of days ?? []) {
        if (d.sessions === undefined)
            continue;
        if (d.sessions.length > exports.MAX_SESSIONS_PER_DAY) {
            throw new errors_1.BadRequestError(`Day ${d.dayNumber}: at most ${exports.MAX_SESSIONS_PER_DAY} therapies per day.`, 'TOO_MANY_SESSIONS');
        }
        out.set(d.dayNumber, await resolveSessions(tx, d.sessions));
    }
    return out;
}
const countSessions = (m) => [...m.values()].reduce((n, l) => n + l.length, 0);
/** Plans per day number (1..totalDays). Unknown, repeated or out-of-range day numbers are refused. */
function planByDay(totalDays, days) {
    const plans = new Map();
    for (const d of days ?? []) {
        if (!Number.isInteger(d.dayNumber) || d.dayNumber < 1 || d.dayNumber > totalDays) {
            throw new errors_1.BadRequestError(`Day numbers must be between 1 and ${totalDays}.`, 'BAD_DAYS');
        }
        if (plans.has(d.dayNumber))
            throw new errors_1.BadRequestError(`Day ${d.dayNumber} is listed twice.`, 'BAD_DAYS');
        plans.set(d.dayNumber, d.plan?.trim() ?? '');
    }
    for (const [n, p] of plans)
        if (!p)
            plans.delete(n);
    return plans;
}
function assertDays(totalDays) {
    if (!Number.isInteger(totalDays) || totalDays < 1 || totalDays > exports.MAX_DAYS) {
        throw new errors_1.BadRequestError(`A treatment lasts 1 to ${exports.MAX_DAYS} days.`, 'BAD_DAYS');
    }
}
async function listPackages(ctx, opts = {}) {
    return ctx.db.treatmentPackage.findMany({
        where: opts.includeArchived ? {} : { active: true },
        include: packageInclude,
        orderBy: [{ active: 'desc' }, { name: 'asc' }],
    });
}
async function loadPackage(db, id) {
    const pkg = await db.treatmentPackage.findUnique({ where: { id }, include: packageInclude });
    if (!pkg)
        throw new errors_1.NotFoundError('Package');
    return pkg;
}
const getPackage = (ctx, id) => loadPackage(ctx.db, id);
exports.getPackage = getPackage;
/** Two active packages may not share a name (case-insensitive); the caller holds the name lock. */
async function assertNameFree(tx, name, exceptId) {
    const clash = await tx.treatmentPackage.findFirst({
        where: { active: true, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
        select: { id: true },
    });
    if (clash)
        throw new errors_1.ConflictError(`There is already a package called "${name}".`, 'PACKAGE_NAME_TAKEN');
}
const nameLock = (ctx, tx) => (0, exports.lock)(tx, `treatment-package-name:${ctx.organizationId}`);
function packageSummary(p, plans, therapies) {
    return { name: p.name, price: Number(p.price), totalDays: p.totalDays, description: p.description ?? null, plannedDays: plans.size, therapies };
}
async function writePackageSessions(ctx, tx, packageId, sessions) {
    const rows = [...sessions].flatMap(([dayNumber, list]) => list.map((s, i) => ({ organizationId: ctx.organizationId, packageId, dayNumber, sortOrder: i, ...s })));
    if (rows.length)
        await tx.treatmentPackageSession.createMany({ data: rows });
}
async function createPackage(ctx, input) {
    assertDays(input.totalDays);
    const plans = planByDay(input.totalDays, input.days);
    return ctx.db.$transaction(async (tx) => {
        await nameLock(ctx, tx);
        await assertNameFree(tx, input.name);
        const sessions = await sessionsByDay(tx, input.days);
        const pkg = await tx.treatmentPackage.create({
            data: {
                organizationId: ctx.organizationId,
                name: input.name,
                description: input.description ?? null,
                totalDays: input.totalDays,
                price: (0, money_1.paiseToDecimalString)((0, money_1.toPaise)(input.price)),
            },
        });
        if (plans.size) {
            await tx.treatmentPackageDay.createMany({
                data: [...plans].map(([dayNumber, plan]) => ({ organizationId: ctx.organizationId, packageId: pkg.id, dayNumber, plan })),
            });
        }
        await writePackageSessions(ctx, tx, pkg.id, sessions);
        await (0, audit_1.audit)(ctx, { action: 'treatment-package.create', entityType: 'TreatmentPackage', entityId: pkg.id, changes: { after: packageSummary(input, plans, countSessions(sessions)) } }, tx);
        return loadPackage(tx, pkg.id);
    });
}
/** Replaces name, description, price, length and day plans. Treatments already prescribed keep their copy. */
async function updatePackage(ctx, id, input) {
    assertDays(input.totalDays);
    const plans = planByDay(input.totalDays, input.days);
    return ctx.db.$transaction(async (tx) => {
        await nameLock(ctx, tx);
        const before = await loadPackage(tx, id);
        if (before.active)
            await assertNameFree(tx, input.name, id);
        const sessions = await sessionsByDay(tx, input.days);
        await tx.treatmentPackage.update({
            where: { id },
            data: {
                name: input.name,
                description: input.description ?? null,
                totalDays: input.totalDays,
                price: (0, money_1.paiseToDecimalString)((0, money_1.toPaise)(input.price)),
            },
        });
        await tx.treatmentPackageDay.deleteMany({ where: { packageId: id } });
        if (plans.size) {
            await tx.treatmentPackageDay.createMany({
                data: [...plans].map(([dayNumber, plan]) => ({ organizationId: ctx.organizationId, packageId: id, dayNumber, plan })),
            });
        }
        await tx.treatmentPackageSession.deleteMany({ where: { packageId: id } });
        await writePackageSessions(ctx, tx, id, sessions);
        const beforePlans = new Map(before.days.map((d) => [d.dayNumber, d.plan]));
        await (0, audit_1.audit)(ctx, {
            action: 'treatment-package.update',
            entityType: 'TreatmentPackage',
            entityId: id,
            changes: { before: packageSummary(before, beforePlans, before.sessions.length), after: packageSummary(input, plans, countSessions(sessions)) },
        }, tx);
        return loadPackage(tx, id);
    });
}
async function setPackageActive(ctx, id, active) {
    return ctx.db.$transaction(async (tx) => {
        await nameLock(ctx, tx);
        const before = await loadPackage(tx, id);
        if (before.active === active)
            return before;
        if (active)
            await assertNameFree(tx, before.name, id);
        await tx.treatmentPackage.update({ where: { id }, data: { active } });
        await (0, audit_1.audit)(ctx, {
            action: active ? 'treatment-package.restore' : 'treatment-package.archive',
            entityType: 'TreatmentPackage',
            entityId: id,
            changes: { before: { active: before.active }, after: { active } },
        }, tx);
        return loadPackage(tx, id);
    });
}
// ─── Treatments ─────────────────────────────────────────────────────────────
async function listTreatments(ctx, f) {
    const and = [(0, context_1.facilityScope)(ctx)];
    if (f.status?.length)
        and.push({ status: { in: f.status } });
    if (f.patientId)
        and.push({ patientId: f.patientId });
    if (f.facilityId)
        and.push({ facilityId: f.facilityId });
    return ctx.db.panchakarmaTreatment.findMany({ where: { AND: and }, include, orderBy: { createdAt: 'desc' }, take: 200 });
}
async function loadTreatment(ctx, db, id) {
    const t = await db.panchakarmaTreatment.findUnique({ where: { id }, include });
    if (!t || !(0, context_1.canAccessFacility)(ctx, t.facilityId))
        throw new errors_1.NotFoundError('Treatment');
    return t;
}
const getTreatment = (ctx, id) => loadTreatment(ctx, ctx.db, id);
exports.getTreatment = getTreatment;
const openInvoice = (t) => t.invoices.find((i) => i.status !== 'Cancelled') ?? null;
function createTreatment(ctx, input) {
    return ctx.db.$transaction((tx) => createTreatmentInTx(ctx, tx, input));
}
/**
 * Creates a course inside the caller's transaction, so saving a prescription
 * and the Panchakarma course it orders is all-or-nothing.
 */
async function createTreatmentInTx(ctx, tx, input) {
    if (input.startDate && !(0, time_1.isDateString)(input.startDate))
        throw new errors_1.BadRequestError('Start date must be YYYY-MM-DD.', 'BAD_DATE');
    {
        const patient = await tx.patient.findFirst({ where: { id: input.patientId, deletedAt: null }, select: { id: true } });
        if (!patient)
            throw new errors_1.NotFoundError('Patient');
        const pkg = input.packageId ? await loadPackage(tx, input.packageId) : null;
        if (pkg && !pkg.active)
            throw new errors_1.ConflictError(`The package "${pkg.name}" is archived and can no longer be prescribed.`, 'PACKAGE_ARCHIVED');
        const name = input.name?.trim() || pkg?.name;
        if (!name)
            throw new errors_1.BadRequestError('Give the treatment a name or choose a package.', 'NAME_REQUIRED');
        const totalDays = input.totalDays ?? pkg?.totalDays;
        if (totalDays === undefined)
            throw new errors_1.BadRequestError('Give the number of days or choose a package.', 'BAD_DAYS');
        assertDays(totalDays);
        // The doctor's own day plans win; days they left out keep the package plan.
        const plans = new Map(pkg ? pkg.days.filter((d) => d.dayNumber <= totalDays).map((d) => [d.dayNumber, d.plan]) : []);
        if (input.days) {
            planByDay(totalDays, input.days); // validates numbers
            for (const d of input.days) {
                const p = d.plan?.trim();
                if (p)
                    plans.set(d.dayNumber, p);
                else if (d.plan !== undefined)
                    plans.delete(d.dayNumber);
            }
        }
        const pricePaise = input.price === undefined ? (pkg ? (0, money_1.toPaise)(pkg.price) : null) : input.price === null ? null : (0, money_1.toPaise)(input.price);
        // Therapies per day: the package's, unless the doctor gave a day's own list.
        const sessions = new Map();
        for (const s of pkg?.sessions ?? []) {
            if (s.dayNumber > totalDays)
                continue;
            const list = sessions.get(s.dayNumber) ?? [];
            list.push({ therapyId: s.therapyId, name: s.name, phase: s.phase, durationMinutes: s.durationMinutes, material: s.material });
            sessions.set(s.dayNumber, list);
        }
        for (const [dayNumber, list] of await sessionsByDay(tx, input.days))
            sessions.set(dayNumber, list);
        // Branch: the visit's, else the one chosen, else the prescriber's only branch. A course
        // needs a branch so its therapists and rooms can be checked against it.
        let facilityId = input.facilityId ?? ctx.facilityId ?? (ctx.accessibleFacilityIds.length === 1 ? ctx.accessibleFacilityIds[0] : null);
        if (input.visitId) {
            const visit = await (0, visit_rules_1.loadVisit)(ctx, tx, input.visitId, input.patientId);
            (0, visit_rules_1.assertAssignedOrAdmin)(ctx, visit, 'start a treatment plan for this visit');
            facilityId = visit.facilityId ?? facilityId;
        }
        if (facilityId) {
            if (!(0, context_1.canAccessFacility)(ctx, facilityId))
                throw new errors_1.ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
            const exists = await tx.facility.findUnique({ where: { id: facilityId }, select: { id: true } });
            if (!exists)
                throw new errors_1.NotFoundError('Branch');
        }
        const treatment = await tx.panchakarmaTreatment.create({
            data: {
                organizationId: ctx.organizationId,
                patientId: input.patientId,
                visitId: input.visitId ?? null,
                facilityId: facilityId ?? null,
                packageId: pkg?.id ?? null,
                name,
                price: pricePaise === null ? null : (0, money_1.paiseToDecimalString)(pricePaise),
                startDate: input.startDate ? (0, exports.dateOnly)(input.startDate) : null,
                totalDays,
                status: 'Planned',
            },
        });
        // Always exactly one row per day, so progress and "day N of M" are never wrong.
        await tx.panchakarmaDay.createMany({
            data: Array.from({ length: totalDays }, (_, i) => ({
                organizationId: ctx.organizationId,
                treatmentId: treatment.id,
                dayNumber: i + 1,
                plan: plans.get(i + 1) ?? null,
                date: input.startDate ? (0, exports.dateOnly)((0, time_1.addDays)(input.startDate, i)) : null,
            })),
        });
        if (sessions.size) {
            const dayIds = new Map((await tx.panchakarmaDay.findMany({ where: { treatmentId: treatment.id }, select: { id: true, dayNumber: true } })).map((d) => [d.dayNumber, d.id]));
            await tx.panchakarmaSession.createMany({
                data: [...sessions].flatMap(([dayNumber, list]) => list.map((s, i) => ({ organizationId: ctx.organizationId, treatmentId: treatment.id, dayId: dayIds.get(dayNumber), sortOrder: i, ...s }))),
            });
        }
        await (0, audit_1.audit)(ctx, {
            action: 'panchakarma.create',
            entityType: 'PanchakarmaTreatment',
            entityId: treatment.id,
            facilityId,
            changes: {
                after: {
                    name,
                    totalDays,
                    patientId: input.patientId,
                    visitId: input.visitId ?? null,
                    packageId: pkg?.id ?? null,
                    price: pricePaise === null ? null : (0, money_1.paiseToRupees)(pricePaise),
                    plannedStart: input.startDate ?? null,
                    therapies: countSessions(sessions),
                },
            },
        }, tx);
        return loadTreatment(ctx, tx, treatment.id);
    }
}
const FINAL_SESSION = new Set(['Completed', 'Missed']);
/**
 * A day with sessions follows them: every session done or missed → the day is
 * Completed (if any session was done) or Missed; otherwise Pending. "Done by"
 * on the day is whoever closed its last session. Days without sessions are
 * ticked by hand and are left alone here.
 */
async function syncDayStatus(tx, dayId) {
    const sessions = await tx.panchakarmaSession.findMany({
        where: { dayId },
        select: { status: true, completedAt: true, completedById: true, completedBy: true },
    });
    if (!sessions.length)
        return;
    const closed = sessions.every((x) => FINAL_SESSION.has(x.status));
    const done = sessions.filter((x) => x.status === 'Completed').sort((a, b) => (a.completedAt?.getTime() ?? 0) - (b.completedAt?.getTime() ?? 0));
    const last = done[done.length - 1];
    const status = !closed ? 'Pending' : done.length ? 'Completed' : 'Missed';
    await tx.panchakarmaDay.updateMany({
        where: { id: dayId },
        data: status === 'Completed'
            ? { status, completedAt: last?.completedAt ?? new Date(), completedById: last?.completedById ?? null, completedBy: last?.completedBy ?? null }
            : { status, completedAt: null, completedById: null, completedBy: null },
    });
}
/**
 * Tick a day (Completed / Missed / back to Pending) and record day notes. On a
 * day with sessions the tick applies to its open sessions (Completed/Missed) or
 * reopens all of them (Pending), and the day status then follows the sessions.
 * Returns the whole treatment.
 */
async function updateDay(ctx, treatmentId, dayId, input) {
    return ctx.db.$transaction(async (tx) => {
        await (0, exports.treatmentLock)(ctx, tx, treatmentId);
        const t = await loadTreatment(ctx, tx, treatmentId);
        // `treatmentId` in the lookup: a day of another treatment can never be edited through this URL.
        const before = t.days.find((d) => d.id === dayId);
        if (!before)
            throw new errors_1.NotFoundError('Treatment day');
        if (t.status === 'Planned')
            throw new errors_1.ConflictError('Start the treatment before ticking its days.', 'NOT_STARTED');
        if (t.status !== 'Active') {
            throw new errors_1.ConflictError(`This treatment is ${t.status.toLowerCase()}; its days can no longer be changed.`, 'TREATMENT_CLOSED');
        }
        if (input.status === undefined && input.notes === undefined)
            return t;
        const notes = input.notes === undefined ? undefined : input.notes?.trim() ? input.notes.trim() : null;
        let sessionsChanged = 0;
        if (input.status !== undefined && before.sessions.length) {
            const now = new Date();
            const who = { completedById: ctx.userId, completedBy: ctx.userName };
            if (input.status === 'Completed') {
                sessionsChanged = (await tx.panchakarmaSession.updateMany({
                    where: { dayId, status: { in: ['Pending', 'InProgress'] } },
                    data: { status: 'Completed', completedAt: now, ...who },
                })).count;
            }
            else if (input.status === 'Missed') {
                sessionsChanged = (await tx.panchakarmaSession.updateMany({
                    where: { dayId, status: { in: ['Pending', 'InProgress'] } },
                    data: { status: 'Missed', startedAt: null, completedAt: null, completedById: null, completedBy: null },
                })).count;
            }
            else {
                sessionsChanged = (await tx.panchakarmaSession.updateMany({
                    where: { dayId, status: { not: 'Pending' } },
                    data: { status: 'Pending', startedAt: null, completedAt: null, completedById: null, completedBy: null },
                })).count;
            }
            if (notes !== undefined)
                await tx.panchakarmaDay.updateMany({ where: { id: dayId, treatmentId }, data: { notes } });
            await syncDayStatus(tx, dayId);
        }
        else {
            const status = input.status ?? before.status;
            const data = { status };
            if (notes !== undefined)
                data.notes = notes;
            if (status === 'Completed' && before.status !== 'Completed') {
                data.completedAt = new Date();
                data.completedById = ctx.userId;
                data.completedBy = ctx.userName;
            }
            else if (status !== 'Completed') {
                data.completedAt = null;
                data.completedById = null;
                data.completedBy = null;
            }
            const result = await tx.panchakarmaDay.updateMany({ where: { id: dayId, treatmentId }, data });
            if (result.count === 0)
                throw new errors_1.NotFoundError('Treatment day');
        }
        const after = await tx.panchakarmaDay.findUnique({ where: { id: dayId }, select: { status: true, notes: true } });
        await (0, audit_1.audit)(ctx, {
            action: 'panchakarma.day.update',
            entityType: 'PanchakarmaTreatment',
            entityId: treatmentId,
            facilityId: t.facilityId,
            changes: {
                before: { dayNumber: before.dayNumber, status: before.status, notes: before.notes },
                after: { dayNumber: before.dayNumber, status: after?.status ?? before.status, notes: after?.notes ?? null },
            },
            metadata: before.sessions.length ? { sessionsChanged } : undefined,
        }, tx);
        return loadTreatment(ctx, tx, treatmentId);
    });
}
/**
 * The doctor rewrites what is planned for a day that has not happened yet
 * ("Snehapana 60 ml" instead of 30 ml). Done or missed days keep their plan.
 */
async function updateDayPlan(ctx, treatmentId, dayId, input) {
    return ctx.db.$transaction(async (tx) => {
        await (0, exports.treatmentLock)(ctx, tx, treatmentId);
        const t = await loadTreatment(ctx, tx, treatmentId);
        if (t.status !== 'Planned' && t.status !== 'Active') {
            throw new errors_1.ConflictError(`This treatment is ${t.status.toLowerCase()}; its plan can no longer be changed.`, 'TREATMENT_CLOSED');
        }
        const day = t.days.find((d) => d.id === dayId);
        if (!day)
            throw new errors_1.NotFoundError('Treatment day');
        if (day.status !== 'Pending') {
            throw new errors_1.ConflictError(`Day ${day.dayNumber} is already marked ${day.status.toLowerCase()}, so its plan is kept as it was.`, 'DAY_CLOSED');
        }
        const plan = input.plan?.trim() || null;
        if (plan === day.plan)
            return t;
        const result = await tx.panchakarmaDay.updateMany({ where: { id: dayId, treatmentId, status: 'Pending' }, data: { plan } });
        if (result.count === 0)
            throw new errors_1.ConflictError('This day was changed by someone else. Reload and try again.', 'WRITE_CONFLICT');
        await (0, audit_1.audit)(ctx, {
            action: 'panchakarma.day.plan',
            entityType: 'PanchakarmaTreatment',
            entityId: treatmentId,
            facilityId: t.facilityId,
            changes: { before: { dayNumber: day.dayNumber, plan: day.plan }, after: { dayNumber: day.dayNumber, plan } },
        }, tx);
        return loadTreatment(ctx, tx, treatmentId);
    });
}
/** Adds one day at the end (e.g. to make up a missed day). */
async function addDay(ctx, id, input) {
    return ctx.db.$transaction(async (tx) => {
        await (0, exports.treatmentLock)(ctx, tx, id);
        const t = await loadTreatment(ctx, tx, id);
        if (t.status !== 'Planned' && t.status !== 'Active') {
            throw new errors_1.ConflictError(`This treatment is ${t.status.toLowerCase()}; days can no longer be added.`, 'TREATMENT_CLOSED');
        }
        const last = Math.max(t.totalDays, ...t.days.map((d) => d.dayNumber));
        const dayNumber = last + 1;
        if (dayNumber > exports.MAX_DAYS)
            throw new errors_1.BadRequestError(`A treatment lasts at most ${exports.MAX_DAYS} days.`, 'BAD_DAYS');
        const start = t.startDate ? t.startDate.toISOString().slice(0, 10) : null;
        await tx.panchakarmaDay.create({
            data: {
                organizationId: ctx.organizationId,
                treatmentId: id,
                dayNumber,
                plan: input.plan?.trim() || null,
                date: start ? (0, exports.dateOnly)((0, time_1.addDays)(start, dayNumber - 1)) : null,
            },
        });
        const updated = await tx.panchakarmaTreatment.updateMany({ where: { id, status: t.status }, data: { totalDays: dayNumber } });
        if (updated.count === 0)
            throw new errors_1.ConflictError('This treatment was changed by someone else.', 'WRITE_CONFLICT');
        await (0, audit_1.audit)(ctx, {
            action: 'panchakarma.day.add',
            entityType: 'PanchakarmaTreatment',
            entityId: id,
            facilityId: t.facilityId,
            changes: { before: { totalDays: t.totalDays }, after: { totalDays: dayNumber, plan: input.plan?.trim() || null } },
        }, tx);
        return loadTreatment(ctx, tx, id);
    });
}
async function setTreatmentStatus(ctx, id, status, reason) {
    return ctx.db.$transaction(async (tx) => {
        await (0, exports.treatmentLock)(ctx, tx, id);
        const t = await loadTreatment(ctx, tx, id);
        if (t.status === status)
            return { success: true, treatment: t };
        const allowedFrom = status === 'Completed' ? ['Active'] : ['Planned', 'Active'];
        if (!allowedFrom.includes(t.status)) {
            if (t.status === 'Planned')
                throw new errors_1.ConflictError('Start the treatment before completing it.', 'NOT_STARTED');
            throw new errors_1.ConflictError(`This treatment is already ${t.status.toLowerCase()}.`, 'TREATMENT_CLOSED');
        }
        if (status === 'Cancelled' && openInvoice(t)?.status === 'Unpaid') {
            throw new errors_1.ConflictError('This treatment has an unpaid invoice. Cancel the invoice in Billing first.', 'OPEN_INVOICE');
        }
        const result = await tx.panchakarmaTreatment.updateMany({ where: { id, status: t.status }, data: { status } });
        if (result.count === 0)
            throw new errors_1.ConflictError('This treatment was changed by someone else.', 'WRITE_CONFLICT');
        await (0, audit_1.audit)(ctx, {
            action: status === 'Completed' ? 'panchakarma.complete' : 'panchakarma.cancel',
            entityType: 'PanchakarmaTreatment',
            entityId: id,
            facilityId: t.facilityId,
            changes: { before: { status: t.status }, after: { status } },
            metadata: reason ? { reason } : undefined,
        }, tx);
        return { success: true, treatment: await loadTreatment(ctx, tx, id) };
    });
}
/** Agreed price of the course; can change only while nothing is billed. */
async function setPrice(ctx, id, price) {
    return ctx.db.$transaction(async (tx) => {
        await (0, exports.treatmentLock)(ctx, tx, id);
        const t = await loadTreatment(ctx, tx, id);
        if (t.status === 'Cancelled')
            throw new errors_1.ConflictError('This treatment was cancelled.', 'TREATMENT_CLOSED');
        if (openInvoice(t))
            throw new errors_1.ConflictError('This treatment is already billed. Cancel the invoice first to change the price.', 'ALREADY_BILLED');
        const paise = price === null ? null : (0, money_1.toPaise)(price);
        await tx.panchakarmaTreatment.updateMany({ where: { id }, data: { price: paise === null ? null : (0, money_1.paiseToDecimalString)(paise) } });
        await (0, audit_1.audit)(ctx, {
            action: 'panchakarma.price',
            entityType: 'PanchakarmaTreatment',
            entityId: id,
            facilityId: t.facilityId,
            changes: { before: { price: t.price === null ? null : Number(t.price) }, after: { price: paise === null ? null : (0, money_1.paiseToRupees)(paise) } },
        }, tx);
        return loadTreatment(ctx, tx, id);
    });
}
/** One invoice for the whole course, at the agreed price. Payment is collected from Billing. */
async function billTreatment(ctx, id, input) {
    return ctx.db.$transaction(async (tx) => {
        await (0, exports.treatmentLock)(ctx, tx, id);
        const t = await loadTreatment(ctx, tx, id);
        if (t.status === 'Cancelled')
            throw new errors_1.ConflictError('This treatment was cancelled.', 'TREATMENT_CLOSED');
        const open = openInvoice(t);
        if (open) {
            throw new errors_1.ConflictError(`This treatment is already billed (${open.invoiceNumber ?? 'invoice'}, ${open.status.toLowerCase()}).`, 'ALREADY_BILLED', {
                invoiceId: open.id,
            });
        }
        if (t.price === null)
            throw new errors_1.BadRequestError('Set the price of this treatment before billing it.', 'NO_PRICE');
        const line = (0, billing_service_1.priceLine)(`${t.name} (${t.totalDays}-day treatment)`, 1, (0, money_1.toPaise)(t.price), (0, money_1.toPaise)(input.discount ?? 0));
        const invoice = await (0, billing_service_1.insertInvoice)(ctx, tx, { patientId: t.patientId, facilityId: t.facilityId, panchakarmaId: t.id, lines: [line] });
        return { invoice, treatment: await loadTreatment(ctx, tx, id) };
    });
}
