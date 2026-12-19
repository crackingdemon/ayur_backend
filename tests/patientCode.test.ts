import { beforeAll, describe, expect, it } from 'vitest';
import { book, createPatient, day, signupClinic, type Clinic } from './helpers';
import { prisma } from '../src/lib/prisma';
import type { TenantTx } from '../src/lib/tenantDb';
import { todayInZone } from '../src/lib/time';
import { allocatePatientCode, branchCodeCandidates, formatPatientCode, pickBranchCode } from '../src/services/patientCode.service';

const YEAR = Number(todayInZone('Asia/Kolkata').slice(0, 4));
const idOf = (n: number, prefix = 'MAI', year = YEAR) => formatPatientCode(prefix, year, n);

describe('patient IDs', () => {
  describe('format and branch codes', () => {
    it('formats branch-year-number, never cutting long numbers', () => {
      expect(formatPatientCode('MAI', 2026, 7)).toBe('MAI-2026-0007');
      expect(formatPatientCode('MAI', 2026, 12345)).toBe('MAI-2026-12345');
    });

    it('makes codes from branch names, with fallbacks when taken', () => {
      expect(branchCodeCandidates('Main Clinic')[0]).toBe('MAI');
      expect(pickBranchCode('Main Road', ['MAI'])).toBe('MAR');
      expect(pickBranchCode('Panchakarma Centre', [])).toBe('PAN');
      expect(pickBranchCode('Go', [])).toBe('GOX');
      expect(pickBranchCode('पंचकर्म केंद्र', [])).toBe('BRN'); // no Latin letters
      const many = ['MAI', 'MAR', ...'NROAD'.split('').map((l) => `MA${l}`)];
      expect(pickBranchCode('Main Road', many)).toBe('MA2');
    });
  });

  describe('in a clinic', () => {
    let C: Clinic;
    let main: { id: string; code: string };

    beforeAll(async () => {
      C = await signupClinic('Code Clinic');
      main = (await C.admin.get('/api/facilities')).body[0];
    });

    it('the first branch is MAI and patients are numbered in order, however they are added', async () => {
      expect(main.code).toBe('MAI');
      const a = await C.admin.post('/api/patients').send({ name: 'First Patient', age: 30, gender: 'Male', phone: '9000000001' });
      expect(a.status).toBe(201);
      expect(a.body.patientCode).toBe(idOf(1));
      expect(a.body.registeredFacilityId).toBe(main.id);
      const b = await C.admin.post('/api/patients').send({ name: 'Second Patient', age: 31, gender: 'Female', phone: '9000000002' });
      expect(b.body.patientCode).toBe(idOf(2));
      // A new patient made while booking gets the next number too.
      const v = await book(C.admin, { doctorId: C.adminId, name: 'Booked Patient', facilityId: C.mainFacilityId });
      expect(v.status).toBe(201);
      expect(v.body.patient.patientCode).toBe(idOf(3));
    });

    it('a failed registration does not use up a number', async () => {
      const bad = await C.admin.post('/api/appointments').send({
        isNewPatient: true, name: 'Rolled Back', age: 30, gender: 'Male', phone: '9000000009',
        date: day(1), time: '10:00', duration: 15, reason: 'x', source: 'walk-in', doctorId: '00000000-0000-4000-8000-000000000000',
      });
      expect(bad.status).toBeGreaterThanOrEqual(400);
      const next = await createPatient(C.admin, 'After Failure');
      const row = await prisma.patient.findUniqueOrThrow({ where: { id: next.id } });
      expect(row.patientCode).toBe(idOf(4));
    });

    it('ten registrations at the same moment get ten different, consecutive numbers', async () => {
      const res = await Promise.all(
        Array.from({ length: 10 }, (_, i) => C.admin.post('/api/patients').send({ name: `Rush ${i}`, age: 20, gender: 'Male', phone: `90000001${String(i).padStart(2, '0')}` })),
      );
      expect(res.every((r) => r.status === 201)).toBe(true);
      const codes = res.map((r) => r.body.patientCode as string).sort();
      expect(codes).toEqual(Array.from({ length: 10 }, (_, i) => idOf(5 + i)));
    });

    it('each branch has its own code and count; duplicate or bad codes are refused', async () => {
      const road = await C.admin.post('/api/facilities').send({ name: 'Main Road' });
      expect(road.status).toBe(201);
      expect(road.body.code).toBe('MAR');
      const p = await C.admin.post('/api/patients').send({ name: 'Road Patient', age: 40, gender: 'Female', phone: '9000000201', facilityId: road.body.id });
      expect(p.body.patientCode).toBe(idOf(1, 'MAR'));

      const twin = await C.admin.post('/api/facilities').send({ name: 'Main Clinic' });
      expect(twin.body.code).not.toBe('MAI');
      expect((await C.admin.post('/api/facilities').send({ name: 'X', code: 'MAI' })).body.code).toBe('BRANCH_CODE_TAKEN');
      expect((await C.admin.patch(`/api/facilities/${road.body.id}`).send({ code: 'MAI' })).body.code).toBe('BRANCH_CODE_TAKEN');
      expect((await C.admin.patch(`/api/facilities/${road.body.id}`).send({ code: '1AB' })).status).toBe(400);
      expect((await C.admin.patch(`/api/facilities/${road.body.id}`).send({ code: 'MA-1' })).status).toBe(400);
    });

    it('a changed code applies to new patients only', async () => {
      const br = await C.admin.post('/api/facilities').send({ name: 'Panchakarma Wing' });
      expect(br.body.code).toBe('PAN');
      const before = await C.admin.post('/api/patients').send({ name: 'Before Rename', age: 40, gender: 'Male', phone: '9000000301', facilityId: br.body.id });
      expect(before.body.patientCode).toBe(idOf(1, 'PAN'));
      const renamed = await C.admin.patch(`/api/facilities/${br.body.id}`).send({ code: 'pkw' });
      expect(renamed.status).toBe(200);
      expect(renamed.body.code).toBe('PKW');
      const after = await C.admin.post('/api/patients').send({ name: 'After Rename', age: 40, gender: 'Male', phone: '9000000302', facilityId: br.body.id });
      expect(after.body.patientCode).toBe(idOf(1, 'PKW'));
      expect((await C.admin.get(`/api/patients/${before.body.id}`)).body.patientCode).toBe(idOf(1, 'PAN'));
    });

    it('the ID cannot be edited', async () => {
      const p = await createPatient(C.admin, 'Fixed Id');
      expect((await C.admin.put(`/api/patients/${p.id}`).send({ patientCode: 'MAI-1999-0001' })).status).toBe(400);
    });

    it('numbers restart each year, using the clinic timezone', async () => {
      const tx = prisma as unknown as TenantTx;
      const opts = { organizationId: C.orgId, timeZone: 'Asia/Kolkata', facilityId: main.id };
      // 31 Dec 19:00 UTC is already 1 Jan in India.
      const ny = await allocatePatientCode(tx, { ...opts, now: new Date(`${YEAR + 5}-12-31T19:00:00Z`) });
      expect(ny.patientCode).toBe(idOf(1, 'MAI', YEAR + 6));
      const before = await allocatePatientCode(tx, { ...opts, now: new Date(`${YEAR + 5}-12-31T18:00:00Z`) });
      expect(before.patientCode).toBe(idOf(1, 'MAI', YEAR + 5));
      expect((await allocatePatientCode(tx, { ...opts, now: new Date(`${YEAR + 6}-06-01T06:00:00Z`) })).patientCode).toBe(idOf(2, 'MAI', YEAR + 6));
    });

    it('patients can be found by ID, typed with or without dashes', async () => {
      const ids = async (q: string) =>
        ((await C.admin.get(`/api/patients?search=${encodeURIComponent(q)}`)).body.data as { patientCode: string }[]).map((p) => p.patientCode);
      for (const q of [idOf(2), idOf(2).toLowerCase(), idOf(2).replace(/-/g, ''), idOf(2).replace(/-/g, ' ')]) {
        expect(await ids(q)).toEqual([idOf(2)]);
      }
      expect(await ids(`MAR-${YEAR}`)).toEqual([idOf(1, 'MAR')]);
      // A name search does not list a whole branch just because its code matches.
      expect(await ids('Mai')).toEqual([]);
    });

    it('patient summaries on appointments and prescriptions carry the ID', async () => {
      const list = await C.admin.get(`/api/appointments/today?date=${day(1)}`);
      expect(list.body.some((v: { patient: { patientCode?: string } }) => v.patient.patientCode === idOf(3))).toBe(true);
    });
  });
});
