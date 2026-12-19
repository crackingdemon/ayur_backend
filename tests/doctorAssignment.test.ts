import { beforeAll, describe, expect, it } from 'vitest';
import { addStaff, book, createPatient, day, signupClinic, type Clinic, type Staff } from './helpers';
import { weekdayOf } from '../src/lib/time';
import { prisma } from '../src/lib/prisma';

describe('doctor assignment', () => {
  let C: Clinic;
  let doc: Staff; // DOCTOR at main branch
  let doc2: Staff; // DOCTOR at main branch
  let rec: Staff; // RECEPTIONIST (not a clinician)
  let branch2: string;
  let doc2OnlyBranch2: Staff;

  beforeAll(async () => {
    C = await signupClinic('Assign Clinic');
    doc = await addStaff(C, 'DOCTOR', { name: 'Dr One' });
    doc2 = await addStaff(C, 'DOCTOR', { name: 'Dr Two' });
    rec = await addStaff(C, 'RECEPTIONIST');
    const b2 = await C.admin.post('/api/facilities').send({ name: 'Branch Two', type: 'CLINIC' });
    expect(b2.status).toBe(201);
    branch2 = b2.body.id;
    doc2OnlyBranch2 = await addStaff(C, 'DOCTOR', { facilityIds: [branch2], name: 'Dr Branch2' });
  });

  describe('who can be assigned', () => {
    it('the clinic founder (ADMIN + clinician) is bookable', async () => {
      const res = await book(C.admin, { doctorId: C.adminId, time: '08:00', facilityId: C.mainFacilityId });
      expect(res.status).toBe(201);
      expect(res.body.doctorId).toBe(C.adminId);
    });

    it('a receptionist (not a clinician) is refused', async () => {
      const res = await book(C.admin, { doctorId: rec.id, facilityId: C.mainFacilityId });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('NOT_CLINICIAN');
    });

    it('a doctor without access to the branch is refused', async () => {
      const res = await book(C.admin, { doctorId: doc2OnlyBranch2.id, facilityId: C.mainFacilityId });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('DOCTOR_NOT_AT_BRANCH');
      const ok = await book(C.admin, { doctorId: doc2OnlyBranch2.id, facilityId: branch2, time: '11:00' });
      expect(ok.status).toBe(201);
      expect(ok.body.facilityId).toBe(branch2);
    });

    it('a suspended doctor is refused', async () => {
      const temp = await addStaff(C, 'DOCTOR');
      await C.admin.patch(`/api/users/${temp.id}`).send({ status: 'SUSPENDED' });
      const res = await book(C.admin, { doctorId: temp.id, facilityId: C.mainFacilityId });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('DOCTOR_INACTIVE');
    });

    it('/users/doctors lists clinicians only, with their branch access', async () => {
      const res = await rec.agent.get('/api/users/doctors');
      expect(res.status).toBe(200);
      const ids = res.body.map((d: { id: string }) => d.id);
      expect(ids).toEqual(expect.arrayContaining([C.adminId, doc.id, doc2.id, doc2OnlyBranch2.id]));
      expect(ids).not.toContain(rec.id);
      const b2doc = res.body.find((d: { id: string }) => d.id === doc2OnlyBranch2.id);
      expect(b2doc.facilityAccess.map((f: { facilityId: string }) => f.facilityId)).toEqual([branch2]);
    });

    it('a branch must be chosen when the user can see several', async () => {
      const res = await C.admin.post('/api/appointments').send({
        isNewPatient: true, name: 'No Branch', age: 30, gender: 'Male', phone: '9999999999',
        date: day(1), time: '12:00', duration: 15, reason: 'x', source: 'Walk-in', doctorId: C.adminId,
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('BRANCH_REQUIRED');
    });
  });

  describe('double booking', () => {
    it('overlap → 409 with details; force books anyway', async () => {
      const first = await book(C.admin, { doctorId: doc.id, date: day(2), time: '10:00', duration: 30, facilityId: C.mainFacilityId });
      expect(first.status).toBe(201);
      const clash = await book(C.admin, { doctorId: doc.id, date: day(2), time: '10:15', duration: 15, facilityId: C.mainFacilityId });
      expect(clash.status).toBe(409);
      expect(clash.body.code).toBe('DOCTOR_SLOT_CONFLICT');
      expect(clash.body.details.canForce).toBe(true);
      const adjacent = await book(C.admin, { doctorId: doc.id, date: day(2), time: '10:30', duration: 15, facilityId: C.mainFacilityId });
      expect(adjacent.status).toBe(201);
      const forced = await book(C.admin, { doctorId: doc.id, date: day(2), time: '10:15', duration: 15, facilityId: C.mainFacilityId, force: true });
      expect(forced.status).toBe(201);
    });

    it('two simultaneous bookings for the same slot: exactly one wins', async () => {
      const results = await Promise.all(
        [rec.agent, C.admin, rec.agent, C.admin].map((agent) =>
          book(agent, { doctorId: doc2.id, date: day(3), time: '15:00', duration: 20, facilityId: C.mainFacilityId }),
        ),
      );
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([201, 409, 409, 409]);
      const count = await prisma.visit.count({ where: { doctorId: doc2.id, status: { not: 'Cancelled' } } });
      expect(count).toBe(1);
    });

    it('cancelled visits free the slot; restoring re-checks it', async () => {
      const v = await book(C.admin, { doctorId: doc2.id, date: day(4), time: '09:00', facilityId: C.mainFacilityId });
      await C.admin.put(`/api/appointments/${v.body.id}/status`).send({ status: 'Cancelled' });
      const replacement = await book(C.admin, { doctorId: doc2.id, date: day(4), time: '09:00', facilityId: C.mainFacilityId });
      expect(replacement.status).toBe(201);
      const restore = await C.admin.put(`/api/appointments/${v.body.id}/status`).send({ status: 'Scheduled' });
      expect(restore.status).toBe(409);
      expect(restore.body.code).toBe('DOCTOR_SLOT_CONFLICT');
    });
  });

  describe('schedules and leave', () => {
    it('booking outside working hours → 409 OUTSIDE_SCHEDULE (forceable)', async () => {
      const d = day(5);
      const set = await C.admin.put(`/api/users/${doc.id}/schedule`).send({
        facilityId: C.mainFacilityId,
        blocks: [{ dayOfWeek: weekdayOf(d), start: '09:00', end: '13:00' }],
      });
      expect(set.status).toBe(200);
      expect((await book(C.admin, { doctorId: doc.id, date: d, time: '09:30', facilityId: C.mainFacilityId })).status).toBe(201);
      const late = await book(C.admin, { doctorId: doc.id, date: d, time: '12:50', duration: 20, facilityId: C.mainFacilityId });
      expect(late.status).toBe(409);
      expect(late.body.code).toBe('OUTSIDE_SCHEDULE');
      const forced = await book(C.admin, { doctorId: doc.id, date: d, time: '12:50', duration: 20, facilityId: C.mainFacilityId, force: true });
      expect(forced.status).toBe(201);
    });

    it('a doctor can set their own schedule but not someone else\'s', async () => {
      const own = await doc2.agent.put(`/api/users/${doc2.id}/schedule`).send({ facilityId: C.mainFacilityId, blocks: [{ dayOfWeek: 1, start: '10:00', end: '14:00' }] });
      expect(own.status).toBe(200);
      const other = await doc2.agent.put(`/api/users/${doc.id}/schedule`).send({ facilityId: C.mainFacilityId, blocks: [] });
      expect(other.status).toBe(403);
      const overlapping = await doc2.agent.put(`/api/users/${doc2.id}/schedule`).send({
        facilityId: C.mainFacilityId,
        blocks: [{ dayOfWeek: 1, start: '10:00', end: '12:00' }, { dayOfWeek: 1, start: '11:00', end: '13:00' }],
      });
      expect(overlapping.status).toBe(400);
    });

    it('leave blocks booking even with force, and reports existing appointments', async () => {
      const d = day(6);
      const existing = await book(C.admin, { doctorId: doc2.id, date: d, time: '10:00', facilityId: C.mainFacilityId, force: true });
      expect(existing.status).toBe(201);
      const leave = await doc2.agent.post(`/api/users/${doc2.id}/leaves`).send({ startDate: d, endDate: d, reason: 'Conference' });
      expect(leave.status).toBe(201);
      expect(leave.body.conflictingAppointments.map((v: { id: string }) => v.id)).toContain(existing.body.id);
      const blocked = await book(C.admin, { doctorId: doc2.id, date: d, time: '16:00', facilityId: C.mainFacilityId, force: true });
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe('DOCTOR_ON_LEAVE');
    });
  });

  describe('reassignment', () => {
    let r1: Staff;
    let r2: Staff;
    beforeAll(async () => {
      r1 = await addStaff(C, 'DOCTOR', { name: 'Dr R1' });
      r2 = await addStaff(C, 'DOCTOR', { name: 'Dr R2' });
    });

    it('admin/reception reassign with a reason (audited); doctors take over or hand over their own visits', async () => {
      const v = await book(C.admin, { doctorId: r1.id, date: day(7), time: '10:00', facilityId: C.mainFacilityId });
      expect(v.status).toBe(201);
      const noReason = await rec.agent.put(`/api/appointments/${v.body.id}/doctor`).send({ doctorId: r2.id });
      expect(noReason.status).toBe(400);
      const byRec = await rec.agent.put(`/api/appointments/${v.body.id}/doctor`).send({ doctorId: r2.id, reason: 'Dr R1 is delayed' });
      expect(byRec.status).toBe(200);
      expect(byRec.body.doctorId).toBe(r2.id);

      // r1 is not on this visit: may take it, may not push it to a third doctor.
      const pushToOther = await r1.agent.put(`/api/appointments/${v.body.id}/doctor`).send({ doctorId: C.adminId, reason: 'not mine' });
      expect(pushToOther.status).toBe(403);
      expect(pushToOther.body.code).toBe('DOCTOR_SELF_ONLY');
      // r2 (assigned) hands the visit to a colleague.
      const handOver = await r2.agent.put(`/api/appointments/${v.body.id}/doctor`).send({ doctorId: r1.id, reason: 'R1 knows this patient' });
      expect(handOver.status).toBe(200);
      expect(handOver.body.doctorId).toBe(r1.id);
      const takeOver = await r2.agent.put(`/api/appointments/${v.body.id}/doctor`).send({ doctorId: r2.id, reason: 'taking it back' });
      expect(takeOver.status).toBe(200);

      const log = await prisma.auditLog.findMany({ where: { entityId: v.body.id, action: 'visit.reassign' } });
      expect(log).toHaveLength(3);
      expect((log[0].metadata as { reason: string }).reason).toBeTruthy();
    });

    it('reassigning into a clash needs force; to a non-clinician or other-branch doctor is refused', async () => {
      const busy = await book(C.admin, { doctorId: r2.id, date: day(8), time: '10:00', facilityId: C.mainFacilityId });
      expect(busy.status).toBe(201);
      const v = await book(C.admin, { doctorId: r1.id, date: day(8), time: '10:00', facilityId: C.mainFacilityId });
      expect(v.status).toBe(201);
      const clash = await C.admin.put(`/api/appointments/${v.body.id}/doctor`).send({ doctorId: r2.id, reason: 'swap' });
      expect(clash.body.code).toBe('DOCTOR_SLOT_CONFLICT');
      expect((await C.admin.put(`/api/appointments/${v.body.id}/doctor`).send({ doctorId: rec.id, reason: 'xyz' })).body.code).toBe('NOT_CLINICIAN');
      expect((await C.admin.put(`/api/appointments/${v.body.id}/doctor`).send({ doctorId: doc2OnlyBranch2.id, reason: 'xyz' })).body.code).toBe(
        'DOCTOR_NOT_AT_BRANCH',
      );
      const forced = await C.admin.put(`/api/appointments/${v.body.id}/doctor`).send({ doctorId: r2.id, reason: 'swap', force: true });
      expect(forced.status).toBe(200);
    });
  });

  describe('visit lifecycle and clinical locks', () => {
    let visitId: string;
    let patientId: string;

    beforeAll(async () => {
      const p = await createPatient(C.admin);
      patientId = p.id;
      const v = await book(C.admin, { doctorId: doc.id, patientId, date: day(0), time: '23:00', facilityId: C.mainFacilityId, force: true, allowPast: true });
      expect(v.status).toBe(201);
      visitId = v.body.id;
    });

    it('only the assigned doctor (or admin) writes notes; others get 403', async () => {
      const other = await doc2.agent.put(`/api/patients/${patientId}/visits/${visitId}/diagnosis`).send({ provisional: 'Amavata' });
      expect(other.status).toBe(403);
      expect(other.body.code).toBe('NOT_ASSIGNED_DOCTOR');
      const mine = await doc.agent.put(`/api/patients/${patientId}/visits/${visitId}/diagnosis`).send({ provisional: 'Amavata' });
      expect(mine.status).toBe(200);
      const rx = await doc2.agent.post(`/api/prescriptions/visit/${visitId}`).send({ items: [] });
      expect(rx.status).toBe(403);
    });

    it('notes are written to the visit in the URL only, and it must belong to the patient in the URL', async () => {
      const otherPatient = await createPatient(C.admin);
      const res = await doc.agent.put(`/api/patients/${otherPatient.id}/visits/${visitId}/diagnosis`).send({ provisional: 'x' });
      expect(res.status).toBe(404);
    });

    it('invalid transitions are refused; doctors cannot move other doctors\' visits', async () => {
      const jump = await C.admin.put(`/api/appointments/${visitId}/status`).send({ status: 'Completed' });
      expect(jump.status).toBe(409);
      expect(jump.body.code).toBe('INVALID_TRANSITION');
      expect((await doc2.agent.put(`/api/appointments/${visitId}/status`).send({ status: 'Waiting' })).status).toBe(403);
    });

    it('completing locks the record; reopening needs a reason and is audited', async () => {
      expect((await rec.agent.put(`/api/appointments/${visitId}/status`).send({ status: 'Waiting' })).status).toBe(200);
      expect((await doc.agent.put(`/api/appointments/${visitId}/status`).send({ status: 'In Consultation' })).status).toBe(200);
      const recCompletes = await rec.agent.put(`/api/appointments/${visitId}/status`).send({ status: 'Completed' });
      expect(recCompletes.status).toBe(403);
      expect((await doc.agent.put(`/api/appointments/${visitId}/status`).send({ status: 'Completed' })).status).toBe(200);

      const locked = await doc.agent.put(`/api/patients/${patientId}/visits/${visitId}/diagnosis`).send({ provisional: 'changed' });
      expect(locked.status).toBe(409);
      expect(locked.body.code).toBe('VISIT_LOCKED');

      const noReason = await doc.agent.put(`/api/appointments/${visitId}/status`).send({ status: 'In Consultation' });
      expect(noReason.status).toBe(400);
      const reopen = await doc.agent.put(`/api/appointments/${visitId}/status`).send({ status: 'In Consultation', reason: 'Add lab result' });
      expect(reopen.status).toBe(200);
      expect(await prisma.auditLog.count({ where: { entityId: visitId, action: 'visit.reopen' } })).toBe(1);
      expect((await doc.agent.put(`/api/patients/${patientId}/visits/${visitId}/diagnosis`).send({ provisional: 'changed' })).status).toBe(200);
    });

    it('every note change keeps before/after (version history)', async () => {
      const rows = await prisma.auditLog.findMany({ where: { entityId: visitId, entityType: 'diagnosis' }, orderBy: { createdAt: 'asc' } });
      expect(rows.length).toBeGreaterThanOrEqual(2);
      const last = rows[rows.length - 1].changes as { before: { provisional: string }; after: { provisional: string } };
      expect(last.before.provisional).toBe('Amavata');
      expect(last.after.provisional).toBe('changed');
    });

    it('"my appointments" returns only the doctor\'s own visits', async () => {
      const res = await doc.agent.get(`/api/appointments/today?doctorId=me&date=${day(2)}`);
      expect(res.status).toBe(200);
      const rows = Array.isArray(res.body) ? res.body : res.body.data;
      expect(rows.length).toBeGreaterThan(0);
      for (const v of rows) expect(v.doctorId).toBe(doc.id);
    });
  });

  describe('rescheduling', () => {
    let mover: Staff; // no working hours set: any time is inside their schedule
    beforeAll(async () => {
      mover = await addStaff(C, 'DOCTOR', { name: 'Dr Mover' });
    });
    const move = (agent: Staff['agent'], id: string, body: Record<string, unknown>) => agent.put(`/api/appointments/${id}/schedule`).send(body);

    it('front desk moves time and length with a reason; doctor hours and clashes are checked; audited', async () => {
      const v = await book(C.admin, { doctorId: mover.id, date: day(20), time: '10:00', duration: 15, facilityId: C.mainFacilityId });
      expect(v.status).toBe(201);
      expect((await move(rec.agent, v.body.id, { date: day(20), time: '11:00', duration: 30 })).status).toBe(400); // no reason
      expect((await move(rec.agent, v.body.id, { date: day(20), time: '10:00', duration: 15, reason: 'same' })).body.code).toBe('NO_CHANGE');

      const other = await book(C.admin, { doctorId: mover.id, date: day(21), time: '09:00', duration: 30, facilityId: C.mainFacilityId });
      expect(other.status).toBe(201);
      const clash = await move(rec.agent, v.body.id, { date: day(21), time: '09:15', duration: 15, reason: 'patient asked' });
      expect(clash.status).toBe(409);
      expect(clash.body.code).toBe('DOCTOR_SLOT_CONFLICT');
      const forced = await move(rec.agent, v.body.id, { date: day(21), time: '09:15', duration: 15, reason: 'patient asked', force: true });
      expect(forced.status).toBe(200);

      const moved = await move(rec.agent, v.body.id, { date: day(22), time: '16:30', duration: 45, reason: 'patient asked' });
      expect(moved.status).toBe(200);
      expect(moved.body).toMatchObject({ duration: 45, doctorId: mover.id, status: 'Scheduled' });
      const onDay = await rec.agent.get(`/api/appointments/today?date=${day(22)}`);
      expect(onDay.body.some((x: { id: string }) => x.id === v.body.id)).toBe(true);
      const log = await prisma.auditLog.findMany({ where: { entityId: v.body.id, action: 'appointment.reschedule' }, orderBy: { createdAt: 'asc' } });
      expect(log).toHaveLength(2);
      expect((log[1].changes as { after: { local: string } }).after.local).toBe(`${day(22)} 16:30`);
      expect((log[1].metadata as { reason: string }).reason).toBe('patient asked');
    });

    it('moving to another branch needs the doctor to work there', async () => {
      const v = await book(C.admin, { doctorId: mover.id, date: day(23), time: '10:00', facilityId: C.mainFacilityId });
      const refused = await move(C.admin, v.body.id, { date: day(23), time: '10:00', duration: 15, facilityId: branch2, reason: 'branch change' });
      expect(refused.body.code).toBe('DOCTOR_NOT_AT_BRANCH');
      const v2 = await book(C.admin, { doctorId: C.adminId, date: day(23), time: '12:00', facilityId: C.mainFacilityId });
      const ok = await move(C.admin, v2.body.id, { date: day(23), time: '12:00', duration: 15, facilityId: branch2, reason: 'branch change' });
      expect(ok.status).toBe(200);
      expect(ok.body.facilityId).toBe(branch2);
    });

    it('only scheduled visits move; a doctor can move only their own', async () => {
      const v = await book(C.admin, { doctorId: mover.id, date: day(24), time: '10:00', facilityId: C.mainFacilityId });
      expect((await move(doc2.agent, v.body.id, { date: day(24), time: '11:00', duration: 15, reason: 'not mine' })).body.code).toBe('NOT_ASSIGNED_DOCTOR');
      expect((await move(mover.agent, v.body.id, { date: day(24), time: '11:00', duration: 15, reason: 'running late' })).status).toBe(200);
      await rec.agent.put(`/api/appointments/${v.body.id}/status`).send({ status: 'Waiting' });
      expect((await move(rec.agent, v.body.id, { date: day(24), time: '12:00', duration: 15, reason: 'later' })).body.code).toBe('NOT_RESCHEDULABLE');
      await rec.agent.put(`/api/appointments/${v.body.id}/status`).send({ status: 'Cancelled' });
      expect((await move(rec.agent, v.body.id, { date: day(24), time: '12:00', duration: 15, reason: 'later' })).body.code).toBe('NOT_RESCHEDULABLE');
      const pharm = await addStaff(C, 'PHARMACIST');
      expect((await move(pharm.agent, v.body.id, { date: day(24), time: '12:00', duration: 15, reason: 'later' })).status).toBe(403);
    });

    it('another clinic cannot move it', async () => {
      const v = await book(C.admin, { doctorId: mover.id, date: day(25), time: '10:00', facilityId: C.mainFacilityId });
      const other = await signupClinic();
      expect((await move(other.admin, v.body.id, { date: day(25), time: '11:00', duration: 15, reason: 'nope' })).status).toBe(404);
    });
  });
});
