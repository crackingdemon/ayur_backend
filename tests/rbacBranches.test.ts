import { beforeAll, describe, expect, it } from 'vitest';
import { addStaff, book, createInventory, createPatient, day, signupClinic, type Clinic, type Staff } from './helpers';
import { prisma } from '../src/lib/prisma';

describe('role permissions (default deny)', () => {
  let C: Clinic;
  let doc: Staff;
  let rec: Staff;
  let pharm: Staff;
  let patientId: string;
  let visitId: string;

  beforeAll(async () => {
    C = await signupClinic('RBAC Clinic');
    doc = await addStaff(C, 'DOCTOR');
    rec = await addStaff(C, 'RECEPTIONIST');
    pharm = await addStaff(C, 'PHARMACIST');
    patientId = (await createPatient(C.admin)).id;
    const v = await book(C.admin, { doctorId: doc.id, patientId, date: day(1) });
    visitId = v.body.id;
    await doc.agent.put(`/api/patients/${patientId}/visits/${visitId}/diagnosis`).send({ provisional: 'Secret clinical note' });
  });

  const cases: [string, 'get' | 'post' | 'put' | 'patch', string, Record<string, unknown> | undefined, Record<string, boolean>][] = [];
  // [label, method, path, body, { ROLE: allowed }]
  const add = (label: string, method: 'get' | 'post' | 'put' | 'patch', path: string, body: Record<string, unknown> | undefined, allowed: Record<string, boolean>) =>
    cases.push([label, method, path, body, allowed]);

  add('finance read', 'get', '/api/finance/transactions', undefined, { ADMIN: true, DOCTOR: false, RECEPTIONIST: false, PHARMACIST: false });
  add('audit read', 'get', '/api/audit', undefined, { ADMIN: true, DOCTOR: false, RECEPTIONIST: false, PHARMACIST: false });
  add('staff create', 'post', '/api/users', {}, { ADMIN: true, DOCTOR: false, RECEPTIONIST: false, PHARMACIST: false });
  add('clinic settings', 'patch', '/api/organization', {}, { ADMIN: true, DOCTOR: false, RECEPTIONIST: false, PHARMACIST: false });
  add('branch create', 'post', '/api/facilities', {}, { ADMIN: true, DOCTOR: false, RECEPTIONIST: false, PHARMACIST: false });
  add('appointments read', 'get', '/api/appointments', undefined, { ADMIN: true, DOCTOR: true, RECEPTIONIST: true, PHARMACIST: false });
  add('book appointment', 'post', '/api/appointments', {}, { ADMIN: true, DOCTOR: true, RECEPTIONIST: true, PHARMACIST: false });
  add('create patient', 'post', '/api/patients', {}, { ADMIN: true, DOCTOR: true, RECEPTIONIST: true, PHARMACIST: false });
  add('inventory write', 'post', '/api/inventory', {}, { ADMIN: true, DOCTOR: false, RECEPTIONIST: false, PHARMACIST: true });
  add('create invoice', 'post', '/api/billing/patients/x/invoice', {}, { ADMIN: true, DOCTOR: false, RECEPTIONIST: true, PHARMACIST: true });
  add('booking inbox', 'get', '/api/booking-requests', undefined, { ADMIN: true, DOCTOR: true, RECEPTIONIST: true, PHARMACIST: false });
  add('panchakarma write', 'post', '/api/panchakarma', {}, { ADMIN: true, DOCTOR: true, RECEPTIONIST: false, PHARMACIST: false });
  add('panchakarma packages', 'post', '/api/panchakarma/packages', {}, { ADMIN: true, DOCTOR: false, RECEPTIONIST: false, PHARMACIST: false });
  add('panchakarma track', 'post', '/api/panchakarma/x/start', {}, { ADMIN: true, DOCTOR: true, RECEPTIONIST: true, PHARMACIST: false });
  add('panchakarma bill', 'post', '/api/panchakarma/x/invoice', {}, { ADMIN: true, DOCTOR: false, RECEPTIONIST: true, PHARMACIST: true });
  add('reschedule', 'put', '/api/appointments/x/schedule', {}, { ADMIN: true, DOCTOR: true, RECEPTIONIST: true, PHARMACIST: false });

  it('permission matrix', async () => {
    const agents: Record<string, Staff['agent']> = { ADMIN: C.admin, DOCTOR: doc.agent, RECEPTIONIST: rec.agent, PHARMACIST: pharm.agent };
    for (const [label, method, path, body, allowed] of cases) {
      for (const [role, agent] of Object.entries(agents)) {
        const req = agent[method](path);
        const res = body ? await req.send(body) : await req;
        if (allowed[role]) expect(res.status, `${role} ${label}`).not.toBe(403);
        else expect(res.status, `${role} ${label}`).toBe(403);
      }
    }
  });

  it('EMR: receptionist and pharmacist cannot write it, and do not receive it', async () => {
    expect((await rec.agent.put(`/api/patients/${patientId}/visits/${visitId}/diagnosis`).send({ provisional: 'x' })).status).toBe(403);
    for (const agent of [rec.agent, pharm.agent]) {
      const res = await agent.get(`/api/patients/${patientId}`);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain('Secret clinical note');
      const hist = await agent.get(`/api/patients/${patientId}/history`);
      expect(JSON.stringify(hist.body)).not.toContain('Secret clinical note');
    }
    const asDoctor = await doc.agent.get(`/api/patients/${patientId}`);
    expect(JSON.stringify(asDoctor.body)).toContain('Secret clinical note');
  });

  it('dashboard figures a role may not see are null, not zero', async () => {
    const asAdmin = await C.admin.get('/api/dashboard/stats');
    expect(typeof asAdmin.body.revenueToday).toBe('number');
    expect(typeof asAdmin.body.newBookingRequests).toBe('number');
    const asPharm = await pharm.agent.get('/api/dashboard/stats');
    expect(asPharm.body.newBookingRequests).toBeNull(); // no booking-request:read
    expect(asPharm.body.myAppointmentsToday).toBeNull(); // not a clinician
    const asDoc = await doc.agent.get('/api/dashboard/stats');
    expect(typeof asDoc.body.myAppointmentsToday).toBe('number');
    expect(asDoc.body.revenueToday).toBeNull(); // doctors see a patient's bills, not clinic takings
    const asRec = await rec.agent.get('/api/dashboard/stats');
    expect(typeof asRec.body.revenueToday).toBe('number'); // front desk collects payments
  });
});

describe('branch scoping', () => {
  let C: Clinic;
  let b2: string;
  let docB1: Staff; // only main branch
  let docB2: Staff; // only branch 2
  let recB1: Staff;
  let visitB2: string;
  let patientB2: string;

  beforeAll(async () => {
    C = await signupClinic('Branch Clinic');
    b2 = (await C.admin.post('/api/facilities').send({ name: 'North', type: 'CLINIC' })).body.id;
    docB1 = await addStaff(C, 'DOCTOR', { facilityIds: [C.mainFacilityId] });
    docB2 = await addStaff(C, 'DOCTOR', { facilityIds: [b2] });
    recB1 = await addStaff(C, 'RECEPTIONIST', { facilityIds: [C.mainFacilityId] });
    patientB2 = (await createPatient(C.admin)).id;
    const v = await book(C.admin, { doctorId: docB2.id, patientId: patientB2, facilityId: b2, date: day(1), time: '09:00' });
    expect(v.status).toBe(201);
    visitB2 = v.body.id;
  });

  it('staff do not see visits of branches they have no access to', async () => {
    const list = await recB1.agent.get('/api/appointments?limit=100');
    expect(list.body.data.map((v: { id: string }) => v.id)).not.toContain(visitB2);
    const today = await recB1.agent.get(`/api/appointments/today?date=${day(1)}`);
    const rows = Array.isArray(today.body) ? today.body : today.body.data;
    expect(rows.map((v: { id: string }) => v.id)).not.toContain(visitB2);
    expect((await recB1.agent.put(`/api/appointments/${visitB2}/status`).send({ status: 'Cancelled' })).status).toBe(404);
  });

  it('selecting a branch you cannot access is refused', async () => {
    const res = await recB1.agent.get('/api/appointments').set('x-facility-id', b2);
    expect(res.status).toBe(403);
    expect((await recB1.agent.post('/api/facilities/switch').send({ facilityId: b2 })).status).toBe(403);
  });

  it('the branch header actually narrows results for multi-branch users', async () => {
    const main = await book(C.admin, { doctorId: C.adminId, facilityId: C.mainFacilityId, date: day(1), time: '13:00' });
    const onlyMain = await C.admin.get('/api/appointments?limit=100').set('x-facility-id', C.mainFacilityId);
    const ids = onlyMain.body.data.map((v: { id: string }) => v.id);
    expect(ids).toContain(main.body.id);
    expect(ids).not.toContain(visitB2);
  });

  it('branch stock: other-branch items are hidden and cannot be prescribed; shared stock works everywhere', async () => {
    const northOnly = await createInventory(C.admin, { name: 'North Oil', facilityId: b2 });
    const shared = await createInventory(C.admin, { name: 'Shared Ghee', facilityId: null });
    const search = await recB1.agent.get('/api/inventory/search?q=Oil');
    expect(search.body.map((i: { id: string }) => i.id)).not.toContain(northOnly.id);

    const p = await createPatient(C.admin);
    const v = await book(C.admin, { doctorId: docB1.id, patientId: p.id, facilityId: C.mainFacilityId, date: day(2) });
    const bad = await docB1.agent.post(`/api/prescriptions/visit/${v.body.id}`).send({
      items: [{ inventoryId: northOnly.id, dosage: '1', duration: '1 day', quantity: 1 }],
    });
    expect(bad.status).toBe(409);
    expect(bad.body.code).toBe('INVENTORY_OTHER_BRANCH');
    const ok = await docB1.agent.post(`/api/prescriptions/visit/${v.body.id}`).send({
      items: [{ inventoryId: shared.id, dosage: '1', duration: '1 day', quantity: 1 }],
    });
    expect(ok.status).toBe(200);
    expect(ok.body.facilityId).toBe(C.mainFacilityId);
  });

  it('invoices and ledger rows carry the branch', async () => {
    const p = await createPatient(C.admin);
    const inv = await C.admin.post(`/api/billing/patients/${p.id}/invoice`).set('x-facility-id', b2).send({ items: [{ description: 'x', quantity: 1, unitPrice: 100 }] });
    expect(inv.body.facilityId).toBe(b2);
    await C.admin.post(`/api/billing/invoice/${inv.body.id}/pay`).send({ paymentMethod: 'Cash' });
    const ft = await prisma.financialTransaction.findFirst({ where: { invoiceId: inv.body.id } });
    expect(ft!.facilityId).toBe(b2);
    expect(ft!.createdById).toBe(C.adminId);
  });
});

describe('audit trail', () => {
  it('is append-only at the database level', async () => {
    const C = await signupClinic();
    await C.admin.get('/api/patients');
    const row = await prisma.auditLog.findFirst({ where: { organizationId: C.orgId } });
    await expect(prisma.$executeRawUnsafe(`UPDATE "AuditLog" SET action = 'x' WHERE id = '${row!.id}'`)).rejects.toThrow();
    await expect(prisma.$executeRawUnsafe(`DELETE FROM "AuditLog" WHERE id = '${row!.id}'`)).rejects.toThrow();
  });

  it('records patient-record views with who / when / from where', async () => {
    const C = await signupClinic();
    const doc = await addStaff(C, 'DOCTOR');
    const p = await createPatient(C.admin);
    await doc.agent.get(`/api/patients/${p.id}`).set('User-Agent', 'audit-test');
    const view = await prisma.auditLog.findFirst({ where: { entityId: p.id, action: 'patient.view' } });
    expect(view!.userId).toBe(doc.id);
    expect(view!.organizationId).toBe(C.orgId);
    expect(view!.userAgent).toBe('audit-test');
    expect(view!.requestId).toBeTruthy();
    const api = await C.admin.get(`/api/audit?entityId=${p.id}`);
    expect(api.body.data.map((r: { action: string }) => r.action)).toEqual(expect.arrayContaining(['patient.create', 'patient.view']));
  });
});
