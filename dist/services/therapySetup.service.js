"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.STAFF_GENDERS = exports.THERAPY_PHASES = void 0;
exports.listTherapies = listTherapies;
exports.createTherapy = createTherapy;
exports.updateTherapy = updateTherapy;
exports.setTherapyActive = setTherapyActive;
exports.listTherapists = listTherapists;
exports.createTherapist = createTherapist;
exports.updateTherapist = updateTherapist;
exports.setTherapistActive = setTherapistActive;
exports.listRooms = listRooms;
exports.createRoom = createRoom;
exports.updateRoom = updateRoom;
exports.setRoomActive = setRoomActive;
const context_1 = require("../auth/context");
const audit_1 = require("../lib/audit");
const errors_1 = require("../lib/errors");
const money_1 = require("../lib/money");
/**
 * Treatment-centre setup: the therapy list (what the centre offers), therapists
 * (who gives therapies; not logins) and therapy rooms (where, per branch).
 *
 * Nothing here is ever deleted: archiving hides an entry from new plans and
 * schedules, while past sessions keep pointing at it. Active entries must have
 * distinct names (case-insensitive) — rooms per branch — so a schedule is never
 * ambiguous. Name checks run under a per-clinic advisory lock, so two admins
 * creating "Abhyanga" at the same moment cannot both succeed.
 */
exports.THERAPY_PHASES = ['Purvakarma', 'Pradhanakarma', 'Paschatkarma', 'Other'];
exports.STAFF_GENDERS = ['Male', 'Female', 'Other'];
const lock = (tx, key) => tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtext(${key}))`;
const money = (v) => (v === null || v === undefined ? null : Number(v));
async function assertBranch(ctx, tx, facilityId) {
    if (!(0, context_1.canAccessFacility)(ctx, facilityId))
        throw new errors_1.ForbiddenError('You do not have access to that branch.', 'FACILITY_FORBIDDEN');
    const exists = await tx.facility.findUnique({ where: { id: facilityId }, select: { id: true } });
    if (!exists)
        throw new errors_1.NotFoundError('Branch');
}
function listTherapies(ctx, opts = {}) {
    return ctx.db.therapy.findMany({
        where: opts.includeArchived ? {} : { active: true },
        orderBy: [{ active: 'desc' }, { name: 'asc' }],
    });
}
async function loadTherapy(tx, id) {
    const t = await tx.therapy.findUnique({ where: { id } });
    if (!t)
        throw new errors_1.NotFoundError('Therapy');
    return t;
}
async function assertTherapyNameFree(tx, name, exceptId) {
    const clash = await tx.therapy.findFirst({
        where: { active: true, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
        select: { id: true },
    });
    if (clash)
        throw new errors_1.ConflictError(`There is already a therapy called "${name}".`, 'THERAPY_NAME_TAKEN');
}
const therapySnapshot = (t) => ({
    name: t.name,
    phase: t.phase,
    durationMinutes: t.durationMinutes,
    price: money(t.price),
    material: t.material,
    description: t.description,
});
function therapyData(input) {
    return {
        name: input.name,
        phase: input.phase,
        durationMinutes: input.durationMinutes,
        price: input.price === null || input.price === undefined ? null : (0, money_1.paiseToDecimalString)((0, money_1.toPaise)(input.price)),
        material: input.material ?? null,
        description: input.description ?? null,
    };
}
async function createTherapy(ctx, input) {
    return ctx.db.$transaction(async (tx) => {
        await lock(tx, `therapy-name:${ctx.organizationId}`);
        await assertTherapyNameFree(tx, input.name);
        const t = await tx.therapy.create({ data: { organizationId: ctx.organizationId, ...therapyData(input) } });
        await (0, audit_1.audit)(ctx, { action: 'therapy.create', entityType: 'Therapy', entityId: t.id, changes: { after: therapySnapshot(t) } }, tx);
        return t;
    });
}
async function updateTherapy(ctx, id, input) {
    return ctx.db.$transaction(async (tx) => {
        await lock(tx, `therapy-name:${ctx.organizationId}`);
        const before = await loadTherapy(tx, id);
        if (before.active)
            await assertTherapyNameFree(tx, input.name, id);
        const t = await tx.therapy.update({ where: { id }, data: therapyData(input) });
        await (0, audit_1.audit)(ctx, { action: 'therapy.update', entityType: 'Therapy', entityId: id, changes: { before: therapySnapshot(before), after: therapySnapshot(t) } }, tx);
        return t;
    });
}
async function setTherapyActive(ctx, id, active) {
    return ctx.db.$transaction(async (tx) => {
        await lock(tx, `therapy-name:${ctx.organizationId}`);
        const before = await loadTherapy(tx, id);
        if (before.active === active)
            return before;
        if (active)
            await assertTherapyNameFree(tx, before.name, id);
        const t = await tx.therapy.update({ where: { id }, data: { active } });
        await (0, audit_1.audit)(ctx, { action: active ? 'therapy.restore' : 'therapy.archive', entityType: 'Therapy', entityId: id, changes: { before: { active: before.active }, after: { active } } }, tx);
        return t;
    });
}
const therapistInclude = { facility: { select: { id: true, name: true } } };
function listTherapists(ctx, opts = {}) {
    const and = [(0, context_1.facilityScope)(ctx)];
    if (!opts.includeArchived)
        and.push({ active: true });
    if (opts.facilityId)
        and.push({ OR: [{ facilityId: opts.facilityId }, { facilityId: null }] });
    return ctx.db.therapist.findMany({ where: { AND: and }, include: therapistInclude, orderBy: [{ active: 'desc' }, { name: 'asc' }] });
}
async function loadTherapist(ctx, tx, id) {
    const t = await tx.therapist.findUnique({ where: { id }, include: therapistInclude });
    if (!t || !(0, context_1.canAccessFacility)(ctx, t.facilityId))
        throw new errors_1.NotFoundError('Therapist');
    return t;
}
async function assertTherapistNameFree(tx, name, exceptId) {
    const clash = await tx.therapist.findFirst({
        where: { active: true, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
        select: { id: true },
    });
    if (clash) {
        throw new errors_1.ConflictError(`There is already a therapist called "${name}". Add a surname or initial to tell them apart.`, 'THERAPIST_NAME_TAKEN');
    }
}
const therapistSnapshot = (t) => ({
    name: t.name,
    gender: t.gender,
    phone: t.phone,
    facilityId: t.facilityId,
});
async function createTherapist(ctx, input) {
    return ctx.db.$transaction(async (tx) => {
        if (input.facilityId)
            await assertBranch(ctx, tx, input.facilityId);
        await lock(tx, `therapist-name:${ctx.organizationId}`);
        await assertTherapistNameFree(tx, input.name);
        const t = await tx.therapist.create({
            data: { organizationId: ctx.organizationId, name: input.name, gender: input.gender, phone: input.phone ?? null, facilityId: input.facilityId ?? null },
            include: therapistInclude,
        });
        await (0, audit_1.audit)(ctx, { action: 'therapist.create', entityType: 'Therapist', entityId: t.id, facilityId: t.facilityId, changes: { after: therapistSnapshot(t) } }, tx);
        return t;
    });
}
async function updateTherapist(ctx, id, input) {
    return ctx.db.$transaction(async (tx) => {
        if (input.facilityId)
            await assertBranch(ctx, tx, input.facilityId);
        await lock(tx, `therapist-name:${ctx.organizationId}`);
        const before = await loadTherapist(ctx, tx, id);
        if (before.active)
            await assertTherapistNameFree(tx, input.name, id);
        const t = await tx.therapist.update({
            where: { id },
            data: { name: input.name, gender: input.gender, phone: input.phone ?? null, facilityId: input.facilityId ?? null },
            include: therapistInclude,
        });
        await (0, audit_1.audit)(ctx, { action: 'therapist.update', entityType: 'Therapist', entityId: id, facilityId: t.facilityId, changes: { before: therapistSnapshot(before), after: therapistSnapshot(t) } }, tx);
        return t;
    });
}
async function setTherapistActive(ctx, id, active) {
    return ctx.db.$transaction(async (tx) => {
        await lock(tx, `therapist-name:${ctx.organizationId}`);
        const before = await loadTherapist(ctx, tx, id);
        if (before.active === active)
            return before;
        if (active)
            await assertTherapistNameFree(tx, before.name, id);
        const t = await tx.therapist.update({ where: { id }, data: { active }, include: therapistInclude });
        await (0, audit_1.audit)(ctx, {
            action: active ? 'therapist.restore' : 'therapist.archive',
            entityType: 'Therapist',
            entityId: id,
            facilityId: t.facilityId,
            changes: { before: { active: before.active }, after: { active } },
        }, tx);
        return t;
    });
}
const roomInclude = { facility: { select: { id: true, name: true } } };
/** Rooms always belong to a branch, so the scope has no "clinic-wide" (null) case. */
function roomScope(ctx) {
    if (ctx.facilityId)
        return { facilityId: ctx.facilityId };
    if (ctx.allFacilities)
        return {};
    return { facilityId: { in: ctx.accessibleFacilityIds } };
}
function listRooms(ctx, opts = {}) {
    const and = [roomScope(ctx)];
    if (!opts.includeArchived)
        and.push({ active: true });
    if (opts.facilityId)
        and.push({ facilityId: opts.facilityId });
    return ctx.db.therapyRoom.findMany({ where: { AND: and }, include: roomInclude, orderBy: [{ active: 'desc' }, { name: 'asc' }] });
}
async function loadRoom(ctx, tx, id) {
    const r = await tx.therapyRoom.findUnique({ where: { id }, include: roomInclude });
    if (!r || !(0, context_1.canAccessFacility)(ctx, r.facilityId))
        throw new errors_1.NotFoundError('Room');
    return r;
}
async function assertRoomNameFree(tx, facilityId, name, exceptId) {
    const clash = await tx.therapyRoom.findFirst({
        where: { active: true, facilityId, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
        select: { id: true },
    });
    if (clash)
        throw new errors_1.ConflictError(`This branch already has a room called "${name}".`, 'ROOM_NAME_TAKEN');
}
async function createRoom(ctx, input) {
    return ctx.db.$transaction(async (tx) => {
        await assertBranch(ctx, tx, input.facilityId);
        await lock(tx, `therapy-room-name:${ctx.organizationId}`);
        await assertRoomNameFree(tx, input.facilityId, input.name);
        const r = await tx.therapyRoom.create({ data: { organizationId: ctx.organizationId, name: input.name, facilityId: input.facilityId }, include: roomInclude });
        await (0, audit_1.audit)(ctx, { action: 'therapy-room.create', entityType: 'TherapyRoom', entityId: r.id, facilityId: r.facilityId, changes: { after: { name: r.name } } }, tx);
        return r;
    });
}
async function updateRoom(ctx, id, input) {
    return ctx.db.$transaction(async (tx) => {
        await assertBranch(ctx, tx, input.facilityId);
        await lock(tx, `therapy-room-name:${ctx.organizationId}`);
        const before = await loadRoom(ctx, tx, id);
        if (before.facilityId !== input.facilityId) {
            const used = await tx.panchakarmaSession.count({ where: { roomId: id } });
            if (used)
                throw new errors_1.ConflictError('This room already has sessions booked, so it cannot move to another branch. Archive it and add a new room instead.', 'ROOM_IN_USE');
        }
        if (before.active)
            await assertRoomNameFree(tx, input.facilityId, input.name, id);
        const r = await tx.therapyRoom.update({ where: { id }, data: { name: input.name, facilityId: input.facilityId }, include: roomInclude });
        await (0, audit_1.audit)(ctx, {
            action: 'therapy-room.update',
            entityType: 'TherapyRoom',
            entityId: id,
            facilityId: r.facilityId,
            changes: { before: { name: before.name, facilityId: before.facilityId }, after: { name: r.name, facilityId: r.facilityId } },
        }, tx);
        return r;
    });
}
async function setRoomActive(ctx, id, active) {
    return ctx.db.$transaction(async (tx) => {
        await lock(tx, `therapy-room-name:${ctx.organizationId}`);
        const before = await loadRoom(ctx, tx, id);
        if (before.active === active)
            return before;
        if (active)
            await assertRoomNameFree(tx, before.facilityId, before.name, id);
        const r = await tx.therapyRoom.update({ where: { id }, data: { active }, include: roomInclude });
        await (0, audit_1.audit)(ctx, {
            action: active ? 'therapy-room.restore' : 'therapy-room.archive',
            entityType: 'TherapyRoom',
            entityId: id,
            facilityId: r.facilityId,
            changes: { before: { active: before.active }, after: { active } },
        }, tx);
        return r;
    });
}
