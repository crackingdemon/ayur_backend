import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { addStaff, day, signupClinic, uniq, type Agent, type Clinic, type Staff } from './helpers';
import { prisma } from '../src/lib/prisma';

/**
 * Changing a course while it runs: copying a session's booking to the
 * remaining days, inserting a day in the middle, rewriting a day's plan and
 * taking a day out. Days that move keep their bookings, so clashes on their
 * new dates come back as warnings.
 */

type Session = { id: string; name: string; status: string; startMinute: number | null; therapistId: string | null; roomId: string | null };
type Day = { id: string; dayNumber: number; date: string | null; plan: string | null; status: string; sessions: Session[] };
type Course = { id: string; status: string; totalDays: number; days: Day[] };
const codes = (res: request.Response) => ((res.body.details?.warnings ?? []) as { code: string }[]).map((w) => w.code).sort();
const dates = (c: Course) => c.days.map((d) => d.date?.slice(0, 10) ?? null);
const names = (d: Day) => d.sessions.map((s) => s.name);

describe('changing a running course', () => {
  let C: Clinic;
  let doc: Staff;
  let rec: Staff;
  const T: Record<string, string> = {};
  let anitha: string;
  let room1: string;
  let p: Course; // the patient whose course is changed
  let q: Course; // another patient who shares the therapist

  const get = async (c: Course) => (await doc.agent.get(`/api/panchakarma/${c.id}`)).body as Course;
  const dayOf = (c: Course, n: number) => c.days.find((d) => d.dayNumber === n)!;
  const put = (agent: Agent, c: Course, sessionId: string, body: Record<string, unknown>) => agent.put(`/api/panchakarma/${c.id}/sessions/${sessionId}`).send(body);
  const repeat = (agent: Agent, c: Course, sessionId: string, body: Record<string, unknown> = {}) => agent.post(`/api/panchakarma/${c.id}/sessions/${sessionId}/repeat`).send(body);
  const insert = (agent: Agent, c: Course, body: Record<string, unknown>) => agent.post(`/api/panchakarma/${c.id}/days/insert`).send(body);
  const remove = (agent: Agent, c: Course, dayId: string, body: Record<string, unknown> = {}) => agent.post(`/api/panchakarma/${c.id}/day/${dayId}/remove`).send(body);
  const plan = (agent: Agent, c: Course, dayId: string, text: string | null) => agent.put(`/api/panchakarma/${c.id}/day/${dayId}/plan`).send({ plan: text });

  async function patient(name: string) {
    const res = await C.admin.post('/api/patients').send({ name, age: 40, gender: 'Female', phone: '9000000002' });
    expect(res.status).toBe(201);
    return res.body.id as string;
  }

  beforeAll(async () => {
    C = await signupClinic('Course Changes Retreat');
    doc = await addStaff(C, 'DOCTOR', { name: 'Dr Rao' });
    rec = await addStaff(C, 'RECEPTIONIST', { name: 'Desk' });
    for (const [key, body] of [
      ['abhyanga', { name: 'Abhyanga', phase: 'Purvakarma', durationMinutes: 45 }],
      ['swedana', { name: 'Swedana', phase: 'Purvakarma', durationMinutes: 20 }],
      ['virechana', { name: 'Virechana', phase: 'Pradhanakarma', durationMinutes: 60 }],
    ] as const) {
      T[key] = (await C.admin.post('/api/panchakarma/therapies').send(body)).body.id;
    }
    anitha = (await C.admin.post('/api/panchakarma/therapists').send({ name: 'Anitha', gender: 'Female', facilityId: C.mainFacilityId })).body.id;
    room1 = (await C.admin.post('/api/panchakarma/rooms').send({ name: 'Room 1', facilityId: C.mainFacilityId })).body.id;

    p = (
      await doc.agent.post('/api/panchakarma').send({
        patientId: await patient('Priya Menon'),
        name: 'Virechana course',
        totalDays: 4,
        startDate: day(0),
        days: [
          { dayNumber: 1, plan: 'Snehapana 30 ml', sessions: [{ therapyId: T.abhyanga }, { therapyId: T.swedana }] },
          { dayNumber: 2, sessions: [{ therapyId: T.abhyanga }] },
          { dayNumber: 3, sessions: [{ therapyId: T.abhyanga }] },
          { dayNumber: 4, sessions: [{ therapyId: T.virechana }] },
        ],
      })
    ).body;
    q = (
      await doc.agent.post('/api/panchakarma').send({
        patientId: await patient('Kavya Nair'),
        name: 'Swedana course',
        totalDays: 3,
        startDate: day(0),
        days: [{ dayNumber: 3, sessions: [{ therapyId: T.swedana }] }],
      })
    ).body;
    expect(p.days).toHaveLength(4);
    // Kavya has Anitha at 9:15 on the third day (date day(2)).
    expect((await put(rec.agent, q, dayOf(q, 3).sessions[0].id, { startMinute: 555, therapistId: anitha })).status).toBe(200);
    expect((await rec.agent.post(`/api/panchakarma/${p.id}/start`).send({})).status).toBe(200);
  });

  it('"same time on the remaining days" fills the later unscheduled days; clashes need "book anyway"', async () => {
    const first = dayOf(p, 1).sessions.find((s) => s.name === 'Abhyanga')!;
    expect((await put(rec.agent, p, first.id, { startMinute: 540, therapistId: anitha, roomId: room1 })).status).toBe(200);

    // Day 3 falls on Kavya's 9:15 with Anitha.
    const warned = await repeat(rec.agent, p, first.id);
    expect(warned.status).toBe(409);
    expect(warned.body.code).toBe('SCHEDULE_WARNING');
    expect(codes(warned)).toEqual(['THERAPIST_BUSY']);
    expect(warned.body.details.warnings[0].message).toMatch(/^Day 3: Anitha is with Kavya Nair/);
    expect(dayOf(await get(p), 2).sessions[0].startMinute).toBeNull(); // nothing applied

    const forced = await repeat(rec.agent, p, first.id, { force: true });
    expect(forced.status).toBe(200);
    expect(forced.body.applied).toEqual([2, 3]);
    expect(forced.body.skipped).toBe(0);
    for (const n of [2, 3]) {
      expect(dayOf(forced.body.treatment, n).sessions[0]).toMatchObject({ startMinute: 540, therapistId: anitha, roomId: room1 });
    }
    expect(dayOf(forced.body.treatment, 4).sessions[0].startMinute).toBeNull(); // Virechana is another therapy
    const log = await prisma.auditLog.findFirst({ where: { action: 'panchakarma.session.repeat', entityId: p.id } });
    expect(log?.changes).toMatchObject({ after: { days: [2, 3], startMinute: 540 } });
    expect(log?.metadata).toMatchObject({ forced: true });

    // Already scheduled days are never overwritten.
    const again = await repeat(rec.agent, p, first.id);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ applied: [], skipped: 2 });

    const swedana = dayOf(p, 1).sessions.find((s) => s.name === 'Swedana')!;
    expect((await repeat(rec.agent, p, swedana.id)).body.code).toBe('NOTHING_TO_REPEAT');
  });

  it('a day can be inserted in the middle; later days move one day on with their bookings', async () => {
    p = await get(p);
    // Day 1 is done.
    for (const s of dayOf(p, 1).sessions) {
      expect((await rec.agent.post(`/api/panchakarma/${p.id}/sessions/${s.id}/status`).send({ status: 'Completed' })).status).toBe(200);
    }
    expect((await insert(rec.agent, p, { afterDayNumber: 1 })).status).toBe(403); // a doctor's decision
    expect((await insert(doc.agent, p, { afterDayNumber: 0 })).body.code).toBe('LATER_DAY_STARTED');
    expect((await insert(doc.agent, p, { afterDayNumber: 7 })).body.code).toBe('BAD_DAY');

    // Old day 2 (Abhyanga 9:00 with Anitha) would land on Kavya's 9:15.
    const body = { afterDayNumber: 1, copyFromDayId: dayOf(p, 1).id };
    const warned = await insert(doc.agent, p, body);
    expect(warned.status).toBe(409);
    expect(codes(warned)).toEqual(['THERAPIST_BUSY']);
    expect(warned.body.details.warnings[0].message).toMatch(/^Day 3 \(Abhyanga\): Anitha is with Kavya Nair/);
    expect((await get(p)).totalDays).toBe(4); // nothing changed

    const res = await insert(doc.agent, p, { ...body, force: true });
    expect(res.status).toBe(201);
    const c = res.body as Course;
    expect(c.totalDays).toBe(5);
    expect(c.days.map((d) => d.dayNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(dates(c)).toEqual([day(0), day(1), day(2), day(3), day(4)]);
    const inserted = dayOf(c, 2);
    expect(inserted.plan).toBe('Snehapana 30 ml');
    expect(inserted.status).toBe('Pending');
    expect(names(inserted)).toEqual(['Abhyanga', 'Swedana']);
    expect(inserted.sessions.every((s) => s.status === 'Pending' && s.startMinute === null && !s.therapistId)).toBe(true);
    expect(dayOf(c, 3).sessions[0]).toMatchObject({ name: 'Abhyanga', startMinute: 540, therapistId: anitha });
    expect(names(dayOf(c, 5))).toEqual(['Virechana']);
    expect(dayOf(c, 1).status).toBe('Completed');
    const log = await prisma.auditLog.findFirst({ where: { action: 'panchakarma.day.insert', entityId: p.id } });
    expect(log?.changes).toMatchObject({ before: { totalDays: 4 }, after: { totalDays: 5, dayNumber: 2, copiedFromDay: 1, daysMoved: 3 } });

    // A plain day at the end, with its own plan.
    const end = await insert(doc.agent, c, { afterDayNumber: 5, plan: '  Rest day  ' });
    expect(end.status).toBe(201);
    expect(dayOf(end.body, 6)).toMatchObject({ plan: 'Rest day', sessions: [] });
    expect(dates(end.body)[5]).toBe(day(5));
    p = end.body;
  });

  it('the doctor rewrites the plan of a day that has not happened', async () => {
    const d2 = dayOf(p, 2);
    expect((await plan(rec.agent, p, d2.id, 'x')).status).toBe(403);
    const res = await plan(doc.agent, p, d2.id, ' Snehapana 60 ml ');
    expect(res.status).toBe(200);
    expect(dayOf(res.body, 2).plan).toBe('Snehapana 60 ml');
    expect((await plan(doc.agent, p, d2.id, '')).body.days[1].plan).toBeNull();
    expect((await plan(doc.agent, p, dayOf(p, 1).id, 'too late')).body.code).toBe('DAY_CLOSED');
    expect((await doc.agent.put(`/api/panchakarma/${p.id}/day/${d2.id}/plan`).send({})).status).toBe(400);
    expect(await prisma.auditLog.count({ where: { action: 'panchakarma.day.plan', entityId: p.id } })).toBe(2);
  });

  it('a day that has not started can be taken out; later days move one day earlier', async () => {
    p = await get(p);
    expect((await remove(rec.agent, p, dayOf(p, 6).id)).status).toBe(403);
    expect((await remove(doc.agent, p, dayOf(p, 1).id)).body.code).toBe('DAY_HAS_RECORD');

    const rest = await remove(doc.agent, p, dayOf(p, 6).id);
    expect(rest.status).toBe(200);
    expect(rest.body.totalDays).toBe(5);

    // A later day that has started cannot move.
    const day3 = dayOf(p, 3).sessions[0];
    await rec.agent.post(`/api/panchakarma/${p.id}/sessions/${day3.id}/status`).send({ status: 'InProgress' });
    expect((await remove(doc.agent, p, dayOf(p, 2).id)).body.code).toBe('LATER_DAY_STARTED');
    await rec.agent.post(`/api/panchakarma/${p.id}/sessions/${day3.id}/status`).send({ status: 'Pending' });

    // Taking out day 2 moves old day 4 (Abhyanga 9:00 with Anitha) back onto Kavya's 9:15.
    const warned = await remove(doc.agent, p, dayOf(p, 2).id);
    expect(warned.status).toBe(409);
    expect(codes(warned)).toEqual(['THERAPIST_BUSY']);
    expect((await get(p)).totalDays).toBe(5);
    const res = await remove(doc.agent, p, dayOf(p, 2).id, { force: true });
    expect(res.status).toBe(200);
    const c = res.body as Course;
    expect(c.totalDays).toBe(4);
    expect(c.days.map((d) => d.dayNumber)).toEqual([1, 2, 3, 4]);
    expect(dates(c)).toEqual([day(0), day(1), day(2), day(3)]);
    expect(c.days.map((d) => names(d))).toEqual([['Abhyanga', 'Swedana'], ['Abhyanga'], ['Abhyanga'], ['Virechana']]);
    expect(await prisma.panchakarmaSession.count({ where: { treatmentId: p.id } })).toBe(5);
    p = c;
  });

  it('a course that has not started or has no date yet can be reshaped too; a course keeps one day', async () => {
    const pid = await patient(uniq('Undated '));
    const u = (await doc.agent.post('/api/panchakarma').send({ patientId: pid, name: 'Later', totalDays: 1 })).body as Course;
    expect((await remove(doc.agent, u, u.days[0].id)).body.code).toBe('LAST_DAY');
    const res = await insert(doc.agent, u, { afterDayNumber: 0, plan: 'Assessment' });
    expect(res.status).toBe(201);
    expect(res.body.days.map((d: Day) => [d.dayNumber, d.plan, d.date])).toEqual([
      [1, 'Assessment', null],
      [2, null, null],
    ]);
  });

  it('starting on another day than planned moves the bookings; a clash needs "start anyway"', async () => {
    // Planned for day(2) with Abhyanga 10:00 with Anitha; Kavya has Anitha at 10:15 today.
    const kavyaToday = (
      await doc.agent.post('/api/panchakarma').send({ patientId: await patient(uniq('Kavya2 ')), name: 'One day', totalDays: 1, startDate: day(0), days: [{ dayNumber: 1, sessions: [{ therapyId: T.swedana }] }] })
    ).body as Course;
    expect((await put(rec.agent, kavyaToday, kavyaToday.days[0].sessions[0].id, { startMinute: 615, therapistId: anitha })).status).toBe(200);
    const later = (
      await doc.agent.post('/api/panchakarma').send({ patientId: await patient(uniq('Late ')), name: 'Planned later', totalDays: 2, startDate: day(2), days: [{ dayNumber: 1, sessions: [{ therapyId: T.abhyanga }] }] })
    ).body as Course;
    expect((await put(rec.agent, later, later.days[0].sessions[0].id, { startMinute: 600, therapistId: anitha })).status).toBe(200);

    const warned = await rec.agent.post(`/api/panchakarma/${later.id}/start`).send({ startDate: day(0) });
    expect(warned.status).toBe(409);
    expect(codes(warned)).toEqual(['THERAPIST_BUSY']);
    expect(warned.body.details.warnings[0].message).toMatch(/^Day 1 \(Abhyanga\): Anitha is with/);
    expect((await get(later)).status).toBe('Planned'); // nothing changed
    const started = await rec.agent.post(`/api/panchakarma/${later.id}/start`).send({ startDate: day(0), force: true });
    expect(started.status).toBe(200);
    expect(dates(started.body)).toEqual([day(0), day(1)]);
    expect(started.body.days[0].sessions[0].startMinute).toBe(600);
    const log = await prisma.auditLog.findFirst({ where: { action: 'panchakarma.start', entityId: later.id } });
    expect(log?.metadata).toMatchObject({ forced: true });
  });

  it('a course completed early no longer holds its future bookings or shows them on the schedule', async () => {
    const early = (
      await doc.agent.post('/api/panchakarma').send({
        patientId: await patient(uniq('Early ')),
        name: 'Stopped early',
        totalDays: 3,
        startDate: day(0),
        days: [{ dayNumber: 3, sessions: [{ therapyId: T.abhyanga }] }],
      })
    ).body as Course;
    expect((await put(rec.agent, early, dayOf(early, 3).sessions[0].id, { startMinute: 720, therapistId: anitha, roomId: room1 })).status).toBe(200);
    expect((await rec.agent.post(`/api/panchakarma/${early.id}/start`).send({})).status).toBe(200);
    const other = (
      await doc.agent.post('/api/panchakarma').send({ patientId: await patient(uniq('Other ')), name: 'Same slot', totalDays: 1, startDate: day(2), days: [{ dayNumber: 1, sessions: [{ therapyId: T.abhyanga }] }] })
    ).body as Course;
    const slot = { startMinute: 720, therapistId: anitha, roomId: room1 };
    expect(codes(await put(rec.agent, other, other.days[0].sessions[0].id, slot))).toEqual(['ROOM_BUSY', 'THERAPIST_BUSY']);
    let board = (await rec.agent.get(`/api/panchakarma/schedule?date=${day(2)}`)).body;
    expect(board.days.some((d: { treatment: { id: string } }) => d.treatment.id === early.id)).toBe(true);

    expect((await doc.agent.post(`/api/panchakarma/${early.id}/complete`).send({ reason: 'Discharged early' })).status).toBe(200);
    expect((await put(rec.agent, other, other.days[0].sessions[0].id, slot)).status).toBe(200);
    board = (await rec.agent.get(`/api/panchakarma/schedule?date=${day(2)}`)).body;
    expect(board.days.some((d: { treatment: { id: string } }) => d.treatment.id === early.id)).toBe(false);
  });

  it('the list can ask for several statuses at once (e.g. courses still running)', async () => {
    const running = (await rec.agent.get('/api/panchakarma?status=Planned,Active')).body as Course[];
    expect(running.length).toBeGreaterThan(0);
    expect(running.every((c) => c.status === 'Planned' || c.status === 'Active')).toBe(true);
    expect((await rec.agent.get('/api/panchakarma?status=Completed')).body.every((c: Course) => c.status === 'Completed')).toBe(true);
    expect((await rec.agent.get('/api/panchakarma?status=Planned,Bogus')).status).toBe(400);
  });

  it('closed courses and other clinics cannot be changed', async () => {
    const other = await signupClinic(uniq('Other '));
    expect((await insert(other.admin, p, { afterDayNumber: 1 })).status).toBe(404);
    expect((await repeat(other.admin, p, dayOf(p, 2).sessions[0].id)).status).toBe(404);

    expect((await doc.agent.post(`/api/panchakarma/${p.id}/cancel`).send({ reason: 'Patient left' })).status).toBe(200);
    expect((await insert(doc.agent, p, { afterDayNumber: 1 })).body.code).toBe('TREATMENT_CLOSED');
    expect((await plan(doc.agent, p, dayOf(p, 2).id, 'x')).body.code).toBe('TREATMENT_CLOSED');
    expect((await remove(doc.agent, p, dayOf(p, 2).id)).body.code).toBe('TREATMENT_CLOSED');
    expect((await repeat(rec.agent, p, dayOf(p, 2).sessions[0].id)).body.code).toBe('TREATMENT_CLOSED');
  });
});
