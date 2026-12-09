"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DIAGNOSIS_FIELDS = exports.AYURVEDIC_EMR_FIELDS = exports.MODERN_EMR_FIELDS = exports.PATIENT_FIELDS = void 0;
exports.listPatients = listPatients;
exports.getPatient = getPatient;
exports.createPatient = createPatient;
exports.updatePatient = updatePatient;
exports.upsertClinicalRecord = upsertClinicalRecord;
exports.getPatientHistory = getPatientHistory;
const context_1 = require("../auth/context");
const audit_1 = require("../lib/audit");
const errors_1 = require("../lib/errors");
const http_1 = require("../lib/http");
const visit_rules_1 = require("./visit.rules");
exports.PATIENT_FIELDS = [
    'name',
    'age',
    'gender',
    'phone',
    'bloodGroup',
    'allergies',
    'pastHistory',
    'drugHistory',
    'personalHistory',
    'familyHistory',
];
async function listPatients(ctx, p, search) {
    const where = { deletedAt: null };
    if (search) {
        where.OR = [
            { name: { contains: search, mode: 'insensitive' } },
            { phone: { contains: search } },
        ];
    }
    const [data, total] = await Promise.all([
        ctx.db.patient.findMany({
            where,
            ...(0, http_1.paginate)(p),
            orderBy: { updatedAt: 'desc' },
            include: { visits: { where: (0, context_1.facilityScope)(ctx), take: 1, orderBy: { date: 'desc' } } },
        }),
        ctx.db.patient.count({ where }),
    ]);
    return { data, meta: (0, http_1.pageMeta)(p, total) };
}
async function getPatient(ctx, id) {
    const withEmr = (0, context_1.hasPermission)(ctx, 'emr:read');
    const patient = await ctx.db.patient.findFirst({
        where: { id, deletedAt: null },
        include: {
            visits: {
                where: (0, context_1.facilityScope)(ctx),
                orderBy: { date: 'desc' },
                include: withEmr
                    ? { modernEMR: true, ayurvedicEMR: true, diagnosis: true, prescription: { select: { id: true, status: true } } }
                    : { prescription: { select: { id: true, status: true } } },
            },
        },
    });
    if (!patient)
        throw new errors_1.NotFoundError('Patient');
    await (0, audit_1.audit)(ctx, { action: 'patient.view', entityType: 'Patient', entityId: id, metadata: { withEmr } });
    return patient;
}
async function createPatient(ctx, data) {
    return ctx.db.$transaction(async (tx) => {
        const patient = await tx.patient.create({ data: { ...data, organizationId: ctx.organizationId } });
        await (0, audit_1.audit)(ctx, { action: 'patient.create', entityType: 'Patient', entityId: patient.id }, tx);
        return patient;
    });
}
async function updatePatient(ctx, id, data) {
    return ctx.db.$transaction(async (tx) => {
        const before = await tx.patient.findFirst({ where: { id, deletedAt: null } });
        if (!before)
            throw new errors_1.NotFoundError('Patient');
        const updated = await tx.patient.update({ where: { id }, data });
        await (0, audit_1.audit)(ctx, {
            action: 'patient.update',
            entityType: 'Patient',
            entityId: id,
            changes: (0, audit_1.diffFields)(before, data, exports.PATIENT_FIELDS),
        }, tx);
        return updated;
    });
}
// ── Clinical notes per visit ─────────────────────────────────────────────────
exports.MODERN_EMR_FIELDS = ['chiefComplaints', 'hpi', 'pulse', 'bp', 'temp', 'systemicExam', 'investigations'];
exports.AYURVEDIC_EMR_FIELDS = [
    'prakruti', 'vikruti', 'sara', 'samhanana', 'pramana', 'satmya', 'satva', 'aharaShakti', 'vyayamaShakti', 'vaya',
    'nadi', 'mootra', 'mala', 'jihva', 'shabda', 'sparsha', 'drik', 'aakruti', 'vata', 'pitta', 'kapha', 'affectedDhatu',
    'srotodushtiType', 'agni', 'ama', 'kostha', 'nidana',
];
exports.DIAGNOSIS_FIELDS = ['provisional', 'differential', 'ayurvedicDiagnosis', 'samprapti', 'chikitsa'];
const FIELDS = {
    modernEMR: exports.MODERN_EMR_FIELDS,
    ayurvedicEMR: exports.AYURVEDIC_EMR_FIELDS,
    diagnosis: exports.DIAGNOSIS_FIELDS,
};
/**
 * Writes clinical notes to ONE specific visit, which must belong to the patient
 * in the URL, be open (not completed/cancelled) and be assigned to the caller
 * (or the caller is an ADMIN). Before/after of every change is kept in the
 * audit log (= version history).
 */
async function upsertClinicalRecord(ctx, kind, patientId, visitId, data) {
    return ctx.db.$transaction(async (tx) => {
        const visit = await (0, visit_rules_1.loadVisit)(ctx, tx, visitId, patientId);
        (0, visit_rules_1.assertClinicallyWritable)(visit);
        (0, visit_rules_1.assertAssignedOrAdmin)(ctx, visit, 'edit clinical notes');
        // `data` was validated by a strict per-kind zod schema in the route.
        const keys = { visitId, organizationId: ctx.organizationId };
        let before;
        let saved;
        switch (kind) {
            case 'modernEMR':
                before = await tx.modernEMR.findUnique({ where: { visitId } });
                saved = await tx.modernEMR.upsert({
                    where: { visitId },
                    create: { ...data, ...keys },
                    update: data,
                });
                break;
            case 'ayurvedicEMR':
                before = await tx.ayurvedicEMR.findUnique({ where: { visitId } });
                saved = await tx.ayurvedicEMR.upsert({
                    where: { visitId },
                    create: { ...data, ...keys },
                    update: data,
                });
                break;
            case 'diagnosis':
                before = await tx.diagnosis.findUnique({ where: { visitId } });
                saved = await tx.diagnosis.upsert({
                    where: { visitId },
                    create: { ...data, ...keys },
                    update: data,
                });
                break;
        }
        await (0, audit_1.audit)(ctx, {
            action: `${kind}.${before ? 'update' : 'create'}`,
            entityType: kind,
            entityId: visitId,
            facilityId: visit.facilityId,
            changes: (0, audit_1.diffFields)(before, data, FIELDS[kind]),
        }, tx);
        return saved;
    });
}
async function getPatientHistory(ctx, patientId, p) {
    const patient = await ctx.db.patient.findFirst({ where: { id: patientId, deletedAt: null }, select: { id: true } });
    if (!patient)
        throw new errors_1.NotFoundError('Patient');
    const withEmr = (0, context_1.hasPermission)(ctx, 'emr:read');
    const where = { AND: [{ patientId }, (0, context_1.facilityScope)(ctx)] };
    const [data, total] = await Promise.all([
        ctx.db.visit.findMany({
            where,
            ...(0, http_1.paginate)(p),
            orderBy: { date: 'desc' },
            include: {
                ...(withEmr ? { ayurvedicEMR: true, diagnosis: true } : {}),
                prescription: { include: { items: { include: { inventory: true } } } },
            },
        }),
        ctx.db.visit.count({ where }),
    ]);
    await (0, audit_1.audit)(ctx, { action: 'patient.history.view', entityType: 'Patient', entityId: patientId, metadata: { page: p.page } });
    return { data, meta: (0, http_1.pageMeta)(p, total) };
}
