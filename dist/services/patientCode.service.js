"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.BRANCH_CODE_RE = void 0;
exports.formatPatientCode = formatPatientCode;
exports.normalizeCode = normalizeCode;
exports.branchCodeCandidates = branchCodeCandidates;
exports.pickBranchCode = pickBranchCode;
exports.allocatePatientCode = allocatePatientCode;
const errors_1 = require("../lib/errors");
const time_1 = require("../lib/time");
/**
 * Patient IDs: <branch code>-<year registered>-<number>, e.g. MAI-2026-0001.
 * The number restarts every year for each branch code; IDs never change and are never reused.
 */
/** A branch code: 2–5 capital letters or digits, starting with a letter (no dashes: they separate the ID's parts). */
exports.BRANCH_CODE_RE = /^[A-Z][A-Z0-9]{1,4}$/;
/** "MAI", 2026, 7 → "MAI-2026-0007" (numbers past 9999 simply get longer). */
function formatPatientCode(prefix, year, n) {
    return `${prefix}-${year}-${String(n).padStart(4, '0')}`;
}
/** Upper-case letters and digits only: "mai-2026-0012" and "MAI 2026 0012" both become "MAI20260012". */
function normalizeCode(value) {
    return value.toUpperCase().replace(/[^A-Z0-9]/g, '');
}
/**
 * Codes to try for a branch name, best first: the first three letters ("Main Clinic" → MAI), then
 * forms using the next word ("Main Road" → MAR), then other letters, then numbers (MA2, MA3, …).
 */
function branchCodeCandidates(name) {
    const words = name.toUpperCase().replace(/[^A-Z]+/g, ' ').trim().split(' ').filter(Boolean);
    const letters = words.join('');
    const base = (letters || 'BRN').slice(0, 3).padEnd(3, 'X');
    const out = [base];
    if (words.length >= 2)
        out.push(words[0].slice(0, 2).padEnd(2, 'X') + words[1][0]);
    if (words.length >= 3)
        out.push(words[0][0] + words[1][0] + words[2][0]);
    for (const l of letters.slice(3))
        out.push(base.slice(0, 2) + l);
    for (let n = 2; n <= 99; n++)
        out.push(base.slice(0, 2) + n);
    for (let n = 100; n <= 999; n++)
        out.push(base[0] + n);
    return [...new Set(out)].filter((c) => exports.BRANCH_CODE_RE.test(c));
}
/** The first code for a branch called `name` that the clinic's other branches do not use. */
function pickBranchCode(name, takenCodes) {
    const taken = new Set(takenCodes);
    const free = branchCodeCandidates(name).find((c) => !taken.has(c));
    if (!free)
        throw new Error('No free branch code');
    return free;
}
/**
 * Hands out the next patient ID for a branch, in the clinic's timezone year. The counter row is
 * locked by the upsert until the transaction ends, so two registrations at once get different numbers,
 * and a rolled-back registration does not use one up.
 */
async function allocatePatientCode(db, opts) {
    const facility = await db.facility.findFirst({
        where: { id: opts.facilityId, organizationId: opts.organizationId },
        select: { id: true, code: true },
    });
    if (!facility)
        throw new errors_1.NotFoundError('Branch');
    const year = (0, time_1.zonedParts)(opts.now ?? new Date(), opts.timeZone).year;
    const rows = await db.$queryRaw `
    INSERT INTO "PatientCodeSequence" ("organizationId", "prefix", "year", "lastNumber")
    VALUES (${opts.organizationId}, ${facility.code}, ${year}, 1)
    ON CONFLICT ("organizationId", "prefix", "year")
    DO UPDATE SET "lastNumber" = "PatientCodeSequence"."lastNumber" + 1
    RETURNING "lastNumber"`;
    return { patientCode: formatPatientCode(facility.code, year, rows[0].lastNumber), registeredFacilityId: facility.id };
}
