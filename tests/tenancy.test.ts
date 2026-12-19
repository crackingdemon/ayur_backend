import { beforeAll, describe, expect, it } from 'vitest';
import { addStaff, book, createInventory, createPatient, day, signupClinic, type Clinic, type Staff } from './helpers';
import { tenantDb } from '../src/lib/tenantDb';
import { TenantViolationError } from '../src/lib/errors';

/**
 * Clinic B (fully logged in, every permission) tries to read or touch every
 * kind of Clinic A record by id. Every attempt must fail without revealing
 * that the record exists (404 / 400), and nothing in A may change.
 */
describe('cross-clinic isolation', () => {
  let A: Clinic;
  let B: Clinic;
  let aDoctor: Staff;
  const a: Record<string, string> = {};

  beforeAll(async () => {
    A = await signupClinic('Clinic A');
    B = await signupClinic('Clinic B');
    aDoctor = await addStaff(A, 'DOCTOR');

    const patient = await createPatient(A.admin, 'A Patient');
    a.patient = patient.id;
    const visit = await book(A.admin, { doctorId: A.adminId, patientId: patient.id, date: day(1), time: '09:00' });
    expect(visit.status).toBe(201);
    a.visit = visit.body.id;
    const inv = await createInventory(A.admin, { name: 'A Triphala', stockCount: 100 });
    a.inventory = inv.id;
    const rx = await A.admin.post(`/api/prescriptions/visit/${a.visit}`).send({
      items: [{ inventoryId: a.inventory, dosage: '1-0-1', duration: '7 days', quantity: 2 }],
    });
    expect(rx.status).toBe(200);
    a.prescription = rx.body.id;
    const inv2 = await A.admin.post(`/api/billing/patients/${a.patient}/invoice`).send({ items: [{ description: 'Consult', quantity: 1, unitPrice: 300 }] });
    expect(inv2.status).toBe(201);
    a.invoice = inv2.body.id;
    const pk = await A.admin.post('/api/panchakarma').send({ patientId: a.patient, name: 'Virechana', totalDays: 3 });
    expect(pk.status).toBe(201);
    a.treatment = pk.body.id;
    a.treatmentDay = pk.body.days[0].id;
  });

  it('patients: not readable, not listed, not editable', async () => {
    expect((await B.admin.get(`/api/patients/${a.patient}`)).status).toBe(404);
    expect((await B.admin.get(`/api/patients/${a.patient}/history`)).status).toBe(404);
    expect((await B.admin.put(`/api/patients/${a.patient}`).send({ name: 'pwned' })).status).toBe(404);
    const list = await B.admin.get('/api/patients?search=A%20Patient');
    expect(list.body.data).toHaveLength(0);
  });

  it('appointments: cannot book A patient, A doctor or A branch; cannot touch A visits', async () => {
    expect((await book(B.admin, { doctorId: B.adminId, patientId: a.patient })).status).toBe(404);
    const withADoctor = await book(B.admin, { doctorId: A.adminId });
    expect(withADoctor.status).toBe(400);
    expect(withADoctor.body.code).toBe('DOCTOR_NOT_IN_CLINIC');
    const withADoctorStaff = await book(B.admin, { doctorId: aDoctor.id });
    expect(withADoctorStaff.body.code).toBe('DOCTOR_NOT_IN_CLINIC');
    const withABranch = await book(B.admin, { doctorId: B.adminId, facilityId: A.mainFacilityId });
    expect([400, 403, 404]).toContain(withABranch.status);

    expect((await B.admin.put(`/api/appointments/${a.visit}/status`).send({ status: 'Cancelled' })).status).toBe(404);
    expect((await B.admin.put(`/api/appointments/${a.visit}/doctor`).send({ doctorId: B.adminId, reason: 'steal' })).status).toBe(404);
    const today = await B.admin.get(`/api/appointments/today?date=${day(1)}`);
    expect(today.body.map?.((v: { id: string }) => v.id) ?? today.body.data?.map((v: { id: string }) => v.id)).not.toContain(a.visit);
  });

  it('EMR: cannot write clinical notes into an A visit', async () => {
    for (const kind of ['modern-emr', 'ayurvedic-emr', 'diagnosis']) {
      const res = await B.admin.put(`/api/patients/${a.patient}/visits/${a.visit}/${kind}`).send({});
      expect(res.status, kind).toBe(404);
    }
  });

  it('prescriptions: cannot read, write or dispense A prescriptions; cannot use A inventory', async () => {
    expect((await B.admin.get(`/api/prescriptions/visit/${a.visit}`)).status).toBe(404);
    expect((await B.admin.post(`/api/prescriptions/visit/${a.visit}`).send({ items: [] })).status).toBe(404);
    expect((await B.admin.post(`/api/prescriptions/${a.prescription}/dispense`).send({})).status).toBe(404);

    const bPatient = await createPatient(B.admin);
    const bVisit = await book(B.admin, { doctorId: B.adminId, patientId: bPatient.id });
    const useAInventory = await B.admin.post(`/api/prescriptions/visit/${bVisit.body.id}`).send({
      items: [{ inventoryId: a.inventory, dosage: '1-0-1', duration: '7 days', quantity: 1 }],
    });
    expect(useAInventory.status).toBe(400);
    expect(useAInventory.body.code).toBe('INVALID_INVENTORY');
    const list = await B.admin.get('/api/prescriptions');
    expect(list.body.data.map((p: { id: string }) => p.id)).not.toContain(a.prescription);
  });

  it('billing: cannot bill A patients, use A inventory prices, pay or cancel A invoices', async () => {
    expect((await B.admin.get(`/api/billing/patients/${a.patient}/pending`)).status).toBe(404);
    expect((await B.admin.post(`/api/billing/patients/${a.patient}/invoice`).send({ items: [{ description: 'x', quantity: 1, unitPrice: 1 }] })).status).toBe(404);
    const bPatient = await createPatient(B.admin);
    const viaAInventory = await B.admin
      .post(`/api/billing/patients/${bPatient.id}/invoice`)
      .send({ items: [{ description: 'x', quantity: 1, inventoryId: a.inventory }] });
    expect(viaAInventory.status).toBe(400);
    expect((await B.admin.post(`/api/billing/invoice/${a.invoice}/pay`).send({ paymentMethod: 'Cash' })).status).toBe(404);
    expect((await B.admin.post(`/api/billing/invoice/${a.invoice}/cancel`).send({ reason: 'nope nope' })).status).toBe(404);
  });

  it('inventory: cannot see, edit or adjust A stock', async () => {
    const search = await B.admin.get('/api/inventory/search?q=Triphala');
    expect(search.body).toHaveLength(0);
    expect((await B.admin.patch(`/api/inventory/${a.inventory}`).send({ price: 0 })).status).toBe(404);
    expect((await B.admin.post(`/api/inventory/${a.inventory}/adjust`).send({ change: -100, type: 'ADJUSTMENT', reason: 'steal' })).status).toBe(404);
    expect((await B.admin.get(`/api/inventory/${a.inventory}/ledger`)).status).toBe(404);
  });

  it('panchakarma: cannot read or edit A treatments/days, cannot create one for an A patient', async () => {
    expect((await B.admin.get(`/api/panchakarma/${a.treatment}`)).status).toBe(404);
    expect((await B.admin.put(`/api/panchakarma/${a.treatment}/day/${a.treatmentDay}`).send({ status: 'Completed' })).status).toBe(404);
    expect((await B.admin.post(`/api/panchakarma/${a.treatment}/complete`)).status).toBe(404);
    expect((await B.admin.post('/api/panchakarma').send({ patientId: a.patient, name: 'x', totalDays: 1 })).status).toBe(404);

    // A day id of treatment X cannot be edited through treatment Y's URL, even inside one clinic.
    const p = await createPatient(A.admin);
    const other = await A.admin.post('/api/panchakarma').send({ patientId: p.id, name: 'Basti', totalDays: 2 });
    const cross = await A.admin.put(`/api/panchakarma/${other.body.id}/day/${a.treatmentDay}`).send({ status: 'Completed' });
    expect(cross.status).toBe(404);
  });

  it('staff & branches: cannot manage A staff or switch into A branches', async () => {
    expect((await B.admin.patch(`/api/users/${aDoctor.id}`).send({ status: 'SUSPENDED' })).status).toBe(404);
    expect((await B.admin.post(`/api/users/${aDoctor.id}/facilities/${B.mainFacilityId}`)).status).toBe(404);
    expect((await B.admin.post(`/api/users/${B.adminId}/facilities/${A.mainFacilityId}`)).status).toBe(404);
    expect((await B.admin.get(`/api/users/${aDoctor.id}/schedule`)).status).toBe(404);
    expect((await B.admin.post('/api/facilities/switch').send({ facilityId: A.mainFacilityId })).status).toBeGreaterThanOrEqual(400);
    expect((await B.admin.patch(`/api/facilities/${A.mainFacilityId}`).send({ name: 'pwned' })).status).toBe(404);
    const staff = await B.admin.get('/api/users');
    expect(staff.body.map((s: { id: string }) => s.id)).not.toContain(aDoctor.id);
  });

  it('a branch header for another clinic\'s branch is refused, not ignored', async () => {
    const res = await B.admin.get('/api/patients').set('x-facility-id', A.mainFacilityId);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FACILITY_FORBIDDEN');
  });

  it('audit log: B sees only its own entries', async () => {
    const res = await B.admin.get('/api/audit?limit=100');
    expect(res.status).toBe(200);
    for (const row of res.body.data) expect(row.organizationId).toBe(B.orgId);
  });

  it('nothing in A was changed by any of the above', async () => {
    const p = await A.admin.get(`/api/patients/${a.patient}`);
    expect(p.body.name).toBe('A Patient');
    const inv = await A.admin.get('/api/inventory?search=A%20Triphala');
    expect(inv.body.data[0].stockCount).toBe(100);
    const doc = (await A.admin.get('/api/users')).body.find((s: { id: string }) => s.id === aDoctor.id);
    expect(doc.status).toBe('ACTIVE');
  });

  it('tenant-scoped client: blocks other-org ids, other-org writes and global models', async () => {
    const dbB = tenantDb(B.orgId);
    expect(await dbB.patient.findUnique({ where: { id: a.patient } })).toBeNull();
    expect(await dbB.patient.findFirst({ where: { id: a.patient } })).toBeNull();
    expect((await dbB.patient.updateMany({ where: { id: a.patient }, data: { name: 'x' } })).count).toBe(0);
    await expect(dbB.patient.findMany({ where: { organizationId: A.orgId } })).rejects.toBeInstanceOf(TenantViolationError);
    await expect(
      dbB.patient.create({ data: { organizationId: A.orgId, patientCode: 'X-2026-0001', name: 'x', age: 1, gender: 'M', phone: '1' } }),
    ).rejects.toBeInstanceOf(TenantViolationError);
    await expect(dbB.patient.update({ where: { id: a.patient }, data: { organizationId: A.orgId } })).rejects.toBeInstanceOf(TenantViolationError);
    await expect((dbB as unknown as { user: { findMany: () => Promise<unknown> } }).user.findMany()).rejects.toBeInstanceOf(TenantViolationError);
  });
});
