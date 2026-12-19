import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { addStaff, app, book, day, signupClinic } from './helpers';
import { prisma } from '../src/lib/prisma';
import { busyByBranch, clinicNow, dayBoard, openDates, slotsOn } from '../src/services/onlineBooking.service';
import { zonedToUtc } from '../src/lib/time';

const pub = () => request(app());
const weekday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();

describe('online booking hours (pure rules)', () => {
  const rules = { slotMinutes: 30, capacity: 1, hours: [{ dayOfWeek: 1, startMinute: 9 * 60, endMinute: 10 * 60 + 15 }], closures: [] };

  it('slots fit inside the block, past slots of today are dropped, closed days have none', () => {
    const monday = '2030-01-07';
    expect(weekday(monday)).toBe(1);
    expect(slotsOn(rules, monday, { today: '2030-01-01', minute: 0 })).toEqual(['09:00', '09:30']);
    expect(slotsOn(rules, monday, { today: monday, minute: 9 * 60 })).toEqual(['09:30']);
    expect(slotsOn(rules, monday, { today: monday, minute: 9 * 60 + 30 })).toEqual([]);
    expect(slotsOn(rules, '2030-01-08', { today: '2030-01-01', minute: 0 })).toEqual([]);
    expect(slotsOn({ ...rules, closures: [{ startDate: monday, endDate: monday }] }, monday, { today: '2030-01-01', minute: 0 })).toEqual([]);
    expect(slotsOn(rules, '2029-12-31', { today: '2030-01-01', minute: 0 })).toEqual([]); // in the past
  });

  it('open dates are only the days with free slots, within 180 days', () => {
    const dates = openDates(rules, { today: '2030-01-01', minute: 0 });
    expect(dates[0]).toBe('2030-01-07');
    expect(dates.every((d) => weekday(d) === 1)).toBe(true);
    expect(dates.at(-1)! <= '2030-06-30').toBe(true);
    expect(clinicNow('Asia/Kolkata').today).toBe(day(0));
  });

  it('pending requests and appointments hold slots up to the capacity', () => {
    const tz = 'Asia/Kolkata';
    const monday = '2030-01-07';
    const r = { slotMinutes: 15, capacity: 1, hours: [{ dayOfWeek: 1, startMinute: 9 * 60, endMinute: 10 * 60 }], closures: [] };
    const now = { today: '2030-01-01', minute: 0 };
    const busy = busyByBranch(
      {
        requests: [
          { facilityId: 'b1', preferredDate: monday, preferredTime: '09:15' },
          { facilityId: 'b2', preferredDate: monday, preferredTime: '09:00' }, // other branch
          { facilityId: null, preferredDate: monday, preferredTime: '09:00' }, // no branch
        ],
        // 30 minutes from 09:30 (clinic time) holds 09:30 and 09:45.
        visits: [{ facilityId: 'b1', date: zonedToUtc(monday, '09:30', tz), duration: 30 }],
      },
      tz,
    );
    const b1 = busy.get('b1')?.get(monday);
    expect(slotsOn(r, monday, now)).toEqual(['09:00', '09:15', '09:30', '09:45']);
    expect(slotsOn(r, monday, now, b1)).toEqual(['09:00']);
    expect(slotsOn({ ...r, capacity: 2 }, monday, now, b1)).toEqual(['09:00', '09:15', '09:30', '09:45']);
    // A 15-minute appointment at 09:15 next to the request fills 09:15 even at capacity 2.
    const twice = busyByBranch(
      { requests: [{ facilityId: 'b1', preferredDate: monday, preferredTime: '09:15' }], visits: [{ facilityId: 'b1', date: zonedToUtc(monday, '09:15', tz), duration: 15 }] },
      tz,
    ).get('b1')?.get(monday);
    expect(slotsOn({ ...r, capacity: 2 }, monday, now, twice)).toEqual(['09:00', '09:30', '09:45']);

    // A day whose only slots are all held is not an open date.
    const full = busyByBranch(
      { requests: ['09:00', '09:15', '09:30', '09:45'].map((t) => ({ facilityId: 'b1', preferredDate: monday, preferredTime: t })), visits: [] },
      tz,
    ).get('b1');
    expect(openDates(r, now)).toContain(monday);
    expect(openDates(r, now, full)).not.toContain(monday);

    const board = dayBoard(r, monday, now, b1);
    expect(board.closed).toBe(false);
    expect(board.slots).toEqual([
      { start: '09:00', end: '09:15', requests: 0, appointments: 0, free: 1, past: false },
      { start: '09:15', end: '09:30', requests: 1, appointments: 0, free: 0, past: false },
      { start: '09:30', end: '09:45', requests: 0, appointments: 1, free: 0, past: false },
      { start: '09:45', end: '10:00', requests: 0, appointments: 1, free: 0, past: false },
    ]);
  });

  it('an appointment running past midnight holds the next morning too', () => {
    const tz = 'Asia/Kolkata';
    const busy = busyByBranch({ requests: [], visits: [{ facilityId: 'b1', date: zonedToUtc('2030-01-06', '23:30', tz), duration: 60 }] }, tz).get('b1');
    expect(busy?.get('2030-01-06')).toEqual([{ start: 23 * 60 + 30, end: 1440, kind: 'appointment' }]);
    expect(busy?.get('2030-01-07')).toEqual([{ start: 0, end: 30, kind: 'appointment' }]);
  });
});

describe('a chosen slot is held', () => {
  const url = (K: { slug: string }) => `/api/public/clinics/${K.slug}/booking-requests`;
  const slots = async (K: { slug: string }, date: string) => (await pub().get(`/api/public/clinics/${K.slug}/slots?date=${date}`)).body.slots;

  it('a request takes its slot; others cannot; dismissing frees it; appointments hold time too', async () => {
    const K = await signupClinic('Hold Clinic');
    const target = day(3);
    const put = (body: object) => K.admin.put(`/api/online-booking/branches/${K.mainFacilityId}`).send(body);
    expect((await put({ slotMinutes: 15, hours: [{ dayOfWeek: weekday(target), start: '09:00', end: '10:00' }] })).status).toBe(200);
    expect(await slots(K, target)).toEqual(['09:00', '09:15', '09:30', '09:45']);

    expect((await pub().post(url(K)).send({ name: 'Ravi', phone: '9822200001', age: 30, preferredDate: target, preferredTime: '09:15' })).status).toBe(202);
    expect(await slots(K, target)).toEqual(['09:00', '09:30', '09:45']);

    const taken = await pub().post(url(K)).send({ name: 'Sita', phone: '9822200002', age: 30, preferredDate: target, preferredTime: '09:15' });
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe('SLOT_TAKEN');
    // The same person sending it again is fine and adds nothing.
    expect((await pub().post(url(K)).send({ name: 'Ravi', phone: '9822200001', age: 30, preferredDate: target, preferredTime: '09:15' })).status).toBe(202);
    expect(await prisma.bookingRequest.count({ where: { organizationId: K.orgId, preferredTime: '09:15' } })).toBe(1);

    // The staff day view shows who holds what, as counts only.
    const board = await K.admin.get(`/api/online-booking/branches/${K.mainFacilityId}/day?date=${target}`);
    expect(board.status).toBe(200);
    expect(board.body.slots.find((x: { start: string }) => x.start === '09:15')).toMatchObject({ requests: 1, free: 0 });
    expect(JSON.stringify(board.body)).not.toContain('Ravi');
    const other = await signupClinic();
    expect((await other.admin.get(`/api/online-booking/branches/${K.mainFacilityId}/day?date=${target}`)).status).toBe(404);
    expect((await K.admin.get(`/api/online-booking/branches/${K.mainFacilityId}/day?date=tomorrow`)).status).toBe(400);

    // Dismissing the request frees the slot.
    const ravi = await prisma.bookingRequest.findFirstOrThrow({ where: { organizationId: K.orgId, name: 'Ravi' } });
    await K.admin.patch(`/api/booking-requests/${ravi.id}`).send({ status: 'Dismissed' });
    expect(await slots(K, target)).toEqual(['09:00', '09:15', '09:30', '09:45']);

    // A 30-minute appointment booked by staff at 09:30 takes 09:30 and 09:45; cancelling it frees both.
    const visit = await book(K.admin, { doctorId: K.adminId, date: target, time: '09:30', duration: 30 });
    expect(visit.status).toBe(201);
    expect(await slots(K, target)).toEqual(['09:00', '09:15']);
    expect((await pub().post(url(K)).send({ name: 'Sita', phone: '9822200002', age: 30, preferredDate: target, preferredTime: '09:45' })).body.code).toBe('SLOT_TAKEN');
    await K.admin.put(`/api/appointments/${visit.body.id}/status`).send({ status: 'Cancelled' });
    expect(await slots(K, target)).toEqual(['09:00', '09:15', '09:30', '09:45']);
  });

  it('patients per slot: the slot closes when it is full; a booked request keeps holding through its appointment', async () => {
    const K = await signupClinic('Capacity Clinic');
    const target = day(4);
    const put = (body: object) => K.admin.put(`/api/online-booking/branches/${K.mainFacilityId}`).send(body);
    expect((await put({ capacity: 0 })).status).toBe(400);
    expect((await put({ capacity: 11 })).status).toBe(400);
    const saved = await put({ slotMinutes: 30, capacity: 2, hours: [{ dayOfWeek: weekday(target), start: '10:00', end: '10:30' }] });
    expect(saved.status).toBe(200);
    expect(saved.body.capacity).toBe(2);
    const log = await prisma.auditLog.findFirst({ where: { organizationId: K.orgId, action: 'online-booking.update' }, orderBy: { createdAt: 'desc' } });
    expect(JSON.stringify(log?.changes)).toContain('"capacity":2');

    expect((await pub().post(url(K)).send({ name: 'P1', phone: '9833300001', age: 30, preferredDate: target, preferredTime: '10:00' })).status).toBe(202);
    expect(await slots(K, target)).toEqual(['10:00']);
    expect((await pub().post(url(K)).send({ name: 'P2', phone: '9833300002', age: 30, preferredDate: target, preferredTime: '10:00' })).status).toBe(202);
    expect(await slots(K, target)).toEqual([]);
    expect((await pub().post(url(K)).send({ name: 'P3', phone: '9833300003', age: 30, preferredDate: target, preferredTime: '10:00' })).body.code).toBe('SLOT_TAKEN');
    // The only slot of the day is full, so the day is no longer offered.
    const page = await pub().get(`/api/public/clinics/${K.slug}`);
    expect(page.body.facilities[0].booking.openDates).not.toContain(target);
    const settings = await K.admin.get('/api/online-booking');
    expect(settings.body.branches[0].nextOpenDates).not.toContain(target);

    // Booking P1's request: the request stops holding, its appointment holds instead, so the slot stays full.
    const p1 = await prisma.bookingRequest.findFirstOrThrow({ where: { organizationId: K.orgId, name: 'P1' } });
    const booked = await K.admin.post('/api/appointments').send({
      isNewPatient: true, name: 'P1', age: 30, gender: 'Male', phone: p1.phone,
      date: target, time: '10:00', duration: 30, reason: 'Online request', source: 'online-request',
      doctorId: K.adminId, bookingRequestId: p1.id,
    });
    expect(booked.status).toBe(201);
    expect(await slots(K, target)).toEqual([]);
    const board = await K.admin.get(`/api/online-booking/branches/${K.mainFacilityId}/day?date=${target}`);
    expect(board.body.slots).toEqual([{ start: '10:00', end: '10:30', requests: 1, appointments: 1, free: 0, past: false }]);
  });

  it('when many patients press send at the same moment, only the free places are given', async () => {
    const K = await signupClinic('Race Clinic');
    const target = day(5);
    await K.admin.put(`/api/online-booking/branches/${K.mainFacilityId}`).send({ slotMinutes: 30, hours: [{ dayOfWeek: weekday(target), start: '11:00', end: '12:00' }] });
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => pub().post(url(K)).send({ name: `Racer ${i}`, phone: `98444000${10 + i}`, age: 30, preferredDate: target, preferredTime: '11:00' })),
    );
    expect(results.filter((r) => r.status === 202)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409 && r.body.code === 'SLOT_TAKEN')).toHaveLength(5);
    expect(await prisma.bookingRequest.count({ where: { organizationId: K.orgId, preferredTime: '11:00' } })).toBe(1);

    // The same person double-clicking only ever creates one request.
    const twice = await Promise.all(
      [0, 1, 2].map(() => pub().post(url(K)).send({ name: 'Double', phone: '9844400099', age: 30, preferredDate: target, preferredTime: '11:30' })),
    );
    expect(twice.every((r) => r.status === 202)).toBe(true);
    expect(await prisma.bookingRequest.count({ where: { organizationId: K.orgId, phone: '9844400099' } })).toBe(1);
    expect(await slots(K, target)).toEqual([]);
  });
});

describe('online booking settings and the public page', () => {
  it('admin sets hours; the public page offers exactly those slots; requests must match one', async () => {
    const K = await signupClinic('Hours Clinic');
    const target = day(3);
    const wd = weekday(target);
    const put = (agent: typeof K.admin, body: object) => agent.put(`/api/online-booking/branches/${K.mainFacilityId}`).send(body);

    expect((await put(K.admin, { hours: [{ dayOfWeek: wd, start: '09:00', end: '10:00' }, { dayOfWeek: wd, start: '09:30', end: '11:00' }] })).body.code).toBe('BAD_HOURS');
    expect((await put(K.admin, { slotMinutes: 60, hours: [{ dayOfWeek: wd, start: '09:00', end: '09:30' }] })).body.code).toBe('BAD_HOURS');
    expect((await put(K.admin, { hours: [{ dayOfWeek: wd, start: '11:00', end: '10:00' }] })).body.code).toBe('BAD_HOURS');
    expect((await put(K.admin, { slotMinutes: 25 })).status).toBe(400);
    const rec = await addStaff(K, 'RECEPTIONIST');
    expect((await put(rec.agent, { hours: [] })).status).toBe(403);

    const ok = await put(K.admin, {
      slotMinutes: 30,
      hours: [{ dayOfWeek: wd, start: '09:00', end: '10:30' }, { dayOfWeek: wd, start: '16:00', end: '17:00' }],
    });
    expect(ok.status).toBe(200);
    expect(ok.body.hours).toEqual([{ dayOfWeek: wd, start: '09:00', end: '10:30' }, { dayOfWeek: wd, start: '16:00', end: '17:00' }]);
    expect(ok.body.nextOpenDates.every((d: string) => weekday(d) === wd)).toBe(true);
    expect(await prisma.auditLog.count({ where: { organizationId: K.orgId, action: 'online-booking.update' } })).toBe(1);

    const settings = await rec.agent.get('/api/online-booking');
    expect(settings.status).toBe(200);
    expect(settings.body.slug).toBe(K.slug);
    expect(settings.body.branches[0].slotMinutes).toBe(30);

    const page = await pub().get(`/api/public/clinics/${K.slug}`);
    const booking = page.body.facilities[0].booking;
    expect(booking.fixedHours).toBe(true);
    expect(booking.openDates).toContain(target);
    expect(booking.openDates.every((d: string) => weekday(d) === wd)).toBe(true);

    const slots = await pub().get(`/api/public/clinics/${K.slug}/slots?date=${target}`);
    expect(slots.status).toBe(200);
    expect(slots.body.slots).toEqual(['09:00', '09:30', '10:00', '16:00', '16:30']);
    expect((await pub().get(`/api/public/clinics/${K.slug}/slots?date=${day(4)}`)).body.slots).toEqual([]);

    const url = `/api/public/clinics/${K.slug}/booking-requests`;
    expect((await pub().post(url).send({ name: 'A', phone: '9844444441', age: 30 })).body.code).toBe('SLOT_REQUIRED');
    expect((await pub().post(url).send({ name: 'A', phone: '9844444441', age: 30, preferredDate: target, preferredTime: '10:30' })).body.code).toBe('SLOT_UNAVAILABLE');
    expect((await pub().post(url).send({ name: 'A', phone: '9844444441', age: 30, preferredDate: day(4), preferredTime: '09:00' })).body.code).toBe('DAY_CLOSED');
    const good = await pub().post(url).send({ name: 'A', phone: '9844444441', age: 30, preferredDate: target, preferredTime: '16:30' });
    expect(good.status).toBe(202);
    const row = await prisma.bookingRequest.findFirst({ where: { organizationId: K.orgId, name: 'A' } });
    expect(row).toMatchObject({ preferredDate: target, preferredTime: '16:30', facilityId: K.mainFacilityId });

    // Clearing the hours goes back to "any day and time".
    const cleared = await put(K.admin, { hours: [] });
    expect(cleared.body.nextOpenDates).toBeNull();
    expect((await pub().post(url).send({ name: 'B', phone: '9844444442', age: 30, preferredDate: day(4), preferredTime: '13:13' })).status).toBe(202);
  });

  it('closed days remove slots and block requests; removing them reopens the day', async () => {
    const K = await signupClinic('Closed Days Clinic');
    const target = day(5);
    await K.admin.put(`/api/online-booking/branches/${K.mainFacilityId}`).send({ hours: [{ dayOfWeek: weekday(target), start: '10:00', end: '12:00' }] });
    const add = (body: object) => K.admin.post(`/api/online-booking/branches/${K.mainFacilityId}/closures`).send(body);

    expect((await add({ startDate: day(3), endDate: day(2) })).body.code).toBe('BAD_DATES');
    expect((await add({ startDate: day(-5), endDate: day(-1) })).body.code).toBe('BAD_DATES');
    const closure = await add({ startDate: target, endDate: target, reason: 'Retreat week' });
    expect(closure.status).toBe(201);

    const page = await pub().get(`/api/public/clinics/${K.slug}`);
    expect(page.body.facilities[0].booking.openDates).not.toContain(target);
    expect(page.body.facilities[0].booking.closed).toEqual([{ startDate: target, endDate: target }]);
    expect(JSON.stringify(page.body)).not.toContain('Retreat week'); // the reason stays private
    expect((await pub().get(`/api/public/clinics/${K.slug}/slots?date=${target}`)).body.slots).toEqual([]);
    const url = `/api/public/clinics/${K.slug}/booking-requests`;
    expect((await pub().post(url).send({ name: 'C', phone: '9855555551', age: 30, preferredDate: target, preferredTime: '10:00' })).body.code).toBe('DAY_CLOSED');

    const other = await signupClinic();
    expect((await other.admin.delete(`/api/online-booking/closures/${closure.body.id}`)).status).toBe(404);
    expect((await other.admin.put(`/api/online-booking/branches/${K.mainFacilityId}`).send({ hours: [] })).status).toBe(404);

    expect((await K.admin.delete(`/api/online-booking/closures/${closure.body.id}`)).status).toBe(200);
    expect((await pub().get(`/api/public/clinics/${K.slug}/slots?date=${target}`)).body.slots).toEqual(['10:00', '10:30', '11:00', '11:30']);
    expect(await prisma.auditLog.count({ where: { organizationId: K.orgId, action: { startsWith: 'online-booking.closure' } } })).toBe(2);
  });

  it('without hours any day and time is accepted, except closed days', async () => {
    const K = await signupClinic('Open Clinic');
    await K.admin.post(`/api/online-booking/branches/${K.mainFacilityId}/closures`).send({ startDate: day(5), endDate: day(6) });
    const url = `/api/public/clinics/${K.slug}/booking-requests`;
    expect((await pub().post(url).send({ name: 'D', phone: '9866666661', age: 30, preferredDate: day(6) })).body.code).toBe('DAY_CLOSED');
    expect((await pub().post(url).send({ name: 'D', phone: '9866666661', age: 30, preferredDate: day(7), preferredTime: '11:11' })).status).toBe(202);
    expect((await pub().post(url).send({ name: 'E', phone: '9866666662', age: 30 })).status).toBe(202);
  });

  it('with two branches and hours, the patient must choose a branch', async () => {
    const K = await signupClinic('Two Hours Clinic');
    await K.admin.post('/api/facilities').send({ name: 'Second' });
    await K.admin.put(`/api/online-booking/branches/${K.mainFacilityId}`).send({ hours: [{ dayOfWeek: weekday(day(3)), start: '10:00', end: '11:00' }] });
    const url = `/api/public/clinics/${K.slug}/booking-requests`;
    expect((await pub().post(url).send({ name: 'F', phone: '9877777771', age: 30, preferredDate: day(3), preferredTime: '10:00' })).body.code).toBe('BRANCH_REQUIRED');
    expect((await pub().get(`/api/public/clinics/${K.slug}/slots?date=${day(3)}`)).body.code).toBe('BRANCH_REQUIRED');
    expect((await pub().post(url).send({ name: 'F', phone: '9877777771', age: 30, preferredDate: day(3), preferredTime: '10:00', facilityId: K.mainFacilityId })).status).toBe(202);
  });
});

describe('online requests inbox', () => {
  it('searches by name or phone, counts by status and paginates', async () => {
    const K = await signupClinic('Inbox Clinic');
    const url = `/api/public/clinics/${K.slug}/booking-requests`;
    await pub().post(url).send({ name: 'Kavya Menon', phone: '9811100001', age: 30 });
    await pub().post(url).send({ name: 'Rohit Shah', phone: '9811100002', age: 30 });
    await pub().post(url).send({ name: 'Leela Das', phone: '9811100003', age: 30 });

    const page1 = await K.admin.get('/api/booking-requests?status=New&limit=2&page=1');
    expect(page1.body.data).toHaveLength(2);
    expect(page1.body.meta).toMatchObject({ total: 3, totalPages: 2, page: 1 });
    expect(page1.body.counts).toEqual({ New: 3, Converted: 0, Dismissed: 0 });
    const page2 = await K.admin.get('/api/booking-requests?status=New&limit=2&page=2');
    expect(page2.body.data).toHaveLength(1);

    expect((await K.admin.get('/api/booking-requests?q=kavya')).body.data.map((r: { name: string }) => r.name)).toEqual(['Kavya Menon']);
    expect((await K.admin.get('/api/booking-requests?q=100002')).body.data.map((r: { name: string }) => r.name)).toEqual(['Rohit Shah']);

    const leela = page1.body.data.concat(page2.body.data).find((r: { name: string }) => r.name === 'Leela Das');
    await K.admin.patch(`/api/booking-requests/${leela.id}`).send({ status: 'Dismissed' });
    const after = await K.admin.get('/api/booking-requests?status=Dismissed');
    expect(after.body.data.map((r: { name: string }) => r.name)).toEqual(['Leela Das']);
    expect(after.body.counts).toEqual({ New: 2, Converted: 0, Dismissed: 1 });
  });
});
