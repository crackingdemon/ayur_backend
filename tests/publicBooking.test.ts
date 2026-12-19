import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { addStaff, app, day, signupClinic, type Clinic, type Staff } from './helpers';
import { prisma } from '../src/lib/prisma';

describe('public booking page → staff inbox → appointment', () => {
  let C: Clinic;
  let rec: Staff;
  let doc: Staff;
  const pub = () => request(app());

  beforeAll(async () => {
    C = await signupClinic('Public Clinic');
    rec = await addStaff(C, 'RECEPTIONIST');
    doc = await addStaff(C, 'DOCTOR');
  });

  it('exposes only public clinic fields', async () => {
    const res = await pub().get(`/api/public/clinics/${C.slug}`);
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Public Clinic');
    expect(res.body.facilities).toHaveLength(1);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(C.orgId);
    expect(text).not.toContain(C.email);
    expect(text).not.toMatch(/passwordHash|members|patients/);
    expect((await pub().get('/api/public/clinics/no-such-clinic')).status).toBe(404);
    expect((await pub().get('/api/public/clinics/..%2F..%2Fetc')).status).toBe(400);
  });

  it('collects age (required) and gender (optional) and shows them to staff', async () => {
    const url = `/api/public/clinics/${C.slug}/booking-requests`;
    const noAge = await pub().post(url).send({ name: 'Ageless', phone: '9811122233' });
    expect(noAge.status).toBe(400);
    expect(noAge.body.error).toMatch(/age/i);
    for (const age of [-1, 121, 30.5, '30']) {
      expect((await pub().post(url).send({ name: 'Bad Age', phone: '9811122233', age })).status, String(age)).toBe(400);
    }
    expect((await pub().post(url).send({ name: 'Bad Gender', phone: '9811122233', age: 30, gender: 'M' })).status).toBe(400);
    expect((await pub().post(url).send({ name: 'Baby Ravi', phone: '9811122234', age: 0, gender: 'Male' })).status).toBe(202);
    expect((await pub().post(url).send({ name: 'Gita Rao', phone: '9811122235', age: 67 })).status).toBe(202);
    const list = await rec.agent.get('/api/booking-requests?status=New&limit=50');
    const baby = list.body.data.find((r: { name: string }) => r.name === 'Baby Ravi');
    const gita = list.body.data.find((r: { name: string }) => r.name === 'Gita Rao');
    expect(baby).toMatchObject({ age: 0, gender: 'Male' });
    expect(gita).toMatchObject({ age: 67, gender: null });
    await prisma.bookingRequest.deleteMany({ where: { organizationId: C.orgId } });
  });

  it('accepts a request; validates date and phone; honeypot is silently dropped', async () => {
    const url = `/api/public/clinics/${C.slug}/booking-requests`;
    const ok = await pub().post(url).send({ name: 'Asha', phone: '+91 98765-43210', age: 30, preferredDate: day(2), preferredTime: '10:30' });
    expect(ok.status).toBe(202);
    expect((await pub().post(url).send({ name: 'Old', phone: '9876543210', age: 30, preferredDate: day(-1) })).body.code).toBe('DATE_IN_PAST');
    expect((await pub().post(url).send({ name: 'Bad', phone: 'call me', age: 30 })).status).toBe(400);
    expect((await pub().post(url).send({ name: 'X', phone: '9876543210', age: 30, organizationId: C.orgId })).status).toBe(400);

    const bot = await pub().post(url).send({ name: 'Bot', phone: '9000000001', age: 30, website: 'http://spam.example' });
    expect(bot.status).toBe(202);
    expect(await prisma.bookingRequest.count({ where: { name: 'Bot' } })).toBe(0);

    // resubmitting the same request does not create duplicates
    await pub().post(url).send({ name: 'Asha', phone: '+91 98765-43210', age: 30, preferredDate: day(2), preferredTime: '10:30' });
    expect(await prisma.bookingRequest.count({ where: { organizationId: C.orgId, phone: '+919876543210' } })).toBe(1);
  });

  it('staff convert a request by booking it; it cannot be converted twice', async () => {
    const inbox = await rec.agent.get('/api/booking-requests?status=New');
    expect(inbox.status).toBe(200);
    const reqRow = inbox.body.data.find((r: { name: string }) => r.name === 'Asha');
    expect(reqRow).toBeTruthy();

    const bookIt = (agent: Staff['agent']) =>
      agent.post('/api/appointments').send({
        isNewPatient: true, name: 'Asha', age: 33, gender: 'Female', phone: reqRow.phone,
        date: day(2), time: '10:30', duration: 15, reason: 'Online request', source: 'Online',
        doctorId: doc.id, bookingRequestId: reqRow.id,
      });
    const first = await bookIt(rec.agent);
    expect(first.status).toBe(201);
    const after = await prisma.bookingRequest.findUnique({ where: { id: reqRow.id } });
    expect(after!.status).toBe('Converted');
    expect(after!.visitId).toBe(first.body.id);

    const second = await bookIt(C.admin);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('REQUEST_ALREADY_HANDLED');
    expect((await rec.agent.patch(`/api/booking-requests/${reqRow.id}`).send({ status: 'Dismissed' })).status).toBe(409);
  });

  it('requests are private to the clinic', async () => {
    const other = await signupClinic();
    const res = await other.admin.get('/api/booking-requests');
    expect(res.body.data).toHaveLength(0);
    const anyRow = await prisma.bookingRequest.findFirst({ where: { organizationId: C.orgId } });
    expect((await other.admin.patch(`/api/booking-requests/${anyRow!.id}`).send({ status: 'Dismissed' })).status).toBe(404);
    const conv = await other.admin.post('/api/appointments').send({
      isNewPatient: true, name: 'x', age: 1, gender: 'M', phone: '1234567', date: day(3), time: '10:00', duration: 15,
      reason: 'x', source: 'x', doctorId: other.adminId, bookingRequestId: anyRow!.id,
    });
    expect(conv.status).toBeGreaterThanOrEqual(400);
  });
});

describe('branches on the public booking page', () => {
  const pub = () => request(app());

  it('a hidden branch is not listed and cannot be requested; the one listed branch is used by default', async () => {
    const K = await signupClinic('Two Branch Clinic');
    const url = `/api/public/clinics/${K.slug}/booking-requests`;
    const second = await K.admin.post('/api/facilities').send({ name: 'Jungle Branch' });
    expect(second.status).toBe(201);
    expect(second.body.onlineBooking).toBe(true);

    let page = await pub().get(`/api/public/clinics/${K.slug}`);
    expect(page.body.facilities.map((f: { name: string }) => f.name)).toEqual(['Main Clinic', 'Jungle Branch']);
    expect(page.body.bookingOpen).toBe(true);

    const rec = await addStaff(K, 'RECEPTIONIST');
    expect((await rec.agent.patch(`/api/facilities/${second.body.id}`).send({ onlineBooking: false })).status).toBe(403);

    const hide = await K.admin.patch(`/api/facilities/${second.body.id}`).send({ onlineBooking: false });
    expect(hide.status).toBe(200);
    expect(hide.body.onlineBooking).toBe(false);
    expect(await prisma.auditLog.count({ where: { organizationId: K.orgId, action: 'facility.update', entityId: second.body.id } })).toBe(1);

    page = await pub().get(`/api/public/clinics/${K.slug}`);
    expect(page.body.facilities.map((f: { id: string }) => f.id)).toEqual([K.mainFacilityId]);
    expect(JSON.stringify(page.body)).not.toContain('onlineBooking');

    const blocked = await pub().post(url).send({ name: 'Ravi', phone: '9811111111', age: 30, facilityId: second.body.id });
    expect(blocked.status).toBe(400);
    expect(blocked.body.code).toBe('UNKNOWN_BRANCH');
    expect(await prisma.bookingRequest.count({ where: { organizationId: K.orgId, name: 'Ravi' } })).toBe(0);

    expect((await pub().post(url).send({ name: 'Meera', phone: '9822222222', age: 30 })).status).toBe(202);
    const row = await prisma.bookingRequest.findFirst({ where: { organizationId: K.orgId, name: 'Meera' } });
    expect(row!.facilityId).toBe(K.mainFacilityId);

    // Inside the clinic the hidden branch is still a normal branch.
    expect((await K.admin.get('/api/facilities')).body).toHaveLength(2);
  });

  it('hiding every branch closes online booking', async () => {
    const K = await signupClinic('Closed Clinic');
    await K.admin.patch(`/api/facilities/${K.mainFacilityId}`).send({ onlineBooking: false });
    const page = await pub().get(`/api/public/clinics/${K.slug}`);
    expect(page.body.facilities).toHaveLength(0);
    expect(page.body.bookingOpen).toBe(false);
    const res = await pub().post(`/api/public/clinics/${K.slug}/booking-requests`).send({ name: 'Late', phone: '9833333333', age: 30 });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('BOOKING_CLOSED');

    await K.admin.patch(`/api/facilities/${K.mainFacilityId}`).send({ onlineBooking: true });
    expect((await pub().get(`/api/public/clinics/${K.slug}`)).body.bookingOpen).toBe(true);
  });
});
