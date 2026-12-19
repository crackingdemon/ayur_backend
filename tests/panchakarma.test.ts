import { beforeAll, describe, expect, it } from 'vitest';
import { addStaff, book, createPatient, day, signupClinic, type Clinic, type Staff } from './helpers';
import { prisma } from '../src/lib/prisma';

const DETOX_PLAN = [
  { dayNumber: 1, plan: 'Snehapana 30 ml' },
  { dayNumber: 2, plan: 'Snehapana 60 ml' },
  { dayNumber: 3, plan: 'Snehapana 90 ml' },
  { dayNumber: 4, plan: 'Abhyanga + Swedana' },
  { dayNumber: 5, plan: 'Abhyanga + Swedana' },
  { dayNumber: 6, plan: 'Virechana' },
  { dayNumber: 7, plan: 'Rest, light diet' },
];

describe('panchakarma packages and treatments', () => {
  let C: Clinic;
  let doc: Staff;
  let rec: Staff;
  let pharm: Staff;
  let patientId: string;

  beforeAll(async () => {
    C = await signupClinic('Panchakarma Clinic');
    doc = await addStaff(C, 'DOCTOR', { name: 'Dr Vaidya' });
    rec = await addStaff(C, 'RECEPTIONIST', { name: 'Front Desk' });
    pharm = await addStaff(C, 'PHARMACIST');
    patientId = (await createPatient(C.admin, 'Kamala Devi')).id;
  });

  const newPackage = (name: string, extra: Record<string, unknown> = {}) =>
    C.admin.post('/api/panchakarma/packages').send({ name, price: 14000, totalDays: 7, days: DETOX_PLAN, ...extra });

  describe('packages (the clinic price list)', () => {
    it('admin creates a package with a price and a plan per day; others can read but not manage', async () => {
      const res = await newPackage('7-day Detox', { description: 'Classic Virechana course' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ name: '7-day Detox', price: 14000, totalDays: 7, active: true });
      expect(res.body.days).toHaveLength(7);
      expect(res.body.days[5]).toEqual({ dayNumber: 6, plan: 'Virechana' });

      expect((await doc.agent.get('/api/panchakarma/packages')).body.map((p: { name: string }) => p.name)).toContain('7-day Detox');
      expect((await rec.agent.get('/api/panchakarma/packages')).status).toBe(200);
      for (const who of [doc, rec, pharm]) {
        expect((await who.agent.post('/api/panchakarma/packages').send({ name: 'Nope', price: 1, totalDays: 1 })).status).toBe(403);
      }
      expect((await pharm.agent.get('/api/panchakarma/packages')).status).toBe(403);
      const log = await prisma.auditLog.findFirst({ where: { action: 'treatment-package.create', entityId: res.body.id } });
      expect(log).not.toBeNull();
    });

    it('validates: unique name (any case), day numbers inside the course, sane price and length', async () => {
      expect((await newPackage('7-DAY detox')).body.code).toBe('PACKAGE_NAME_TAKEN');
      expect((await newPackage('Bad days', { totalDays: 3, days: [{ dayNumber: 4, plan: 'x' }] })).body.code).toBe('BAD_DAYS');
      expect((await newPackage('Twice', { totalDays: 3, days: [{ dayNumber: 1, plan: 'a' }, { dayNumber: 1, plan: 'b' }] })).body.code).toBe('BAD_DAYS');
      expect((await newPackage('Negative', { price: -5 })).status).toBe(400);
      expect((await newPackage('Too long', { totalDays: 91, days: [] })).status).toBe(400);
      expect((await newPackage('Paise', { price: 10.555 })).status).toBe(400);
    });

    it('edit changes the package for future treatments only; archive hides it and blocks prescribing; restore brings it back', async () => {
      const pkg = await newPackage('Basti 8 days', { price: 9000, totalDays: 8, days: [{ dayNumber: 1, plan: 'Anuvasana' }] });
      const given = await doc.agent.post('/api/panchakarma').send({ patientId, packageId: pkg.body.id });
      expect(given.status).toBe(201);
      expect(given.body).toMatchObject({ name: 'Basti 8 days', price: 9000, totalDays: 8, status: 'Planned' });

      const edited = await C.admin.put(`/api/panchakarma/packages/${pkg.body.id}`).send({ name: 'Basti 8 days', price: 9500, totalDays: 8, days: [] });
      expect(edited.status).toBe(200);
      expect(edited.body.price).toBe(9500);
      expect(edited.body.days).toEqual([]);
      const still = await doc.agent.get(`/api/panchakarma/${given.body.id}`);
      expect(still.body.price).toBe(9000);
      expect(still.body.days[0].plan).toBe('Anuvasana');

      expect((await C.admin.post(`/api/panchakarma/packages/${pkg.body.id}/archive`)).body.active).toBe(false);
      expect((await doc.agent.get('/api/panchakarma/packages')).body.some((p: { id: string }) => p.id === pkg.body.id)).toBe(false);
      expect((await C.admin.get('/api/panchakarma/packages?includeArchived=true')).body.some((p: { id: string }) => p.id === pkg.body.id)).toBe(true);
      expect((await doc.agent.post('/api/panchakarma').send({ patientId, packageId: pkg.body.id })).body.code).toBe('PACKAGE_ARCHIVED');
      // While archived, its name is free; restoring a clashing name is refused.
      const clash = await newPackage('basti 8 DAYS', { totalDays: 1, days: [] });
      expect(clash.status).toBe(201);
      expect((await C.admin.post(`/api/panchakarma/packages/${pkg.body.id}/restore`)).body.code).toBe('PACKAGE_NAME_TAKEN');
      await C.admin.post(`/api/panchakarma/packages/${clash.body.id}/archive`);
      expect((await C.admin.post(`/api/panchakarma/packages/${pkg.body.id}/restore`)).body.active).toBe(true);
    });

    it('another clinic cannot see or use the package', async () => {
      const other = await signupClinic();
      const pkg = await newPackage('Private package', { totalDays: 2, days: [] });
      expect((await other.admin.get(`/api/panchakarma/packages/${pkg.body.id}`)).status).toBe(404);
      expect((await other.admin.put(`/api/panchakarma/packages/${pkg.body.id}`).send({ name: 'x', price: 1, totalDays: 1 })).status).toBe(404);
      const theirPatient = await createPatient(other.admin);
      expect((await other.admin.post('/api/panchakarma').send({ patientId: theirPatient.id, packageId: pkg.body.id })).status).toBe(404);
    });
  });

  describe('a treatment from prescription to completion', () => {
    let pkgId: string;
    let visitId: string;
    let tId: string;

    beforeAll(async () => {
      pkgId = (await C.admin.get('/api/panchakarma/packages')).body.find((p: { name: string }) => p.name === '7-day Detox').id;
      const v = await book(C.admin, { doctorId: doc.id, patientId, date: day(0), time: '09:00', force: true, allowPast: true });
      expect(v.status).toBe(201);
      visitId = v.body.id;
    });

    it('the visit doctor prescribes it from the package: name, days, plan and price are copied; own plans win', async () => {
      const res = await doc.agent.post('/api/panchakarma').send({
        patientId,
        visitId,
        packageId: pkgId,
        startDate: day(1),
        days: [{ dayNumber: 7, plan: 'Rest; khichdi only' }],
      });
      expect(res.status).toBe(201);
      tId = res.body.id;
      expect(res.body).toMatchObject({ name: '7-day Detox', price: 14000, totalDays: 7, status: 'Planned', package: { id: pkgId, name: '7-day Detox' } });
      expect(res.body.days.map((d: { plan: string }) => d.plan)).toEqual([...DETOX_PLAN.slice(0, 6).map((d) => d.plan), 'Rest; khichdi only']);
      expect(res.body.days[0].date.slice(0, 10)).toBe(day(1));
      // Reception cannot prescribe; another doctor cannot prescribe on this visit.
      expect((await rec.agent.post('/api/panchakarma').send({ patientId, packageId: pkgId })).status).toBe(403);
      const doc2 = await addStaff(C, 'DOCTOR');
      expect((await doc2.agent.post('/api/panchakarma').send({ patientId, visitId, packageId: pkgId })).body.code).toBe('NOT_ASSIGNED_DOCTOR');
    });

    it('a custom course needs a name and length; price is optional', async () => {
      expect((await doc.agent.post('/api/panchakarma').send({ patientId })).body.code).toBe('NAME_REQUIRED');
      expect((await doc.agent.post('/api/panchakarma').send({ patientId, name: 'Nasya' })).body.code).toBe('BAD_DAYS');
      const ok = await doc.agent.post('/api/panchakarma').send({ patientId, name: 'Nasya', totalDays: 5 });
      expect(ok.status).toBe(201);
      expect(ok.body.price).toBeNull();
      expect(ok.body.days).toHaveLength(5);
    });

    it('days cannot be ticked before the treatment starts; it cannot start in the future', async () => {
      const t = (await doc.agent.get(`/api/panchakarma/${tId}`)).body;
      expect((await rec.agent.put(`/api/panchakarma/${tId}/day/${t.days[0].id}`).send({ status: 'Completed' })).body.code).toBe('NOT_STARTED');
      expect((await rec.agent.post(`/api/panchakarma/${tId}/complete`)).status).toBe(403);
      expect((await doc.agent.post(`/api/panchakarma/${tId}/complete`)).body.code).toBe('NOT_STARTED');
      expect((await rec.agent.post(`/api/panchakarma/${tId}/start`).send({ startDate: day(2) })).body.code).toBe('START_IN_FUTURE');
      expect((await pharm.agent.post(`/api/panchakarma/${tId}/start`).send({})).status).toBe(403);
    });

    it('the front desk starts it today: status Active, day dates follow the real start', async () => {
      const res = await rec.agent.post(`/api/panchakarma/${tId}/start`).send({});
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('Active');
      expect(res.body.startDate.slice(0, 10)).toBe(day(0));
      expect(res.body.days.map((d: { date: string }) => d.date.slice(0, 10))).toEqual([0, 1, 2, 3, 4, 5, 6].map((n) => day(n)));
      expect((await rec.agent.post(`/api/panchakarma/${tId}/start`).send({})).body.code).toBe('ALREADY_STARTED');
    });

    it('ticking a day records who and when; notes are kept; untick clears who/when', async () => {
      const t = (await doc.agent.get(`/api/panchakarma/${tId}`)).body;
      const d1 = t.days[0].id;
      const done = await rec.agent.put(`/api/panchakarma/${tId}/day/${d1}`).send({ status: 'Completed', notes: 'Took 30 ml well' });
      expect(done.status).toBe(200);
      const day1 = done.body.days[0];
      expect(day1).toMatchObject({ status: 'Completed', notes: 'Took 30 ml well', completedBy: 'Front Desk', completedById: rec.id });
      expect(day1.completedAt).toBeTruthy();
      expect(day1.plan).toBe('Snehapana 30 ml');

      const undo = await doc.agent.put(`/api/panchakarma/${tId}/day/${d1}`).send({ status: 'Pending' });
      expect(undo.body.days[0]).toMatchObject({ status: 'Pending', completedAt: null, completedBy: null, notes: 'Took 30 ml well' });
      const again = await doc.agent.put(`/api/panchakarma/${tId}/day/${d1}`).send({ status: 'Completed' });
      expect(again.body.days[0].completedBy).toBe('Dr Vaidya');
      const notesOnly = await rec.agent.put(`/api/panchakarma/${tId}/day/${d1}`).send({ notes: '' });
      expect(notesOnly.body.days[0]).toMatchObject({ status: 'Completed', notes: null, completedBy: 'Dr Vaidya' });
      expect((await rec.agent.put(`/api/panchakarma/${tId}/day/${d1}`).send({ status: 'Done' })).status).toBe(400);

      const audits = await prisma.auditLog.count({ where: { entityId: tId, action: 'panchakarma.day.update' } });
      expect(audits).toBe(4);
    });

    it('a missed day can be made up with an extra day at the end', async () => {
      const t = (await doc.agent.get(`/api/panchakarma/${tId}`)).body;
      await rec.agent.put(`/api/panchakarma/${tId}/day/${t.days[1].id}`).send({ status: 'Missed' });
      const added = await rec.agent.post(`/api/panchakarma/${tId}/days`).send({ plan: 'Snehapana 60 ml (make-up)' });
      expect(added.status).toBe(201);
      expect(added.body.totalDays).toBe(8);
      expect(added.body.days[7]).toMatchObject({ dayNumber: 8, plan: 'Snehapana 60 ml (make-up)', status: 'Pending' });
      expect(added.body.days[7].date.slice(0, 10)).toBe(day(7));
    });

    it('simultaneous ticks and extra days never lose an update', async () => {
      const t = (await doc.agent.get(`/api/panchakarma/${tId}`)).body;
      const results = await Promise.all([
        rec.agent.put(`/api/panchakarma/${tId}/day/${t.days[2].id}`).send({ status: 'Completed' }),
        doc.agent.put(`/api/panchakarma/${tId}/day/${t.days[3].id}`).send({ status: 'Completed' }),
        rec.agent.post(`/api/panchakarma/${tId}/days`).send({}),
        doc.agent.post(`/api/panchakarma/${tId}/days`).send({}),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 200, 201, 201]);
      const after = (await doc.agent.get(`/api/panchakarma/${tId}`)).body;
      expect(after.totalDays).toBe(10);
      expect(after.days.map((d: { dayNumber: number }) => d.dayNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(after.days.filter((d: { status: string }) => d.status === 'Completed')).toHaveLength(3);
    });

    it('billing: one invoice at the agreed price; twice is refused; price locked while billed; re-bill after cancelling', async () => {
      expect((await doc.agent.post(`/api/panchakarma/${tId}/invoice`).send({})).status).toBe(403);
      const priced = await rec.agent.put(`/api/panchakarma/${tId}/price`).send({ price: 13500 });
      expect(priced.body.price).toBe(13500);

      const [a, b] = await Promise.all([
        rec.agent.post(`/api/panchakarma/${tId}/invoice`).send({ discount: 500 }),
        C.admin.post(`/api/panchakarma/${tId}/invoice`).send({ discount: 500 }),
      ]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      const won = a.status === 201 ? a : b;
      expect(won.body.invoice).toMatchObject({ totalAmount: 13000, discount: 500, status: 'Unpaid', panchakarmaId: tId });
      expect(won.body.invoice.items[0].description).toBe('7-day Detox (10-day treatment)');
      expect(won.body.treatment.invoices).toHaveLength(1);
      expect((await rec.agent.put(`/api/panchakarma/${tId}/price`).send({ price: 1 })).body.code).toBe('ALREADY_BILLED');
      // The unpaid bill shows up in Billing like any other.
      const pending = await rec.agent.get(`/api/billing/patients/${patientId}/pending`);
      expect(pending.body.unpaidInvoices.some((i: { id: string }) => i.id === won.body.invoice.id)).toBe(true);
      // A treatment with an unpaid bill cannot be cancelled until the bill is.
      expect((await doc.agent.post(`/api/panchakarma/${tId}/cancel`).send({})).body.code).toBe('OPEN_INVOICE');

      expect((await rec.agent.post(`/api/billing/invoice/${won.body.invoice.id}/cancel`).send({ reason: 'wrong discount' })).status).toBe(200);
      const rebill = await rec.agent.post(`/api/panchakarma/${tId}/invoice`).send({});
      expect(rebill.status).toBe(201);
      expect(rebill.body.invoice.totalAmount).toBe(13500);
      expect(rebill.body.treatment.invoices.map((i: { status: string }) => i.status).sort()).toEqual(['Cancelled', 'Unpaid']);
    });

    it('cannot bill without a price', async () => {
      const t = await doc.agent.post('/api/panchakarma').send({ patientId, name: 'Shirodhara', totalDays: 3 });
      expect((await rec.agent.post(`/api/panchakarma/${t.body.id}/invoice`).send({})).body.code).toBe('NO_PRICE');
    });

    it('complete closes the course; closed courses cannot be ticked, extended or restarted', async () => {
      const done = await doc.agent.post(`/api/panchakarma/${tId}/complete`).send({ reason: 'All sessions given' });
      expect(done.status).toBe(200);
      expect(done.body.treatment.status).toBe('Completed');
      const t = done.body.treatment;
      expect((await rec.agent.put(`/api/panchakarma/${tId}/day/${t.days[4].id}`).send({ status: 'Completed' })).body.code).toBe('TREATMENT_CLOSED');
      expect((await rec.agent.post(`/api/panchakarma/${tId}/days`).send({})).body.code).toBe('TREATMENT_CLOSED');
      expect((await doc.agent.post(`/api/panchakarma/${tId}/cancel`).send({})).body.code).toBe('TREATMENT_CLOSED');
      const audit = await prisma.auditLog.findFirst({ where: { entityId: tId, action: 'panchakarma.complete' } });
      expect((audit?.metadata as { reason: string }).reason).toBe('All sessions given');
    });

    it('a planned course can be cancelled before it starts; list filters by status', async () => {
      const t = await doc.agent.post('/api/panchakarma').send({ patientId, packageId: pkgId });
      expect((await doc.agent.post(`/api/panchakarma/${t.body.id}/cancel`).send({})).body.treatment.status).toBe('Cancelled');
      expect((await rec.agent.post(`/api/panchakarma/${t.body.id}/start`).send({})).body.code).toBe('TREATMENT_CLOSED');
      const planned = await rec.agent.get('/api/panchakarma?status=Planned');
      expect(planned.status).toBe(200);
      expect(planned.body.every((x: { status: string }) => x.status === 'Planned')).toBe(true);
      expect((await rec.agent.get('/api/panchakarma?status=Started')).status).toBe(400);
    });
  });
});
