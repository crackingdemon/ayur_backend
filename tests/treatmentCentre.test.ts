import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { addStaff, app, book, createInventory, day, signupClinic, uniq, type Agent, type Clinic, type Staff } from './helpers';
import { prisma } from '../src/lib/prisma';

/**
 * Treatment-centre Panchakarma: therapy list, therapists, rooms, sessions per
 * day with clash checks, the daily schedule, the all-or-nothing prescription
 * save, and prescription templates.
 */

async function patient(agent: Agent, name: string, gender: 'Male' | 'Female') {
  const res = await agent.post('/api/patients').send({ name, age: 45, gender, phone: '9000000001' });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

type Course = {
  id: string;
  status: string;
  days: { id: string; dayNumber: number; status: string; sessions: { id: string; name: string; status: string; completedBy: string | null; durationMinutes: number }[] }[];
};
const codes = (res: request.Response) => ((res.body.details?.warnings ?? []) as { code: string }[]).map((w) => w.code).sort();

describe('treatment centre', () => {
  let C: Clinic;
  let doc: Staff;
  let rec: Staff;
  let pharm: Staff;
  let branchB: string;
  const T: Record<string, string> = {}; // therapies
  const S: Record<string, string> = {}; // therapists
  let room1: string;
  let roomB: string;

  beforeAll(async () => {
    C = await signupClinic('Ayur Retreat');
    doc = await addStaff(C, 'DOCTOR', { name: 'Dr Vaidya' });
    rec = await addStaff(C, 'RECEPTIONIST', { name: 'Front Desk' });
    pharm = await addStaff(C, 'PHARMACIST');
    branchB = (await C.admin.post('/api/facilities').send({ name: 'Hill Branch', type: 'CLINIC' })).body.id;
  });

  describe('setup: therapy list, therapists, rooms', () => {
    it('admin builds the therapy list; everyone in Panchakarma can read it; names are unique (any case)', async () => {
      for (const [key, body] of [
        ['abhyanga', { name: 'Abhyanga', phase: 'Purvakarma', durationMinutes: 45, price: 1500, material: 'Ksheerabala taila 100 ml' }],
        ['swedana', { name: 'Swedana', phase: 'Purvakarma', durationMinutes: 20 }],
        ['shirodhara', { name: 'Shirodhara', phase: 'Pradhanakarma', durationMinutes: 60, material: 'Takra 2 L' }],
        ['basti', { name: 'Basti', phase: 'Pradhanakarma', durationMinutes: 30 }],
      ] as const) {
        const res = await C.admin.post('/api/panchakarma/therapies').send(body);
        expect(res.status, key).toBe(201);
        T[key] = res.body.id;
      }
      const list = await doc.agent.get('/api/panchakarma/therapies');
      expect(list.status).toBe(200);
      expect(list.body.map((t: { name: string }) => t.name)).toEqual(['Abhyanga', 'Basti', 'Shirodhara', 'Swedana']);
      expect(list.body[0]).toMatchObject({ phase: 'Purvakarma', durationMinutes: 45, price: 1500, material: 'Ksheerabala taila 100 ml' });
      expect((await rec.agent.get('/api/panchakarma/therapies')).status).toBe(200);
      expect((await pharm.agent.get('/api/panchakarma/therapies')).status).toBe(403);
      for (const who of [doc, rec]) {
        expect((await who.agent.post('/api/panchakarma/therapies').send({ name: 'Nasya', phase: 'Pradhanakarma', durationMinutes: 15 })).status).toBe(403);
      }
      expect((await C.admin.post('/api/panchakarma/therapies').send({ name: 'ABHYANGA', phase: 'Other', durationMinutes: 30 })).body.code).toBe('THERAPY_NAME_TAKEN');
      expect((await C.admin.post('/api/panchakarma/therapies').send({ name: 'X', phase: 'Magic', durationMinutes: 30 })).status).toBe(400);
      expect((await C.admin.post('/api/panchakarma/therapies').send({ name: 'Y', phase: 'Other', durationMinutes: 3 })).status).toBe(400);
      expect(await prisma.auditLog.count({ where: { action: 'therapy.create', organizationId: C.orgId } })).toBe(4);
    });

    it('archiving hides a therapy; restoring is refused while its name is taken', async () => {
      const nasya = await C.admin.post('/api/panchakarma/therapies').send({ name: 'Nasya', phase: 'Pradhanakarma', durationMinutes: 15 });
      expect((await C.admin.post(`/api/panchakarma/therapies/${nasya.body.id}/archive`)).body.active).toBe(false);
      expect((await doc.agent.get('/api/panchakarma/therapies')).body.some((t: { id: string }) => t.id === nasya.body.id)).toBe(false);
      expect((await C.admin.get('/api/panchakarma/therapies?includeArchived=true')).body.some((t: { id: string }) => t.id === nasya.body.id)).toBe(true);
      await C.admin.post('/api/panchakarma/therapies').send({ name: 'nasya', phase: 'Other', durationMinutes: 10 });
      expect((await C.admin.post(`/api/panchakarma/therapies/${nasya.body.id}/restore`)).body.code).toBe('THERAPY_NAME_TAKEN');
    });

    it('therapists (per branch or every branch) and rooms (per branch)', async () => {
      for (const [key, body] of [
        ['anitha', { name: 'Anitha', gender: 'Female', facilityId: C.mainFacilityId }],
        ['meena', { name: 'Meena', gender: 'Female', facilityId: null }],
        ['ravi', { name: 'Ravi', gender: 'Male', facilityId: C.mainFacilityId, phone: '9000011111' }],
        ['kiran', { name: 'Kiran', gender: 'Other', facilityId: C.mainFacilityId }],
        ['suresh', { name: 'Suresh', gender: 'Male', facilityId: branchB }],
      ] as const) {
        const res = await C.admin.post('/api/panchakarma/therapists').send(body);
        expect(res.status, key).toBe(201);
        S[key] = res.body.id;
      }
      expect((await C.admin.post('/api/panchakarma/therapists').send({ name: 'anitha', gender: 'Female' })).body.code).toBe('THERAPIST_NAME_TAKEN');
      expect((await C.admin.post('/api/panchakarma/therapists').send({ name: 'Z', gender: 'X' })).status).toBe(400);
      // A front-desk user of the main branch sees main-branch and every-branch therapists, not the other branch's.
      const seen = (await rec.agent.get('/api/panchakarma/therapists')).body.map((t: { name: string }) => t.name);
      expect(seen).toEqual(['Anitha', 'Kiran', 'Meena', 'Ravi']);

      room1 = (await C.admin.post('/api/panchakarma/rooms').send({ name: 'Room 1', facilityId: C.mainFacilityId })).body.id;
      roomB = (await C.admin.post('/api/panchakarma/rooms').send({ name: 'Room 1', facilityId: branchB })).body.id; // same name, other branch: fine
      expect(room1).toBeTruthy();
      expect(roomB).toBeTruthy();
      expect((await C.admin.post('/api/panchakarma/rooms').send({ name: 'ROOM 1', facilityId: C.mainFacilityId })).body.code).toBe('ROOM_NAME_TAKEN');
      expect((await rec.agent.get('/api/panchakarma/rooms')).body.map((r: { id: string }) => r.id)).toEqual([room1]);
    });

    it('another clinic sees none of it and cannot change it', async () => {
      const other = await signupClinic('Other Retreat');
      expect((await other.admin.get('/api/panchakarma/therapies')).body).toEqual([]);
      expect((await other.admin.get('/api/panchakarma/therapists')).body).toEqual([]);
      expect((await other.admin.put(`/api/panchakarma/therapies/${T.abhyanga}`).send({ name: 'Hacked', phase: 'Other', durationMinutes: 30 })).status).toBe(404);
      expect((await other.admin.post(`/api/panchakarma/therapists/${S.anitha}/archive`)).status).toBe(404);
    });
  });

  describe('packages and courses with therapies per day', () => {
    let pkgId: string;

    it('a package lists therapies per day; prescribing copies them; a day can be overridden or emptied', async () => {
      const pkg = await C.admin.post('/api/panchakarma/packages').send({
        name: 'Detox 3 days',
        price: 9000,
        totalDays: 3,
        days: [
          { dayNumber: 1, plan: 'Snehapana 30 ml', sessions: [{ therapyId: T.abhyanga }, { therapyId: T.swedana, durationMinutes: 25 }] },
          { dayNumber: 2, sessions: [{ therapyId: T.abhyanga }, { name: 'Steam bath', durationMinutes: 15 }] },
          { dayNumber: 3, sessions: [{ therapyId: T.basti, material: 'Dashamoola kashaya 500 ml' }] },
        ],
      });
      expect(pkg.status).toBe(201);
      pkgId = pkg.body.id;
      expect(pkg.body.sessions).toHaveLength(5);
      expect(pkg.body.sessions[0]).toMatchObject({ dayNumber: 1, name: 'Abhyanga', durationMinutes: 45, material: 'Ksheerabala taila 100 ml', phase: 'Purvakarma' });
      expect(pkg.body.sessions[1]).toMatchObject({ dayNumber: 1, name: 'Swedana', durationMinutes: 25 });
      expect(pkg.body.sessions[4]).toMatchObject({ dayNumber: 3, name: 'Basti', material: 'Dashamoola kashaya 500 ml' });

      const pid = await patient(C.admin, uniq('Pkg patient '), 'Female');
      const course = await doc.agent.post('/api/panchakarma').send({
        patientId: pid,
        packageId: pkgId,
        startDate: day(0),
        days: [
          { dayNumber: 2, sessions: [{ name: 'Udvartana', durationMinutes: 40 }] },
          { dayNumber: 3, sessions: [] },
        ],
      });
      expect(course.status).toBe(201);
      const d = (course.body as Course).days;
      expect(d[0].sessions.map((s) => s.name)).toEqual(['Abhyanga', 'Swedana']);
      expect(d[1].sessions.map((s) => s.name)).toEqual(['Udvartana']);
      expect(d[2].sessions).toEqual([]);
      expect(d[0].sessions.every((s) => s.status === 'Pending')).toBe(true);

      expect((await C.admin.post('/api/panchakarma/packages').send({ name: 'Bad', price: 1, totalDays: 1, days: [{ dayNumber: 1, sessions: [{ therapyId: '00000000-0000-4000-8000-000000000000' }] }] })).body.code).toBe('INVALID_THERAPY');
      expect((await C.admin.post('/api/panchakarma/packages').send({ name: 'Nameless', price: 1, totalDays: 1, days: [{ dayNumber: 1, sessions: [{ durationMinutes: 10 }] }] })).body.code).toBe('NAME_REQUIRED');
    });
  });

  describe('sessions: scheduling, clashes, recording, the daily schedule', () => {
    let p1: string; // female
    let p2: string; // male
    let c1: Course;
    let c2: Course;
    const sid = (c: Course, dayIdx: number, i: number) => c.days[dayIdx].sessions[i].id;
    const put = (agent: Agent, c: Course, sessionId: string, body: Record<string, unknown>) => agent.put(`/api/panchakarma/${c.id}/sessions/${sessionId}`).send(body);

    beforeAll(async () => {
      p1 = await patient(C.admin, 'Lakshmi Iyer', 'Female');
      p2 = await patient(C.admin, 'Raghav Rao', 'Male');
      c1 = (
        await doc.agent.post('/api/panchakarma').send({
          patientId: p1,
          name: 'Abhyanga course',
          totalDays: 3,
          startDate: day(0),
          days: [
            { dayNumber: 1, sessions: [{ therapyId: T.abhyanga }, { therapyId: T.swedana }] },
            { dayNumber: 2, sessions: [{ therapyId: T.abhyanga }] },
          ],
        })
      ).body;
      c2 = (
        await doc.agent.post('/api/panchakarma').send({
          patientId: p2,
          name: 'Shirodhara course',
          totalDays: 2,
          startDate: day(0),
          days: [{ dayNumber: 1, sessions: [{ therapyId: T.shirodhara }] }],
        })
      ).body;
      expect(c1.days[0].sessions).toHaveLength(2);
      expect(c2.days[0].sessions).toHaveLength(1);
    });

    it('front desk schedules time, therapist and room; clashes come back as warnings', async () => {
      const a = sid(c1, 0, 0); // Lakshmi: Abhyanga 45 min
      const a2 = sid(c1, 0, 1); // Lakshmi: Swedana 20 min
      const b = sid(c2, 0, 0); // Raghav: Shirodhara 60 min

      const ok = await put(rec.agent, c1, a, { startMinute: 540, therapistId: S.anitha, roomId: room1 });
      expect(ok.status).toBe(200);
      expect(ok.body.days[0].sessions[0]).toMatchObject({ startMinute: 540, therapist: { name: 'Anitha' }, room: { name: 'Room 1' } });

      // Room taken 9:00–9:45 by Lakshmi.
      let res = await put(rec.agent, c2, b, { startMinute: 555, therapistId: S.ravi, roomId: room1 });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('SCHEDULE_WARNING');
      expect(codes(res)).toEqual(['ROOM_BUSY']);
      // Anitha busy, and she is female while Raghav is male.
      res = await put(rec.agent, c2, b, { startMinute: 555, therapistId: S.anitha });
      expect(codes(res)).toEqual(['GENDER_MISMATCH', 'THERAPIST_BUSY']);
      // 10:15 is free (Lakshmi's Swedana runs 9:45–10:05).
      expect((await put(rec.agent, c2, b, { startMinute: 615, therapistId: S.ravi, roomId: room1 })).status).toBe(200);

      // The same patient cannot be in two therapies at once; back-to-back is fine.
      expect(codes(await put(rec.agent, c1, a2, { startMinute: 570 }))).toEqual(['PATIENT_BUSY']);
      expect((await put(rec.agent, c1, a2, { startMinute: 585 })).status).toBe(200);

      // A male therapist for a female patient needs "book anyway"; that is audited.
      expect(codes(await put(rec.agent, c1, a2, { therapistId: S.ravi }))).toEqual(['GENDER_MISMATCH']);
      expect((await put(rec.agent, c1, a2, { therapistId: S.ravi, force: true })).status).toBe(200);
      const log = await prisma.auditLog.findFirst({ where: { action: 'panchakarma.session.update', entityId: c1.id }, orderBy: { createdAt: 'desc' } });
      expect(log?.metadata).toMatchObject({ forced: true });
    });

    it('hard rules: branch, archived staff, assistant, midnight, no date', async () => {
      const a2 = sid(c1, 0, 1);
      expect((await put(rec.agent, c1, a2, { therapistId: S.suresh })).body.code).toBe('THERAPIST_OTHER_BRANCH');
      expect((await put(rec.agent, c1, a2, { roomId: roomB })).body.code).toBe('ROOM_OTHER_BRANCH');
      expect((await put(rec.agent, c1, a2, { assistantId: S.ravi })).body.code).toBe('SAME_THERAPIST');
      expect((await put(rec.agent, c1, a2, { startMinute: 1430 })).body.code).toBe('BAD_TIME');
      expect((await doc.agent.post(`/api/panchakarma/${c1.id}/day/${c1.days[2].id}/sessions`).send({ therapyId: T.basti, assistantId: S.meena })).body.code).toBe('ASSISTANT_ONLY');

      const temp = await C.admin.post('/api/panchakarma/therapists').send({ name: 'Temp', gender: 'Female' });
      await C.admin.post(`/api/panchakarma/therapists/${temp.body.id}/archive`);
      expect((await put(rec.agent, c1, a2, { therapistId: temp.body.id })).body.code).toBe('THERAPIST_ARCHIVED');

      const undated = await doc.agent.post('/api/panchakarma').send({ patientId: p1, name: 'No date yet', totalDays: 1, days: [{ dayNumber: 1, sessions: [{ therapyId: T.basti }] }] });
      const u = undated.body as Course;
      expect((await put(rec.agent, u, u.days[0].sessions[0].id, { startMinute: 600 })).body.code).toBe('NO_DATE');
      expect((await put(rec.agent, u, u.days[0].sessions[0].id, { therapistId: S.meena })).status).toBe(200); // a therapist alone is fine
    });

    it('two people booking the same therapist at the same time: exactly one succeeds', async () => {
      const x = await doc.agent.post(`/api/panchakarma/${c1.id}/day/${c1.days[0].id}/sessions`).send({ therapyId: T.basti });
      const y = await doc.agent.post(`/api/panchakarma/${c2.id}/day/${c2.days[0].id}/sessions`).send({ therapyId: T.basti });
      expect(x.status).toBe(201);
      expect(y.status).toBe(201);
      const xs = (x.body as Course).days[0].sessions.find((s) => s.name === 'Basti')!.id;
      const ys = (y.body as Course).days[0].sessions.find((s) => s.name === 'Basti')!.id;
      const [r1, r2] = await Promise.all([
        put(rec.agent, c1, xs, { startMinute: 720, therapistId: S.kiran }),
        put(C.admin, c2, ys, { startMinute: 720, therapistId: S.kiran }),
      ]);
      expect([r1.status, r2.status].sort()).toEqual([200, 409]);
      const loser = r1.status === 409 ? r1 : r2;
      expect(codes(loser)).toEqual(['THERAPIST_BUSY']);
      // Booked anyway: the schedule flags both sessions.
      if (r1.status === 409) expect((await put(rec.agent, c1, xs, { startMinute: 720, therapistId: S.kiran, force: true })).status).toBe(200);
      else expect((await put(C.admin, c2, ys, { startMinute: 720, therapistId: S.kiran, force: true })).status).toBe(200);

      const sched = await rec.agent.get(`/api/panchakarma/schedule?date=${day(0)}`);
      expect(sched.status).toBe(200);
      const all = (sched.body.days as { sessions: { id: string; clashes: string[] }[] }[]).flatMap((d) => d.sessions);
      expect(all.find((s) => s.id === xs)!.clashes.join(' ')).toContain('Kiran also with');
      expect(all.find((s) => s.id === ys)!.clashes.join(' ')).toContain('Kiran also with');
    });

    it('who may do what: front desk schedules and records; only doctors add or remove therapies', async () => {
      expect((await rec.agent.post(`/api/panchakarma/${c1.id}/day/${c1.days[1].id}/sessions`).send({ therapyId: T.basti })).status).toBe(403);
      expect((await rec.agent.delete(`/api/panchakarma/${c1.id}/sessions/${sid(c1, 1, 0)}`)).status).toBe(403);
      expect((await pharm.agent.get(`/api/panchakarma/schedule?date=${day(0)}`)).status).toBe(403);
      expect((await rec.agent.get(`/api/panchakarma/schedule?date=${day(0)}&facilityId=${branchB}`)).status).toBe(403);
      const other = await signupClinic('Nosy Clinic');
      expect((await put(other.admin, c1, sid(c1, 0, 0), { startMinute: 600 })).status).toBe(404);
    });

    it('sessions are started, done (with vitals), missed and undone; the day follows its sessions', async () => {
      const a = sid(c1, 0, 0);
      const a2 = sid(c1, 0, 1);
      const status = (agent: Agent, sessionId: string, body: Record<string, unknown>) => agent.post(`/api/panchakarma/${c1.id}/sessions/${sessionId}/status`).send(body);

      expect((await status(rec.agent, a, { status: 'InProgress' })).body.code).toBe('NOT_STARTED');
      expect((await put(rec.agent, c1, a, { pulseBefore: 70 })).body.code).toBe('NOT_STARTED');
      expect((await rec.agent.post(`/api/panchakarma/${c1.id}/start`).send({})).body.status).toBe('Active');

      expect((await status(rec.agent, a, { status: 'InProgress' })).status).toBe(200);
      expect((await status(rec.agent, a, { status: 'Completed', bpBefore: '1308' })).status).toBe(400);
      let res = await status(rec.agent, a, { status: 'Completed', bpBefore: '130/80', pulseBefore: 78, weightKg: 62.45, observations: 'Tolerated well' });
      expect(res.status).toBe(200);
      let day1 = (res.body as Course).days[0];
      const doneA = day1.sessions.find((s) => s.id === a)!;
      expect(doneA).toMatchObject({ status: 'Completed', completedBy: 'Front Desk', bpBefore: '130/80', pulseBefore: 78, weightKg: 62.45 });
      expect(day1.status).toBe('Pending'); // Swedana and Basti still open

      expect((await status(rec.agent, a, { status: 'InProgress' })).body.code).toBe('BAD_TRANSITION');

      // Ticking the whole day closes its open sessions; un-ticking reopens all of them.
      res = await rec.agent.put(`/api/panchakarma/${c1.id}/day/${c1.days[0].id}`).send({ status: 'Completed' });
      day1 = (res.body as Course).days[0];
      expect(day1.status).toBe('Completed');
      expect(day1.sessions.every((s) => s.status === 'Completed')).toBe(true);
      res = await rec.agent.put(`/api/panchakarma/${c1.id}/day/${c1.days[0].id}`).send({ status: 'Pending' });
      day1 = (res.body as Course).days[0];
      expect(day1.status).toBe('Pending');
      expect(day1.sessions.every((s) => s.status === 'Pending')).toBe(true);
      expect(day1.sessions.find((s) => s.id === a)).toMatchObject({ bpBefore: '130/80' }); // the record is kept

      // All missed → the day is missed; one done + rest missed → the day is done.
      for (const s of day1.sessions) await status(rec.agent, s.id, { status: 'Missed' });
      expect(((await rec.agent.get(`/api/panchakarma/${c1.id}`)).body as Course).days[0].status).toBe('Missed');
      await status(rec.agent, a, { status: 'Pending' });
      res = await status(rec.agent, a, { status: 'Completed' });
      expect((res.body as Course).days[0].status).toBe('Completed');

      // A closed session keeps its time and therapist; a done day takes no new therapies.
      expect((await put(rec.agent, c1, a2, { startMinute: 900 })).body.code).toBe('SESSION_CLOSED');
      expect((await doc.agent.post(`/api/panchakarma/${c1.id}/day/${c1.days[0].id}/sessions`).send({ therapyId: T.basti })).body.code).toBe('DAY_CLOSED');
    });

    it('a therapy that has not happened can be removed; one with a record is kept', async () => {
      const course = (await doc.agent.get(`/api/panchakarma/${c1.id}`)).body as Course;
      const day2 = course.days[1].sessions[0].id;
      expect((await doc.agent.delete(`/api/panchakarma/${c1.id}/sessions/${day2}`)).status).toBe(200);
      const withRecord = course.days[0].sessions.find((s) => s.name === 'Abhyanga')!.id;
      await rec.agent.post(`/api/panchakarma/${c1.id}/sessions/${withRecord}/status`).send({ status: 'Pending' });
      expect((await doc.agent.delete(`/api/panchakarma/${c1.id}/sessions/${withRecord}`)).body.code).toBe('SESSION_HAS_RECORD');
      expect(await prisma.auditLog.count({ where: { action: 'panchakarma.session.remove', entityId: c1.id } })).toBe(1);
    });

    it('a cancelled course leaves the schedule and frees its therapist and room', async () => {
      const p3 = await patient(C.admin, 'Gauri Nair', 'Female');
      const c3 = (
        await doc.agent.post('/api/panchakarma').send({ patientId: p3, name: 'One Basti', totalDays: 1, startDate: day(0), days: [{ dayNumber: 1, sessions: [{ therapyId: T.basti }] }] })
      ).body as Course;
      const s3 = c3.days[0].sessions[0].id;
      // Raghav's Shirodhara holds Room 1 from 10:15 to 11:15.
      expect(codes(await put(rec.agent, c3, s3, { startMinute: 630, roomId: room1 }))).toEqual(['ROOM_BUSY']);
      const inSchedule = async () =>
        ((await rec.agent.get(`/api/panchakarma/schedule?date=${day(0)}`)).body.days as { treatment: { id: string } }[]).some((d) => d.treatment.id === c2.id);
      expect(await inSchedule()).toBe(true);
      expect((await doc.agent.post(`/api/panchakarma/${c2.id}/cancel`).send({ reason: 'Patient travelled' })).status).toBe(200);
      expect(await inSchedule()).toBe(false);
      expect((await put(rec.agent, c3, s3, { startMinute: 630, roomId: room1 })).status).toBe(200);
    });
  });

  describe('prescription save is all-or-nothing', () => {
    let pid: string;
    let pkgId: string;

    beforeAll(async () => {
      pid = await patient(C.admin, 'Sita Devi', 'Female');
      pkgId = (
        await C.admin.post('/api/panchakarma/packages').send({
          name: 'Virechana 5 days',
          price: 12000,
          totalDays: 5,
          days: [{ dayNumber: 1, plan: 'Snehapana', sessions: [{ therapyId: T.abhyanga }] }],
        })
      ).body.id;
    });

    const visit = async (date: string, time: string) => {
      const res = await book(C.admin, { doctorId: doc.id, patientId: pid, date, time, force: true, facilityId: C.mainFacilityId });
      expect(res.status).toBe(201);
      return res.body.id as string;
    };
    const rx = (extra: Record<string, unknown> = {}) => ({
      items: [{ customMedicineName: 'Triphala churna', dosage: '5 g', frequency: '0-0-1', kala: 'Bedtime', anupana: 'Warm water', duration: '15 days' }],
      ...extra,
    });

    it('prescription + diagnosis + course are saved together', async () => {
      const v = await visit(day(0), '12:00');
      const res = await doc.agent
        .post(`/api/prescriptions/visit/${v}`)
        .send(rx({ diagnosis: { ayurvedicDiagnosis: 'Amavata', provisional: 'Rheumatoid arthritis' }, panchakarma: { packageId: pkgId, startDate: day(1) } }));
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.createdTreatment).toMatchObject({ name: 'Virechana 5 days', status: 'Planned', price: 12000, visitId: v });
      expect(res.body.createdTreatment.days[0].sessions[0]).toMatchObject({ name: 'Abhyanga' });
      expect(await prisma.diagnosis.findUnique({ where: { visitId: v } })).toMatchObject({ ayurvedicDiagnosis: 'Amavata', provisional: 'Rheumatoid arthritis' });
      expect(await prisma.auditLog.count({ where: { action: 'diagnosis.create', entityId: v } })).toBe(1);

      // Saving again without a course does not touch the course.
      const again = await doc.agent.post(`/api/prescriptions/visit/${v}`).send(rx());
      expect(again.body.createdTreatment).toBeNull();
      expect(await prisma.panchakarmaTreatment.count({ where: { visitId: v } })).toBe(1);
    });

    it('if the course fails, nothing is saved', async () => {
      const v = await visit(day(0), '13:00');
      const archived = (await C.admin.post('/api/panchakarma/packages').send({ name: 'Old course', price: 100, totalDays: 1 })).body.id;
      await C.admin.post(`/api/panchakarma/packages/${archived}/archive`);
      const res = await doc.agent.post(`/api/prescriptions/visit/${v}`).send(rx({ diagnosis: { ayurvedicDiagnosis: 'Vatarakta' }, panchakarma: { packageId: archived } }));
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('PACKAGE_ARCHIVED');
      expect((await doc.agent.get(`/api/prescriptions/visit/${v}`)).status).toBe(404);
      expect(await prisma.diagnosis.findUnique({ where: { visitId: v } })).toBeNull();
    });

    it('a retried save with the same Idempotency-Key never creates a second course', async () => {
      const v = await visit(day(0), '14:00');
      const body = rx({ panchakarma: { packageId: pkgId, startDate: day(1) } });
      const key = uniq('rx-save-');
      const first = await doc.agent.post(`/api/prescriptions/visit/${v}`).set('Idempotency-Key', key).send(body);
      const second = await doc.agent.post(`/api/prescriptions/visit/${v}`).set('Idempotency-Key', key).send(body);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(await prisma.panchakarmaTreatment.count({ where: { visitId: v } })).toBe(1);
    });

    it('only prescribers save; the previous prescription can be copied into a later visit', async () => {
      const later = await visit(day(2), '10:00');
      expect((await rec.agent.post(`/api/prescriptions/visit/${later}`).send(rx())).status).toBe(403);
      const prev = await doc.agent.get(`/api/prescriptions/visit/${later}/previous`);
      expect(prev.status).toBe(200);
      expect(prev.body.prescription.items[0]).toMatchObject({ customMedicineName: 'Triphala churna', dosage: '5 g' });
      expect(prev.body.prescription.visit.id).not.toBe(later);
      const earliest = (await prisma.visit.findFirst({ where: { patientId: pid }, orderBy: { date: 'asc' } }))!.id;
      expect((await doc.agent.get(`/api/prescriptions/visit/${earliest}/previous`)).body.prescription).toBeNull();
    });
  });

  describe('prescription templates', () => {
    let doc2: Staff;
    let triphala: string;

    beforeAll(async () => {
      doc2 = await addStaff(C, 'DOCTOR', { name: 'Dr Second' });
      triphala = (await createInventory(C.admin, { name: 'Triphala Churna 100g', stockCount: 40 })).id;
    });

    const template = (name: string, extra: Record<string, unknown> = {}) => ({
      name,
      items: [
        { inventoryId: triphala, name: 'Triphala', dosage: '5 g', frequency: '0-0-1', kala: 'Bedtime', anupana: 'Warm water', duration: '15 days', quantity: 1 },
        { name: 'Simhanada guggulu', dosage: '2 tab', frequency: '1-0-1', kala: 'After food', duration: '30 days', quantity: 120 },
      ],
      pathya: 'Warm water, moong dal',
      apathya: 'Curd, cold drinks',
      ...extra,
    });

    it('a doctor saves a template; everyone who reads prescriptions sees it with current stock', async () => {
      const res = await doc.agent.post('/api/prescription-templates').send(template('Amavata – standard'));
      expect(res.status).toBe(201);
      const list = await doc2.agent.get('/api/prescription-templates');
      expect(list.status).toBe(200);
      const t = list.body.find((x: { name: string }) => x.name === 'Amavata – standard');
      expect(t.canEdit).toBe(false);
      expect(t.createdBy).toBe('Dr Vaidya');
      expect(t.items[0]).toMatchObject({ inventoryId: triphala, name: 'Triphala Churna 100g', missing: false, inventory: { stockCount: 40 } });
      expect(t.items[1]).toMatchObject({ inventoryId: null, name: 'Simhanada guggulu' });
      expect((await pharm.agent.get('/api/prescription-templates')).status).toBe(200);
      expect((await pharm.agent.post('/api/prescription-templates').send(template('Pharm'))).status).toBe(403);
      expect((await rec.agent.get('/api/prescription-templates')).status).toBe(200);
    });

    it('only its author or an admin changes or deletes it; names are unique; contents are validated', async () => {
      const mine = (await doc.agent.get('/api/prescription-templates')).body.find((x: { name: string }) => x.name === 'Amavata – standard');
      expect(mine.canEdit).toBe(true);
      expect((await doc2.agent.put(`/api/prescription-templates/${mine.id}`).send(template('Taken over'))).body.code).toBe('TEMPLATE_NOT_YOURS');
      expect((await doc2.agent.delete(`/api/prescription-templates/${mine.id}`)).status).toBe(403);
      expect((await doc2.agent.post('/api/prescription-templates').send(template('AMAVATA – STANDARD'))).body.code).toBe('TEMPLATE_NAME_TAKEN');
      expect((await doc.agent.post('/api/prescription-templates').send(template('Bad stock', { items: [{ inventoryId: '00000000-0000-4000-8000-000000000000', name: 'x', dosage: '1', duration: '1 day' }] }))).body.code).toBe('INVALID_INVENTORY');
      expect((await doc.agent.post('/api/prescription-templates').send({ name: 'Empty', items: [] })).status).toBe(400);

      const renamed = await doc.agent.put(`/api/prescription-templates/${mine.id}`).send(template('Amavata – 30 days'));
      expect(renamed.status).toBe(200);
      expect(renamed.body.name).toBe('Amavata – 30 days');
      expect((await C.admin.delete(`/api/prescription-templates/${mine.id}`)).status).toBe(200);
      const log = await prisma.auditLog.findFirst({ where: { action: 'prescription-template.delete', entityId: mine.id } });
      expect((log?.changes as { before: { medicines: number } }).before.medicines).toBe(2);
    });

    it('a stock item that no longer exists is flagged, not silently prescribed', async () => {
      const gone = (await createInventory(C.admin, { name: 'Discontinued oil' })).id;
      await doc.agent.post('/api/prescription-templates').send(
        template('Uses discontinued', { items: [{ inventoryId: gone, name: 'Discontinued oil', dosage: '10 ml', duration: '7 days' }] }),
      );
      await prisma.inventoryTransaction.deleteMany({ where: { inventoryId: gone } });
      await prisma.inventory.delete({ where: { id: gone } });
      const t = (await doc.agent.get('/api/prescription-templates')).body.find((x: { name: string }) => x.name === 'Uses discontinued');
      expect(t.items[0]).toMatchObject({ inventoryId: null, missing: true, name: 'Discontinued oil' });
    });
  });

  it('agent helper sanity: a fresh agent is logged out', async () => {
    expect((await request(app()).get('/api/panchakarma/therapies')).status).toBe(401);
  });
});
