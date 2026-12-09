// End-to-end smoke. It CREATES test clinics, so it only runs against local or
// throwaway servers: default backend :5001 (local docker DB vaidyaos_dev), frontend :3055.
// Override with SMOKE_API / SMOKE_WEB (e.g. a rehearsal stack on a database copy).
const API = process.env.SMOKE_API ?? 'http://127.0.0.1:5001/api';
const WEB = process.env.SMOKE_WEB ?? 'http://127.0.0.1:3055';
const ORIGIN = process.env.SMOKE_ORIGIN ?? WEB;
for (const url of [API, WEB]) {
  const host = new URL(url).hostname;
  // Only loopback or a docker service name (no dots). Never a public domain or IP.
  if (!(host === '127.0.0.1' || host === 'localhost' || /^[a-z0-9_-]+$/i.test(host))) {
    console.error(`smoke: refusing to run against ${host} (it writes test data)`);
    process.exit(2);
  }
}
let failures = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? `  (${extra})` : ''}`);
  if (!cond) failures++;
};
const uniq = (p) => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function client() {
  let cookie = '';
  return async function call(method, path, body, headers = {}) {
    const res = await fetch(API + path, {
      method,
      headers: { Origin: ORIGIN, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.getSetCookie?.() ?? [];
    for (const c of set) {
      const pair = c.split(';')[0];
      if (pair.endsWith('=')) cookie = '';
      else cookie = pair;
    }
    let json = null;
    try { json = await res.json(); } catch { /* empty */ }
    return { status: res.status, body: json, headers: res.headers };
  };
}

// 1. Frontend pages render and carry security headers
for (const path of ['/', '/login', '/signup', '/dashboard', '/dashboard/appointments', '/dashboard/appointments/new', '/dashboard/patients', '/dashboard/prescriptions', '/dashboard/billing', '/dashboard/inventory', '/dashboard/panchakarma', '/dashboard/settings', '/dashboard/audit', '/dashboard/patients/abc', '/dashboard/patients/abc/prescribe', '/some-clinic/book']) {
  const res = await fetch(WEB + path);
  ok(res.status === 200, `page ${path} renders`, String(res.status));
  if (path === '/login') {
    ok(res.headers.get('x-frame-options') === 'DENY', 'frontend sends X-Frame-Options: DENY');
    ok(!res.headers.get('x-powered-by'), 'frontend hides X-Powered-By');
  }
}

// 2. CORS: our origin allowed with credentials, a foreign origin is not
{
  const good = await fetch(API + '/auth/me', { method: 'OPTIONS', headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'GET' } });
  ok(good.headers.get('access-control-allow-origin') === ORIGIN && good.headers.get('access-control-allow-credentials') === 'true', 'CORS allows the app origin with credentials');
  const bad = await fetch(API + '/auth/me', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' } });
  ok(bad.headers.get('access-control-allow-origin') !== 'https://evil.example', 'CORS refuses a foreign origin');
}

// 3. Two clinics
const A = client();
const B = client();
const adminEmail = `${uniq('smoke-admin')}@example.test`;
const PW = 'smoke-password-123';
const su = await A('POST', '/auth/signup', { orgName: uniq('Smoke Clinic '), doctorName: 'Dr Smoke', email: adminEmail, password: PW });
ok(su.status === 201, 'clinic A signup', String(su.status));
ok(!JSON.stringify(su.body).includes('passwordHash'), 'signup response has no password hash');
const slug = su.body.organization.slug;
const mainFacility = su.body.facilities[0].id;
const suB = await B('POST', '/auth/signup', { orgName: uniq('Other Clinic '), doctorName: 'Dr Other', email: `${uniq('smoke-b')}@example.test`, password: PW });
ok(suB.status === 201, 'clinic B signup');
ok((await A('GET', '/auth/me')).status === 200, 'session cookie works cross-origin (me)');

// 4. Staff
const docEmail = `${uniq('smoke-doc')}@example.test`;
const phEmail = `${uniq('smoke-ph')}@example.test`;
const d = await A('POST', '/users', { name: 'Dr Asha', email: docEmail, password: PW, role: 'DOCTOR', isClinician: true, facilityIds: [mainFacility], consultationFee: 400 });
ok(d.status === 201, 'admin adds a doctor', String(d.status));
const p = await A('POST', '/users', { name: 'Pharm Ravi', email: phEmail, password: PW, role: 'PHARMACIST', facilityIds: [mainFacility] });
ok(p.status === 201, 'admin adds a pharmacist');
const DOC = client();
const PH = client();
ok((await DOC('POST', '/auth/login', { email: docEmail, password: PW })).status === 200, 'doctor logs in');
ok((await PH('POST', '/auth/login', { email: phEmail, password: PW })).status === 200, 'pharmacist logs in');
// Doctor sets working hours for every day so a booking today/tomorrow is inside the schedule
const sched = await DOC('PUT', `/users/${d.body.id}/schedule`, { facilityId: mainFacility, blocks: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({ dayOfWeek, start: '08:00', end: '20:00' })) });
ok(sched.status === 200, 'doctor saves own working hours', String(sched.status));

// 5. Clinical + money flow
const stats0 = await A('GET', '/dashboard/stats');
const tomorrow = (() => { const [y, m, dd] = stats0.body.date.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1, dd + 1)); return t.toISOString().slice(0, 10); })();
const pat = await A('POST', '/patients', { name: 'Smoke Patient', age: 0, gender: 'Female', phone: '9876543210' });
ok(pat.status === 201, 'patient created (age 0 allowed)');
const bk = await A('POST', '/appointments', { isNewPatient: false, patientId: pat.body.id, date: tomorrow, time: '10:00', duration: 15, reason: 'Checkup', source: 'Walk-in', doctorId: d.body.id, facilityId: mainFacility }, { 'Idempotency-Key': uniq('bk') });
ok(bk.status === 201, 'appointment booked with doctor', `${bk.status} ${bk.body?.code ?? ''}`);
const visitId = bk.body.id;
const clash = await A('POST', '/appointments', { isNewPatient: true, name: 'Clash', age: 30, gender: 'Male', phone: '9000000001', date: tomorrow, time: '10:05', duration: 15, reason: 'x', source: 'Walk-in', doctorId: d.body.id, facilityId: mainFacility });
ok(clash.status === 409, 'overlapping booking for the same doctor is refused', `${clash.status} ${clash.body?.code ?? ''}`);
const emr = await DOC('PUT', `/patients/${pat.body.id}/visits/${visitId}/diagnosis`, { provisional: 'Amavata' });
ok(emr.status === 200, 'assigned doctor writes diagnosis', String(emr.status));
const notMine = await PH('PUT', `/patients/${pat.body.id}/visits/${visitId}/diagnosis`, { provisional: 'x' });
ok(notMine.status === 403, 'pharmacist cannot write EMR');
const inv = await PH('POST', '/inventory', { name: uniq('Guggulu '), type: 'Vati', stockCount: 40, unit: 'pills', price: 4.5, facilityId: mainFacility });
ok(inv.status === 201, 'pharmacist adds stock to own branch');
const shared = await PH('POST', '/inventory', { name: 'x', type: 'Vati', stockCount: 1, unit: 'pills', price: 1, facilityId: null });
ok(shared.status === 403, 'pharmacist cannot create clinic-wide stock');
const rx = await DOC('POST', `/prescriptions/visit/${visitId}`, {
  pathya: 'Warm water', followUpDate: tomorrow,
  items: [
    { id: 'r1', inventoryId: inv.body.id, dosage: '1-0-1', duration: '10 days', quantity: 20 },
    { id: 'r2', inventoryId: '', customMedicineName: 'Castor oil', dosage: '10 ml HS', duration: '3 days', quantity: 1 },
  ],
});
ok(rx.status === 200, 'doctor saves prescription', String(rx.status));
const list = await PH('GET', '/prescriptions?status=Pending');
ok(list.status === 200 && list.body.data.some((r) => r.id === rx.body.id), 'pharmacist sees it in the pending list');
const items = Object.fromEntries(rx.body.items.map((i) => [i.id, i.inventoryId ? { quantity: 20 } : { quantity: 1, unitPrice: 80 }]));
const key = uniq('disp');
const disp = await PH('POST', `/prescriptions/${rx.body.id}/dispense`, { items }, { 'Idempotency-Key': key });
ok(disp.status === 200 && disp.body.invoice?.totalAmount === 170, 'dispense deducts stock and bills 20×4.50 + 80', `${disp.status} ${disp.body?.invoice?.totalAmount}`);
const dispAgain = await PH('POST', `/prescriptions/${rx.body.id}/dispense`, { items }, { 'Idempotency-Key': key });
ok(dispAgain.status === 200 && dispAgain.body.invoice?.id === disp.body.invoice?.id, 'retrying the same dispense returns the same result (idempotent)');
const stockAfter = await PH('GET', `/inventory?search=${encodeURIComponent(inv.body.name)}`);
ok(stockAfter.body.data[0]?.stockCount === 20, 'stock went 40 → 20 exactly once', String(stockAfter.body.data[0]?.stockCount));
const editLocked = await DOC('POST', `/prescriptions/visit/${visitId}`, { items: [] });
ok(editLocked.status === 409, 'dispensed prescription can no longer be edited', `${editLocked.status} ${editLocked.body?.code}`);
const pending = await A('GET', `/billing/patients/${pat.body.id}/pending`);
ok(pending.body.unpaidInvoices?.length === 1, 'billing shows one unpaid invoice');
const pay = await A('POST', `/billing/invoice/${disp.body.invoice.id}/pay`, { paymentMethod: 'UPI' }, { 'Idempotency-Key': uniq('pay') });
ok(pay.status === 200, 'payment collected');
const stats1 = await A('GET', '/dashboard/stats');
ok(stats1.body.revenueToday - stats0.body.revenueToday === 170, 'dashboard revenue increased by 170', `${stats0.body.revenueToday} → ${stats1.body.revenueToday}`);
const docStats = await DOC('GET', '/dashboard/stats');
ok(docStats.body.revenueToday === null, 'doctor does not see revenue (null, not 0)');

// 6. Tenancy: clinic B can see nothing of clinic A
for (const [label, path] of [['patient', `/patients/${pat.body.id}`], ['prescription', `/prescriptions/visit/${visitId}`], ['invoice list', `/billing/patients/${pat.body.id}/pending`]]) {
  const r = await B('GET', path);
  ok(r.status === 404, `clinic B cannot read clinic A ${label}`, String(r.status));
}
const bList = await B('GET', '/patients?search=Smoke%20Patient');
ok(bList.status === 200 && bList.body.data.length === 0, 'clinic B patient search does not leak clinic A');

// 7. Public booking → inbox
const pub = await fetch(`${API}/public/clinics/${slug}`).then((r) => r.json());
ok(pub.name && !('id' in pub), 'public clinic page exposes no internal id');
const reqRes = await fetch(`${API}/public/clinics/${slug}/booking-requests`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Online Person', phone: '+91 98765 11111', preferredDate: tomorrow, preferredTime: '11:30' }) });
ok(reqRes.status === 202, 'public booking request accepted (202)');
const inbox = await A('GET', '/booking-requests?status=New');
ok(inbox.status === 200 && inbox.body.data.some((r) => r.name === 'Online Person'), 'request appears in clinic A inbox');
const inboxB = await B('GET', '/booking-requests?status=New');
ok(!JSON.stringify(inboxB.body).includes('Online Person'), 'request does not appear in clinic B inbox');

// 8. Audit + logout
const audit = await A('GET', '/audit?action=prescription.');
ok(audit.status === 200 && audit.body.data.some((r) => r.action === 'prescription.dispense'), 'audit log records the dispense');
ok((await DOC('GET', '/audit')).status === 403, 'doctor cannot read audit log');
ok((await A('POST', '/auth/logout')).status === 200, 'logout');
ok((await A('GET', '/auth/me')).status === 401, 'session is gone after logout');

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
