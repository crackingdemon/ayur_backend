import { beforeAll, describe, expect, it } from 'vitest';
import { addStaff, book, createPatient, day, signupClinic, type Clinic, type Staff } from './helpers';
import { weekdayOf, zonedParts } from '../src/lib/time';

/** Rules behind the desk's booking screen: no past bookings, the Vaidya's day, phone checks. */
describe('booking desk', () => {
  let C: Clinic;
  let vd: Staff; // works at both branches
  let rec: Staff; // front desk, main branch only
  let branch2: string;

  beforeAll(async () => {
    C = await signupClinic('Desk Clinic');
    const b2 = await C.admin.post('/api/facilities').send({ name: 'Second Branch', type: 'CLINIC' });
    expect(b2.status).toBe(201);
    branch2 = b2.body.id;
    vd = await addStaff(C, 'DOCTOR', { name: 'Vd Desk', facilityIds: [C.mainFacilityId, branch2] });
    rec = await addStaff(C, 'RECEPTIONIST', { facilityIds: [C.mainFacilityId] });
  });

  describe('no bookings in the past', () => {
    it('refuses an earlier date, even when forced', async () => {
      const res = await book(rec.agent, { doctorId: vd.id, date: day(-1), time: '10:00', facilityId: C.mainFacilityId, force: true, allowPast: true });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('DATE_IN_PAST');
    });

    it('asks before recording an earlier time today, then records it when confirmed', async () => {
      const nowMin = (() => { const p = zonedParts(new Date(), 'Asia/Kolkata'); return p.hour * 60 + p.minute; })();
      if (nowMin < 10) return; // just after midnight there is no "earlier today"
      const asked = await book(rec.agent, { doctorId: vd.id, date: day(0), time: '00:00', facilityId: C.mainFacilityId });
      expect(asked.status).toBe(409);
      expect(asked.body.code).toBe('TIME_PASSED');
      // `force` (double-booking) does not silently cover a past time.
      expect((await book(rec.agent, { doctorId: vd.id, date: day(0), time: '00:00', facilityId: C.mainFacilityId, force: true })).body.code).toBe('TIME_PASSED');
      const recorded = await book(rec.agent, { doctorId: vd.id, date: day(0), time: '00:00', facilityId: C.mainFacilityId, allowPast: true });
      expect(recorded.status).toBe(201);
    });

    it('a move to the past is refused; changing only the length of a visit is not', async () => {
      const v = await book(rec.agent, { doctorId: vd.id, date: day(5), time: '15:00', facilityId: C.mainFacilityId });
      expect(v.status).toBe(201);
      const back = await rec.agent.put(`/api/appointments/${v.body.id}/schedule`).send({ date: day(-2), time: '15:00', duration: 15, reason: 'wrong day' });
      expect(back.body.code).toBe('DATE_IN_PAST');
      const longer = await rec.agent.put(`/api/appointments/${v.body.id}/schedule`).send({ date: day(5), time: '15:00', duration: 30, reason: 'longer' });
      expect(longer.status).toBe(200);
    });
  });

  describe("a Vaidya's day", () => {
    it('shows hours, bookings at every branch, and hides patients of branches the caller cannot see', async () => {
      const d = day(9);
      const set = await C.admin.put(`/api/users/${vd.id}/schedule`).send({
        facilityId: C.mainFacilityId,
        blocks: [{ dayOfWeek: weekdayOf(d), start: '09:00', end: '13:00' }],
      });
      expect(set.status).toBe(200);
      await C.admin.put(`/api/users/${vd.id}/schedule`).send({ facilityId: branch2, blocks: [{ dayOfWeek: weekdayOf(d), start: '14:00', end: '18:00' }] });

      const here = await book(rec.agent, { doctorId: vd.id, date: d, time: '10:00', duration: 30, facilityId: C.mainFacilityId, name: 'Asha Main' });
      expect(here.status).toBe(201);
      const there = await book(C.admin, { doctorId: vd.id, date: d, time: '15:00', duration: 20, facilityId: branch2, name: 'Ravi Second' });
      expect(there.status).toBe(201);

      const res = await rec.agent.get(`/api/appointments/doctor-day?doctorId=${vd.id}&date=${d}&facilityId=${C.mainFacilityId}`);
      expect(res.status).toBe(200);
      expect(res.body.hasSchedule).toBe(true);
      expect(res.body.workingHours).toEqual([{ start: 540, end: 780 }]);
      expect(res.body.booked).toHaveLength(2);
      const [a, b] = res.body.booked;
      expect(a).toMatchObject({ start: 600, end: 630, time: '10:00', patientName: 'Asha Main', otherBranch: false });
      expect(b).toMatchObject({ start: 900, end: 920, patientName: null, id: null, otherBranch: true });
    });

    it('without any working hours the whole day is open', async () => {
      const free = await addStaff(C, 'DOCTOR', { name: 'Vd Free' });
      const res = await rec.agent.get(`/api/appointments/doctor-day?doctorId=${free.id}&date=${day(3)}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ hasSchedule: false, workingHours: [], booked: [] });
    });

    it('is not available for a branch the caller cannot see, or for a non-clinician', async () => {
      expect((await rec.agent.get(`/api/appointments/doctor-day?doctorId=${vd.id}&date=${day(3)}&facilityId=${branch2}`)).status).toBe(403);
      expect((await rec.agent.get(`/api/appointments/doctor-day?doctorId=${rec.id}&date=${day(3)}`)).status).toBe(404);
    });
  });

  describe('phone numbers', () => {
    it('finds a patient by phone whatever the spacing', async () => {
      const made = await C.admin.post('/api/patients').send({ name: 'Spaced Phone', age: 30, gender: 'Male', phone: '+91 98111 22333' });
      expect(made.status).toBe(201);
      for (const q of ['9811122333', '98111-22333', '+91 9811122333']) {
        const res = await rec.agent.get(`/api/patients?search=${encodeURIComponent(q)}`);
        expect(res.body.data.map((p: { id: string }) => p.id)).toContain(made.body.id);
      }
      // A name search is not affected.
      expect((await rec.agent.get('/api/patients?search=Spaced')).body.data).toHaveLength(1);
    });

    it('refuses a new patient with an invalid phone', async () => {
      const res = await rec.agent.post('/api/appointments').send({
        isNewPatient: true, name: 'Bad Phone', age: 30, gender: 'Female', phone: '12ab',
        date: day(4), time: '10:00', duration: 15, reason: 'x', source: 'walk-in', doctorId: vd.id, facilityId: C.mainFacilityId,
      });
      expect(res.status).toBe(400);
    });

    it('still books an existing patient', async () => {
      const p = await createPatient(C.admin);
      expect((await book(rec.agent, { doctorId: vd.id, patientId: p.id, date: day(9), time: '11:00', facilityId: C.mainFacilityId })).status).toBe(201);
    });
  });
});
