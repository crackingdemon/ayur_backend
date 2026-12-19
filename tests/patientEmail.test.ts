import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addStaff, app, createPatient, day, signupClinic, uniq, type Agent, type Clinic, type Staff } from './helpers';
import { prisma } from '../src/lib/prisma';
import { MailError, configureMailForTests, type MailTransport, type OutgoingMail } from '../src/lib/mail';
import { drainMailOutbox } from '../src/services/mailWorker';
import { zonedToUtc } from '../src/lib/time';

/** Records every email instead of sending it; can be told to fail the next sends. */
class FakeMail implements MailTransport {
  sent: OutgoingMail[] = [];
  failures: MailError[] = [];
  async send(mail: OutgoingMail) {
    const failure = this.failures.shift();
    if (failure) throw failure;
    this.sent.push(mail);
    return { ref: `ref-${this.sent.length}` };
  }
}

const LINK = 'https://meet.google.com/abc-defg-hij';
const CC = 'ayurveda@akhanda.test';
const pub = () => request(app());
const ics = (m: OutgoingMail) => Buffer.from(m.attachments?.[0]?.content ?? '', 'base64').toString('utf8');
/** "2026-12-24" + "10:00" IST → "20261224T043000Z" */
const utcStamp = (date: string, time: string) => zonedToUtc(date, time, 'Asia/Kolkata').toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

async function bookOnline(
  agent: Agent,
  input: {
    doctorId: string;
    date?: string;
    time?: string;
    duration?: number;
    email?: string;
    patientId?: string;
    isOnline?: boolean;
    notifyPatient?: boolean;
    allowSharedLink?: boolean;
    bookingRequestId?: string;
    name?: string;
  },
) {
  return agent.post('/api/appointments').send({
    isNewPatient: !input.patientId,
    ...(input.patientId ? { patientId: input.patientId } : { name: input.name ?? uniq('Patient '), age: 35, gender: 'Female', phone: '9812345678' }),
    date: input.date ?? day(3),
    time: input.time ?? '10:00',
    duration: input.duration ?? 30,
    reason: 'Consultation',
    source: input.bookingRequestId ? 'online-request' : 'phone',
    doctorId: input.doctorId,
    ...(input.email !== undefined ? { email: input.email } : {}),
    isOnline: input.isOnline ?? true,
    notifyPatient: input.notifyPatient ?? true,
    ...(input.allowSharedLink ? { allowSharedLink: true } : {}),
    ...(input.bookingRequestId ? { bookingRequestId: input.bookingRequestId } : {}),
  });
}

describe('patient emails', () => {
  const mail = new FakeMail();
  let C: Clinic;
  let vd: Staff;
  let vd2: Staff;
  let vd3: Staff;
  let rec: Staff;
  let other: Clinic;

  beforeAll(async () => {
    C = await signupClinic('Akhanda Test Clinic');
    vd = await addStaff(C, 'DOCTOR', { name: 'Vd Rao' });
    vd2 = await addStaff(C, 'DOCTOR', { name: 'Vd Iyer' });
    vd3 = await addStaff(C, 'DOCTOR', { name: 'Vd Menon' });
    rec = await addStaff(C, 'RECEPTIONIST');
    other = await signupClinic('Other Clinic');
    configureMailForTests(mail, { from: 'notify@akhanda.test', fromName: undefined, replyTo: CC, cc: [CC], orgIds: [C.orgId] });
    const on = await C.admin.patch('/api/organization/patient-emails').send({ emailPatients: true, meetingLink: LINK });
    expect(on.status).toBe(200);
  });

  afterAll(() => configureMailForTests(null, { orgIds: [] }));

  beforeEach(async () => {
    // Each test starts with nothing left to send from the one before.
    mail.failures = [];
    await drainMailOutbox();
    mail.sent = [];
  });

  describe('clinic settings', () => {
    it('shows the sender, copies and meeting link to staff; only admins change them', async () => {
      const s = await rec.agent.get('/api/organization/patient-emails');
      expect(s.status).toBe(200);
      expect(s.body).toMatchObject({
        available: true,
        enabled: true,
        meetingLink: LINK,
        sender: { address: 'notify@akhanda.test', name: 'Akhanda Test Clinic' },
        replyTo: CC,
        cc: [CC],
      });
      expect((await rec.agent.patch('/api/organization/patient-emails').send({ emailPatients: false })).status).toBe(403);
    });

    it('accepts only full https meeting links', async () => {
      for (const bad of ['meet.google.com/abc', 'http://meet.google.com/abc', 'https://', 'javascript:alert(1)']) {
        const res = await C.admin.patch('/api/organization/patient-emails').send({ meetingLink: bad });
        expect(res.status, bad).toBe(400);
      }
      expect((await C.admin.get('/api/organization/patient-emails')).body.meetingLink).toBe(LINK);
    });

    it('a clinic the server does not email for cannot switch emails on, and its public form asks no email', async () => {
      const s = await other.admin.get('/api/organization/patient-emails');
      expect(s.body).toMatchObject({ available: false, enabled: false, sender: null, cc: [] });
      const on = await other.admin.patch('/api/organization/patient-emails').send({ emailPatients: true });
      expect(on.status).toBe(400);
      expect(on.body.code).toBe('EMAIL_UNAVAILABLE');
      expect((await pub().get(`/api/public/clinics/${other.slug}`)).body.emailRequired).toBe(false);
      const req = await pub().post(`/api/public/clinics/${other.slug}/booking-requests`).send({ name: 'No Mail', phone: '9800000001', age: 40 });
      expect(req.status).toBe(202);
    });
  });

  describe('confirming an online request', () => {
    it('asks the public for an email, then emails the confirmation with the meeting link, copied to the clinic', async () => {
      const page = await pub().get(`/api/public/clinics/${C.slug}`);
      expect(page.body.emailRequired).toBe(true);
      const url = `/api/public/clinics/${C.slug}/booking-requests`;
      const noMail = await pub().post(url).send({ name: 'Asha Online', phone: '9811111111', age: 33 });
      expect(noMail.status).toBe(400);
      expect(noMail.body.code).toBe('EMAIL_REQUIRED');
      expect((await pub().post(url).send({ name: 'Asha Online', phone: '9811111111', age: 33, email: 'not-an-email' })).status).toBe(400);
      const sent = await pub().post(url).send({ name: 'Asha Online', phone: '9811111111', age: 33, email: ' Asha@Example.COM ' });
      expect(sent.status).toBe(202);

      const inbox = await rec.agent.get('/api/booking-requests?status=New');
      const request = inbox.body.data.find((r: { name: string }) => r.name === 'Asha Online');
      expect(request.email).toBe('asha@example.com');
      expect((await rec.agent.get('/api/booking-requests?q=asha@example')).body.data.length).toBe(1);

      const d = day(3);
      const booked = await bookOnline(rec.agent, { doctorId: vd.id, date: d, time: '10:00', email: request.email, bookingRequestId: request.id, name: 'Asha Online' });
      expect(booked.status).toBe(201);
      expect(booked.body.isOnline).toBe(true);
      expect(booked.body.email).toMatchObject({ status: 'queued', to: 'asha@example.com' });
      expect(booked.body.patient.email).toBe('asha@example.com');

      // Queued with the booking, sent afterwards.
      let history = await rec.agent.get(`/api/appointments/${booked.body.id}/emails`);
      expect(history.body).toHaveLength(1);
      expect(history.body[0].status).toBe('Pending');
      expect(mail.sent).toHaveLength(0);

      await drainMailOutbox();
      expect(mail.sent).toHaveLength(1);
      const m = mail.sent[0];
      expect(m.to.address).toBe('asha@example.com');
      expect(m.cc).toEqual([CC]);
      expect(m.replyTo).toBe(CC);
      expect(m.from).toEqual({ address: 'notify@akhanda.test', name: 'Akhanda Test Clinic' });
      expect(m.subject).toMatch(/^Confirmed: your online consultation on .+, 10:00 AM IST$/);
      expect(m.html).toContain(LINK);
      expect(m.html).toContain('Vd Rao');
      expect(m.html).toContain(booked.body.patient.patientCode);
      expect(m.html).toContain('India Standard Time (GMT+05:30)');
      expect(m.text).toContain(`Join the consultation: ${LINK}`);
      expect(m.text).toContain('10:00 AM – 10:30 AM');
      expect(m.attachments?.[0]).toMatchObject({ name: 'invite.ics', mimeType: 'text/calendar' });
      const cal = ics(m);
      expect(cal).toContain(`DTSTART:${utcStamp(d, '10:00')}`);
      expect(cal).toContain(`DTEND:${utcStamp(d, '10:30')}`);
      expect(cal).toContain(`UID:visit-${booked.body.id}@vaidyaos`);
      expect(cal).toContain('SEQUENCE:0');
      expect(cal.split('\r\n').every((line) => Buffer.byteLength(line) <= 75)).toBe(true);

      history = await rec.agent.get(`/api/appointments/${booked.body.id}/emails`);
      expect(history.body[0]).toMatchObject({ status: 'Sent', toEmail: 'asha@example.com', attempts: 1 });
      expect(history.body[0].sentAt).toBeTruthy();
    });

    it('an in-person appointment gets the branch, not a link', async () => {
      const booked = await bookOnline(rec.agent, { doctorId: vd.id, date: day(6), time: '09:00', email: 'walkin@example.com', isOnline: false });
      expect(booked.status).toBe(201);
      await drainMailOutbox();
      expect(mail.sent).toHaveLength(1);
      expect(mail.sent[0].subject).toMatch(/^Confirmed: your appointment on /);
      expect(mail.sent[0].html).not.toContain(LINK);
      expect(mail.sent[0].text).toContain('Where: ');
    });
  });

  describe('changes are emailed to patients who were told about the appointment', () => {
    it('new time, cancelled, back on, new Vaidya', async () => {
      const d = day(7);
      const booked = await bookOnline(rec.agent, { doctorId: vd.id, date: d, time: '10:00', email: 'ravi@example.com' });
      expect(booked.status).toBe(201);
      const id = booked.body.id;
      await drainMailOutbox();

      const moved = await rec.agent.put(`/api/appointments/${id}/schedule`).send({ date: d, time: '11:00', duration: 30, reason: 'patient asked' });
      expect(moved.status).toBe(200);
      expect(moved.body.email.status).toBe('queued');
      await drainMailOutbox();
      expect(mail.sent[1].subject).toMatch(/^New time: your online consultation is now on .+, 11:00 AM IST$/);
      expect(mail.sent[1].text).toContain('Previously ');
      expect(ics(mail.sent[1])).toContain('SEQUENCE:1');
      expect(ics(mail.sent[1])).toContain(`DTSTART:${utcStamp(d, '11:00')}`);

      const cancelled = await rec.agent.put(`/api/appointments/${id}/status`).send({ status: 'Cancelled' });
      expect(cancelled.status).toBe(200);
      await drainMailOutbox();
      expect(mail.sent[2].subject).toMatch(/^Cancelled: /);
      expect(mail.sent[2].attachments).toBeUndefined();
      expect(mail.sent[2].html).not.toContain(LINK);

      const restored = await rec.agent.put(`/api/appointments/${id}/status`).send({ status: 'Scheduled' });
      expect(restored.status).toBe(200);
      await drainMailOutbox();
      expect(mail.sent[3].subject).toMatch(/^Back on: /);

      const moved2 = await C.admin.put(`/api/appointments/${id}/doctor`).send({ doctorId: vd2.id, reason: 'Vd Rao away' });
      expect(moved2.status).toBe(200);
      await drainMailOutbox();
      expect(mail.sent[4].subject).toMatch(/^Updated: /);
      expect(mail.sent[4].text).toContain('Vaidya: Vd Iyer');

      // Checking in is not news for the patient.
      await rec.agent.put(`/api/appointments/${id}/status`).send({ status: 'Waiting' });
      await drainMailOutbox();
      expect(mail.sent).toHaveLength(5);
      const history = await rec.agent.get(`/api/appointments/${id}/emails`);
      expect(history.body.map((e: { kind: string }) => e.kind)).toEqual([
        'appointment.updated',
        'appointment.restored',
        'appointment.cancelled',
        'appointment.rescheduled',
        'appointment.confirmed',
      ]);
      expect(history.body.every((e: { status: string }) => e.status === 'Sent')).toBe(true);
    });

    it('a booking that did not email the patient stays silent when it changes', async () => {
      const booked = await bookOnline(rec.agent, { doctorId: vd.id, date: day(8), time: '10:00', email: 'quiet@example.com', notifyPatient: false });
      expect(booked.body.email.status).toBe('not-requested');
      const moved = await rec.agent.put(`/api/appointments/${booked.body.id}/schedule`).send({ date: day(8), time: '12:00', duration: 30, reason: 'later' });
      expect(moved.body.email.status).toBe('not-requested');
      await drainMailOutbox();
      expect(mail.sent).toHaveLength(0);
    });

    it('only the latest email goes out when the appointment changes before the first is sent', async () => {
      const booked = await bookOnline(rec.agent, { doctorId: vd.id, date: day(9), time: '10:00', email: 'quick@example.com' });
      await rec.agent.put(`/api/appointments/${booked.body.id}/schedule`).send({ date: day(9), time: '15:00', duration: 30, reason: 'clash' });
      await drainMailOutbox();
      expect(mail.sent).toHaveLength(1);
      expect(mail.sent[0].subject).toMatch(/3:00 PM IST$/);
      const history = await rec.agent.get(`/api/appointments/${booked.body.id}/emails`);
      expect(history.body.map((e: { status: string }) => e.status)).toEqual(['Sent', 'Superseded']);
    });
  });

  describe('who gets nothing', () => {
    it('no address, emails switched off', async () => {
      const p = await createPatient(rec.agent);
      const noMail = await bookOnline(rec.agent, { doctorId: vd.id, date: day(10), time: '10:00', patientId: p.id });
      expect(noMail.body.email.status).toBe('no-email');

      expect((await C.admin.patch('/api/organization/patient-emails').send({ emailPatients: false })).status).toBe(200);
      const off = await bookOnline(rec.agent, { doctorId: vd.id, date: day(10), time: '11:00', email: 'off@example.com' });
      expect(off.body.email.status).toBe('off');
      expect((await pub().get(`/api/public/clinics/${C.slug}`)).body.emailRequired).toBe(false);
      expect((await C.admin.patch('/api/organization/patient-emails').send({ emailPatients: true })).status).toBe(200);
      await drainMailOutbox();
      expect(mail.sent).toHaveLength(0);
    });

    it('an address typed at the desk is saved on an existing patient', async () => {
      const p = await createPatient(rec.agent);
      const booked = await bookOnline(rec.agent, { doctorId: vd.id, date: day(10), time: '12:00', patientId: p.id, email: 'Later@Example.com' });
      expect(booked.body.email).toMatchObject({ status: 'queued', to: 'later@example.com' });
      expect((await rec.agent.get(`/api/patients/${p.id}`)).body.email).toBe('later@example.com');
      const cleared = await rec.agent.put(`/api/patients/${p.id}`).send({ email: '' });
      expect(cleared.status).toBe(200);
      expect(cleared.body.email).toBeNull();
      expect((await rec.agent.put(`/api/patients/${p.id}`).send({ email: 'bad@' })).status).toBe(400);
    });
  });

  describe('sending', () => {
    it('retries a temporary failure later, then sends', async () => {
      mail.failures = [new MailError('Mail service busy', false)];
      const booked = await bookOnline(rec.agent, { doctorId: vd.id, date: day(11), time: '10:00', email: 'retry@example.com' });
      await drainMailOutbox();
      expect(mail.sent).toHaveLength(0);
      let row = await prisma.emailOutbox.findFirstOrThrow({ where: { visitId: booked.body.id } });
      expect(row).toMatchObject({ status: 'Pending', attempts: 1, lastError: 'Mail service busy' });
      expect(row.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 30_000);

      await drainMailOutbox(); // not due yet
      expect(mail.sent).toHaveLength(0);
      await prisma.emailOutbox.update({ where: { id: row.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
      await drainMailOutbox();
      expect(mail.sent).toHaveLength(1);
      row = await prisma.emailOutbox.findFirstOrThrow({ where: { id: row.id } });
      expect(row).toMatchObject({ status: 'Sent', attempts: 2, lastError: null });
    });

    it('a refused email fails at once; a refused calendar file is dropped and the email still goes', async () => {
      mail.failures = [new MailError('Invalid recipient', true), new MailError('Invalid recipient', true)];
      const bad = await bookOnline(rec.agent, { doctorId: vd.id, date: day(11), time: '11:00', email: 'bounce@example.com' });
      await drainMailOutbox();
      expect(await prisma.emailOutbox.findFirstOrThrow({ where: { visitId: bad.body.id } })).toMatchObject({ status: 'Failed', lastError: 'Invalid recipient' });

      mail.failures = [new MailError('Attachment type not allowed', true)];
      const noIcs = await bookOnline(rec.agent, { doctorId: vd.id, date: day(11), time: '12:00', email: 'noics@example.com' });
      await drainMailOutbox();
      expect(mail.sent).toHaveLength(1);
      expect(mail.sent[0].attachments).toBeUndefined();
      const row = await prisma.emailOutbox.findFirstOrThrow({ where: { visitId: noIcs.body.id } });
      expect(row.status).toBe('Sent');
      expect(row.lastError).toMatch(/^Sent without the calendar file/);
    });

    it('nothing is sent once the appointment is over', async () => {
      const booked = await bookOnline(rec.agent, { doctorId: vd.id, date: day(11), time: '13:00', email: 'late@example.com' });
      await prisma.emailOutbox.updateMany({ where: { visitId: booked.body.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await drainMailOutbox();
      expect(mail.sent).toHaveLength(0);
      expect((await prisma.emailOutbox.findFirstOrThrow({ where: { visitId: booked.body.id } })).lastError).toMatch(/already over/);
    });

    it('concurrent runs send each email once', async () => {
      for (const t of ['14:00', '14:30', '15:00']) {
        expect((await bookOnline(rec.agent, { doctorId: vd2.id, date: day(12), time: t, email: `many${t.replace(':', '')}@example.com` })).status).toBe(201);
      }
      await Promise.all([drainMailOutbox(), drainMailOutbox(), drainMailOutbox()]);
      expect(mail.sent).toHaveLength(3);
      expect(new Set(mail.sent.map((m) => m.to.address)).size).toBe(3);
    });

    it('a stuck send (sender died) is picked up again', async () => {
      const booked = await bookOnline(rec.agent, { doctorId: vd.id, date: day(13), time: '10:00', email: 'stuck@example.com' });
      await prisma.emailOutbox.updateMany({ where: { visitId: booked.body.id }, data: { status: 'Sending', attempts: 1, lockedUntil: new Date(Date.now() - 1000) } });
      await drainMailOutbox();
      expect(mail.sent).toHaveLength(1);
    });
  });

  describe('one meeting link, no overlapping online consultations', () => {
    it('refuses a second online consultation on the same link at the same time, unless confirmed', async () => {
      const d = day(14);
      expect((await bookOnline(rec.agent, { doctorId: vd.id, date: d, time: '10:00', duration: 30, notifyPatient: false })).status).toBe(201);
      const clash = await bookOnline(rec.agent, { doctorId: vd2.id, date: d, time: '10:15', duration: 30, notifyPatient: false });
      expect(clash.status).toBe(409);
      expect(clash.body.code).toBe('MEETING_LINK_BUSY');
      expect(clash.body.error).toContain('Vd Rao');
      expect(clash.body.details.conflicts[0].doctor).toBe('Vd Rao');
      // In person: no link involved. Back to back: no overlap.
      expect((await bookOnline(rec.agent, { doctorId: vd2.id, date: d, time: '10:15', duration: 15, isOnline: false, notifyPatient: false })).status).toBe(201);
      expect((await bookOnline(rec.agent, { doctorId: vd2.id, date: d, time: '10:30', duration: 30, notifyPatient: false })).status).toBe(201);
      // The desk can still choose to share the room.
      expect((await bookOnline(rec.agent, { doctorId: vd2.id, date: d, time: '11:15', duration: 30, notifyPatient: false })).status).toBe(201);
      expect((await bookOnline(rec.agent, { doctorId: vd.id, date: d, time: '11:15', duration: 15, notifyPatient: false })).status).toBe(409);
      expect((await bookOnline(rec.agent, { doctorId: vd.id, date: d, time: '11:15', duration: 15, notifyPatient: false, allowSharedLink: true })).status).toBe(201);
    });

    it("a Vaidya's own link frees them from the clinic link; cancelled consultations free the time", async () => {
      const d = day(15);
      const first = await bookOnline(rec.agent, { doctorId: vd.id, date: d, time: '09:00', notifyPatient: false });
      expect((await bookOnline(rec.agent, { doctorId: vd2.id, date: d, time: '09:00', notifyPatient: false })).status).toBe(409);

      expect((await C.admin.patch(`/api/users/${vd2.id}`).send({ meetingLink: 'meet.google.com/xyz' })).status).toBe(400);
      const own = await C.admin.patch(`/api/users/${vd2.id}`).send({ meetingLink: 'https://meet.google.com/own-room-vd2' });
      expect(own.status).toBe(200);
      expect(own.body.meetingLink).toBe('https://meet.google.com/own-room-vd2');
      const parallel = await bookOnline(rec.agent, { doctorId: vd2.id, date: d, time: '09:00', email: 'own@example.com' });
      expect(parallel.status).toBe(201);
      await drainMailOutbox();
      expect(mail.sent[0].html).toContain('https://meet.google.com/own-room-vd2');
      expect(mail.sent[0].html).not.toContain(LINK);

      await rec.agent.put(`/api/appointments/${first.body.id}/status`).send({ status: 'Cancelled' });
      expect((await bookOnline(rec.agent, { doctorId: vd3.id, date: d, time: '09:00', notifyPatient: false })).status).toBe(201);
      // ...and the cancelled one cannot come back onto the taken room.
      const back = await rec.agent.put(`/api/appointments/${first.body.id}/status`).send({ status: 'Scheduled' });
      expect(back.status).toBe(409);
      expect(back.body.code).toBe('MEETING_LINK_BUSY');
      expect((await C.admin.patch(`/api/users/${vd2.id}`).send({ meetingLink: null })).body.meetingLink).toBeNull();
    });

    it('moving, re-assigning or switching to online checks the link too', async () => {
      const d = day(16);
      const a = await bookOnline(rec.agent, { doctorId: vd.id, date: d, time: '10:00', notifyPatient: false });
      const b = await bookOnline(rec.agent, { doctorId: vd2.id, date: d, time: '12:00', notifyPatient: false });
      const inPerson = await bookOnline(rec.agent, { doctorId: vd3.id, date: d, time: '10:00', isOnline: false, notifyPatient: false });

      const move = await rec.agent.put(`/api/appointments/${b.body.id}/schedule`).send({ date: d, time: '10:15', duration: 30, reason: 'earlier' });
      expect(move.body.code).toBe('MEETING_LINK_BUSY');
      expect((await rec.agent.put(`/api/appointments/${b.body.id}/schedule`).send({ date: d, time: '10:15', duration: 30, reason: 'earlier', allowSharedLink: true })).status).toBe(200);

      const toOnline = await rec.agent.put(`/api/appointments/${inPerson.body.id}/online`).send({ isOnline: true });
      expect(toOnline.body.code).toBe('MEETING_LINK_BUSY');
      const shared = await rec.agent.put(`/api/appointments/${inPerson.body.id}/online`).send({ isOnline: true, allowSharedLink: true });
      expect(shared.status).toBe(200);
      expect(shared.body.isOnline).toBe(true);
      expect((await rec.agent.put(`/api/appointments/${inPerson.body.id}/online`).send({ isOnline: true })).body.code).toBe('NO_CHANGE');
      expect((await rec.agent.put(`/api/appointments/${a.body.id}/online`).send({ isOnline: false })).status).toBe(200);
    });

    it('switching an emailed appointment to online sends the link', async () => {
      const booked = await bookOnline(rec.agent, { doctorId: vd.id, date: day(17), time: '16:00', email: 'switch@example.com', isOnline: false });
      await drainMailOutbox();
      const res = await rec.agent.put(`/api/appointments/${booked.body.id}/online`).send({ isOnline: true });
      expect(res.status).toBe(200);
      expect(res.body.email.status).toBe('queued');
      await drainMailOutbox();
      expect(mail.sent[1].subject).toMatch(/^Updated: your online consultation/);
      expect(mail.sent[1].html).toContain(LINK);
    });
  });

  describe('resend and history', () => {
    it('resends the current details; explains when it cannot', async () => {
      const booked = await bookOnline(rec.agent, { doctorId: vd.id, date: day(18), time: '10:00', email: 'again@example.com', notifyPatient: false });
      const res = await rec.agent.post(`/api/appointments/${booked.body.id}/emails`).send({});
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ status: 'queued', to: 'again@example.com' });
      await drainMailOutbox();
      expect(mail.sent[0].subject).toMatch(/^Confirmed: /);

      await rec.agent.put(`/api/appointments/${booked.body.id}/status`).send({ status: 'Cancelled' });
      await drainMailOutbox();
      await rec.agent.post(`/api/appointments/${booked.body.id}/emails`).send({});
      await drainMailOutbox();
      expect(mail.sent.map((m) => m.subject.split(':')[0])).toEqual(['Confirmed', 'Cancelled', 'Cancelled']);

      const p = await createPatient(rec.agent);
      const noAddress = await bookOnline(rec.agent, { doctorId: vd.id, date: day(18), time: '11:00', patientId: p.id, notifyPatient: false });
      const refused = await rec.agent.post(`/api/appointments/${noAddress.body.id}/emails`).send({});
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('PATIENT_NO_EMAIL');
    });

    it('another clinic sees none of it', async () => {
      const booked = await bookOnline(rec.agent, { doctorId: vd.id, date: day(18), time: '12:00', email: 'private@example.com' });
      expect((await other.admin.get(`/api/appointments/${booked.body.id}/emails`)).status).toBe(404);
      expect((await other.admin.post(`/api/appointments/${booked.body.id}/emails`).send({})).status).toBe(404);
      const log = await other.admin.get('/api/organization/patient-emails/log');
      expect(log.status).toBe(200);
      expect(log.body).toEqual([]);
      const own = await C.admin.get('/api/organization/patient-emails/log?limit=100');
      expect(own.body.some((e: { toEmail: string }) => e.toEmail === 'private@example.com')).toBe(true);
      expect((await rec.agent.get('/api/organization/patient-emails/log')).status).toBe(403);
    });
  });

  describe('test email', () => {
    it('goes to the admin (or a given address), copied like patient emails, with a sample calendar file', async () => {
      const res = await C.admin.post('/api/organization/patient-emails/test').send({});
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'Sent', to: C.email.toLowerCase(), cc: [CC], error: null });
      expect(mail.sent[0].attachments?.[0].name).toBe('test-invite.ics');
      const to = await C.admin.post('/api/organization/patient-emails/test').send({ to: 'Desk@Example.com' });
      expect(to.body.to).toBe('desk@example.com');
      mail.failures = [new MailError('The mail service refused the email (HTTP 401: SERR_157 · Invalid API Token found).', true), new MailError('The mail service refused the email (HTTP 401: SERR_157 · Invalid API Token found).', true)];
      const failed = await C.admin.post('/api/organization/patient-emails/test').send({});
      expect(failed.body.status).toBe('Failed');
      expect(failed.body.error).toContain('Invalid API Token');
      expect((await rec.agent.post('/api/organization/patient-emails/test').send({})).status).toBe(403);
      expect((await other.admin.post('/api/organization/patient-emails/test').send({})).body.code).toBe('EMAIL_UNAVAILABLE');
    });

    it('is limited to 10 an hour', async () => {
      let last = 200;
      for (let i = 0; i < 10 && last === 200; i += 1) last = (await C.admin.post('/api/organization/patient-emails/test').send({ to: 'flood@example.com' })).status;
      const over = await C.admin.post('/api/organization/patient-emails/test').send({ to: 'flood@example.com' });
      expect(over.status).toBe(400);
      expect(over.body.code).toBe('TOO_MANY_TEST_EMAILS');
    });
  });
});
