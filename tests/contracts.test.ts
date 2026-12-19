import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { addStaff, app, book, createInventory, createPatient, day, PASSWORD, signupClinic, type Clinic, type Staff } from './helpers';

/**
 * Requests shaped exactly like the web app sends them. If the UI and the API
 * drift apart, these fail here instead of in the clinic.
 */
describe('web app request contracts', () => {
  let C: Clinic;
  let doc: Staff;
  let pharm: Staff;
  let patientId: string;
  let visitId: string;

  beforeAll(async () => {
    C = await signupClinic('Contract Clinic');
    doc = await addStaff(C, 'DOCTOR');
    pharm = await addStaff(C, 'PHARMACIST');
    patientId = (await createPatient(C.admin)).id;
    const v = await book(C.admin, { doctorId: doc.id, patientId, date: day(1) });
    expect(v.status).toBe(201);
    visitId = v.body.id;
  });

  it('patient update: "" / null clear an optional field, omitted fields are untouched, unknown fields are refused', async () => {
    const set = await C.admin.put(`/api/patients/${patientId}`).send({ allergies: 'Penicillin', drugHistory: 'Metformin' });
    expect(set.status).toBe(200);

    const cleared = await C.admin.put(`/api/patients/${patientId}`).send({ allergies: '', pastHistory: null });
    expect(cleared.status).toBe(200);
    const after = await C.admin.get(`/api/patients/${patientId}`);
    expect(after.body.allergies).toBeNull();
    expect(after.body.pastHistory).toBeNull();
    expect(after.body.drugHistory).toBe('Metformin');

    const bad = await C.admin.put(`/api/patients/${patientId}`).send({ organizationId: 'someone-else' });
    expect(bad.status).toBe(400);
  });

  it('prescription save accepts the builder payload (client row ids, blank inventory id, YYYY-MM-DD follow-up)', async () => {
    const stock = await createInventory(C.admin, { price: 10, stockCount: 30, facilityId: C.mainFacilityId });
    const res = await doc.agent.post(`/api/prescriptions/visit/${visitId}`).send({
      pathya: 'Warm water',
      followUpDate: day(14),
      items: [
        { id: 'row-1', inventoryId: stock.id, dosage: '1-0-1', duration: '7 days', quantity: 14, kala: 'After food' },
        { id: 'row-2', inventoryId: '', customMedicineName: 'Triphala', dosage: '0-0-1', duration: '15 days', quantity: null },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.followUpDate.slice(0, 10)).toBe(day(14));

    const missingDosage = await doc.agent.post(`/api/prescriptions/visit/${visitId}`).send({
      items: [{ customMedicineName: 'Something', duration: '7 days' }],
    });
    expect(missingDosage.status).toBe(400);
  });

  it('the pharmacy list carries only basic patient details, not medical history', async () => {
    await C.admin.put(`/api/patients/${patientId}`).send({ allergies: 'Sulfa drugs' });
    const res = await pharm.agent.get('/api/prescriptions?status=Pending');
    expect(res.status).toBe(200);
    const row = res.body.data.find((p: { visit: { patient: { id: string } } }) => p.visit.patient.id === patientId);
    expect(row).toBeTruthy();
    expect(Object.keys(row.visit.patient).sort()).toEqual(['age', 'gender', 'id', 'name', 'patientCode', 'phone']);
    expect(JSON.stringify(res.body)).not.toContain('Sulfa drugs');
  });

  it('dispense with per-line quantities and a custom-item price raises one invoice', async () => {
    const rx = await doc.agent.get(`/api/prescriptions/visit/${visitId}`);
    const [stocked, custom] = [rx.body.items.find((i: { inventoryId: string | null }) => i.inventoryId), rx.body.items.find((i: { inventoryId: string | null }) => !i.inventoryId)];
    const res = await pharm.agent
      .post(`/api/prescriptions/${rx.body.id}/dispense`)
      .set('Idempotency-Key', 'contract-dispense-1')
      .send({ items: { [stocked.id]: { quantity: 14, discount: 5 }, [custom.id]: { quantity: 1, unitPrice: 120 } } });
    expect(res.status).toBe(200);
    // 14 × 10 − 5 + 1 × 120
    expect(res.body.invoice.totalAmount).toBe(255);
    expect(res.body.invoice.status).toBe('Unpaid');
  });

  it('consultation fee: create (idempotent), collect, and it counts as today\'s revenue', async () => {
    const body = { items: [{ description: 'Consultation — Dr Test', quantity: 1, unitPrice: 300 }], subTotal: 300, discount: 0, totalAmount: 300 };
    const first = await C.admin.post(`/api/billing/patients/${patientId}/invoice`).set('Idempotency-Key', 'contract-consult-1').send(body);
    const replay = await C.admin.post(`/api/billing/patients/${patientId}/invoice`).set('Idempotency-Key', 'contract-consult-1').send(body);
    expect(first.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);

    const wrongTotal = await C.admin.post(`/api/billing/patients/${patientId}/invoice`).send({ ...body, totalAmount: 250 });
    expect(wrongTotal.status).toBe(409);
    expect(wrongTotal.body.code).toBe('PRICE_MISMATCH');

    const before = (await C.admin.get('/api/dashboard/stats')).body.revenueToday as number;
    const pay = await C.admin.post(`/api/billing/invoice/${first.body.id}/pay`).set('Idempotency-Key', 'contract-pay-1').send({ paymentMethod: 'UPI' });
    expect(pay.status).toBe(200);
    const again = await C.admin.post(`/api/billing/invoice/${first.body.id}/pay`).send({ paymentMethod: 'Cash' });
    expect(again.status).toBe(409);
    const afterStats = (await C.admin.get('/api/dashboard/stats')).body.revenueToday as number;
    expect(afterStats - before).toBe(300);
  });

  it('clinic-wide stock can only be created by someone who sees every branch', async () => {
    const byPharmacist = await pharm.agent.post('/api/inventory').send({ name: 'Shared oil', type: 'Taila', stockCount: 5, unit: 'ml', price: 50, facilityId: null });
    expect(byPharmacist.status).toBe(403);
    expect(byPharmacist.body.code).toBe('FACILITY_REQUIRED');

    const ownBranch = await pharm.agent.post('/api/inventory').send({ name: 'Branch oil', type: 'Taila', stockCount: 5, unit: 'ml', price: 50, facilityId: C.mainFacilityId });
    expect(ownBranch.status).toBe(201);

    const byAdmin = await C.admin.post('/api/inventory').send({ name: 'Shared oil', type: 'Taila', stockCount: 5, unit: 'ml', price: 50, facilityId: null });
    expect(byAdmin.status).toBe(201);
    expect(byAdmin.body.facilityId).toBeNull();
  });

  it('panchakarma from the builder: start date, day plans optional, one row per day', async () => {
    const res = await C.admin.post('/api/panchakarma').send({
      patientId,
      visitId,
      name: 'Basti',
      startDate: day(2),
      totalDays: 3,
      days: [{ dayNumber: 1, plan: 'Anuvasana' }, { dayNumber: 3 }],
    });
    expect(res.status).toBe(201);
    expect(res.body.days).toHaveLength(3);
    expect(res.body.days.map((d: { plan: string | null }) => d.plan)).toEqual(['Anuvasana', null, null]);
    expect(res.body.status).toBe('Planned');
  });

  it('clinic settings reject an unknown time zone', async () => {
    const res = await C.admin.patch('/api/organization').send({ timezone: 'Mars/Olympus_Mons' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('BAD_TIMEZONE');
    const ok = await C.admin.patch('/api/organization').send({ address: '12 MG Road' });
    expect(ok.status).toBe(200);
  });

  it('change password: wrong current password is refused; success signs out other devices only', async () => {
    const other = request.agent(app());
    expect((await other.post('/api/auth/login').send({ email: doc.email, password: PASSWORD })).status).toBe(200);

    const wrong = await doc.agent.post('/api/auth/change-password').send({ currentPassword: 'not-it', newPassword: 'a-new-password-123' });
    expect(wrong.status).toBeGreaterThanOrEqual(400);
    expect(wrong.status).toBeLessThan(500);

    const ok = await doc.agent.post('/api/auth/change-password').send({ currentPassword: PASSWORD, newPassword: 'a-new-password-123' });
    expect(ok.status).toBe(200);
    expect((await doc.agent.get('/api/auth/me')).status).toBe(200);
    expect((await other.get('/api/auth/me')).status).toBe(401);
  });
});
