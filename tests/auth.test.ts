import request from 'supertest';
import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { addStaff, app, createPatient, PASSWORD, signupClinic, uniq } from './helpers';
import { prisma } from '../src/lib/prisma';

function cookieOf(res: request.Response): string {
  const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
  const c = raw?.find((x) => x.startsWith('token='));
  if (!c) throw new Error('no auth cookie');
  return c;
}

describe('signup / login / session', () => {
  it('signup creates clinic + default branch + clinician admin; never returns the password hash', async () => {
    const agent = request.agent(app());
    const email = `${uniq('owner')}@example.test`;
    const res = await agent.post('/api/auth/signup').send({ orgName: 'Shanti Ayurveda', doctorName: 'Dr Rao', email, password: PASSWORD });
    expect(res.status).toBe(201);
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|\$2[aby]\$/);
    expect(res.body.role).toBe('ADMIN');
    expect(res.body.isClinician).toBe(true);
    expect(res.body.facilities).toHaveLength(1);
    expect(res.body.organization.slug).toMatch(/^shanti-ayurveda-[0-9a-f]{8}$/);
    const cookie = cookieOf(res);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);

    // the token carries no role/org claims that a client could rely on
    const token = cookie.split(';')[0].slice('token='.length);
    const claims = jwt.decode(token) as Record<string, unknown>;
    expect(Object.keys(claims).sort()).toEqual(['aud', 'exp', 'iat', 'iss', 'sid', 'sub'].sort());
  });

  it('rejects unknown fields and duplicate emails', async () => {
    const a = request.agent(app());
    const extra = await a.post('/api/auth/signup').send({ orgName: 'X', doctorName: 'Y', email: `${uniq()}@example.test`, password: PASSWORD, role: 'ADMIN' });
    expect(extra.status).toBe(400);
    const c = await signupClinic();
    const dup = await a.post('/api/auth/signup').send({ orgName: 'X', doctorName: 'Y', email: c.email, password: PASSWORD });
    expect(dup.status).toBe(409);
  });

  it('login failures are uniform and audited', async () => {
    const c = await signupClinic();
    const wrongPw = await request(app()).post('/api/auth/login').send({ email: c.email, password: 'nope-nope-nope' });
    const noUser = await request(app()).post('/api/auth/login').send({ email: 'nobody@example.test', password: 'nope-nope-nope' });
    expect(wrongPw.status).toBe(401);
    expect(noUser.status).toBe(401);
    expect(wrongPw.body.error).toBe(noUser.body.error);
    const failures = await prisma.auditLog.count({ where: { action: 'auth.login_failed' } });
    expect(failures).toBeGreaterThanOrEqual(2);
  });

  it('logout revokes the session server-side (a copied cookie stops working)', async () => {
    const c = await signupClinic();
    const login = await request(app()).post('/api/auth/login').send({ email: c.email, password: PASSWORD });
    const cookie = cookieOf(login).split(';')[0];
    expect((await request(app()).get('/api/auth/me').set('Cookie', cookie)).status).toBe(200);
    await request(app()).post('/api/auth/logout').set('Cookie', cookie);
    const after = await request(app()).get('/api/auth/me').set('Cookie', cookie);
    expect(after.status).toBe(401);
  });

  it('a forged or tampered token is rejected', async () => {
    const c = await signupClinic();
    const forged = jwt.sign({ sid: 'x', sub: c.adminId }, 'wrong-secret-wrong-secret-wrong-secret-123', { issuer: 'vaidyaos', audience: 'vaidyaos-api' });
    expect((await request(app()).get('/api/patients').set('Authorization', `Bearer ${forged}`)).status).toBe(401);
    const none = jwt.sign({ sid: 'x', sub: c.adminId }, '', { algorithm: 'none' as jwt.Algorithm });
    expect((await request(app()).get('/api/patients').set('Authorization', `Bearer ${none}`)).status).toBe(401);
  });

  it('suspending a member logs them out immediately and blocks login', async () => {
    const c = await signupClinic();
    const doc = await addStaff(c, 'DOCTOR');
    expect((await doc.agent.get('/api/patients')).status).toBe(200);
    const s = await c.admin.patch(`/api/users/${doc.id}`).send({ status: 'SUSPENDED' });
    expect(s.status).toBe(200);
    expect((await doc.agent.get('/api/patients')).status).toBe(401);
    const relogin = await request(app()).post('/api/auth/login').send({ email: doc.email, password: PASSWORD });
    expect(relogin.status).not.toBe(200);
  });

  it('role changes apply on the next request (role is read from the DB, not the token)', async () => {
    const c = await signupClinic();
    const rec = await addStaff(c, 'RECEPTIONIST');
    const patient = await createPatient(c.admin);
    const before = await rec.agent.get(`/api/patients/${patient.id}`);
    expect(before.status).toBe(200);
    expect((await rec.agent.get('/api/finance/transactions')).status).toBe(403);

    await c.admin.patch(`/api/users/${rec.id}`).send({ role: 'ADMIN' });
    expect((await rec.agent.get('/api/finance/transactions')).status).toBe(200);
  });

  it('the last active admin cannot be demoted or suspended; nobody can suspend themselves', async () => {
    const c = await signupClinic();
    const self = await c.admin.patch(`/api/users/${c.adminId}`).send({ status: 'SUSPENDED' });
    expect(self.status).toBe(400);
    const demote = await c.admin.patch(`/api/users/${c.adminId}`).send({ role: 'DOCTOR' });
    expect(demote.status).toBe(409);
    expect(demote.body.code).toBe('LAST_ADMIN');
  });

  it('change password revokes other sessions but keeps the current one', async () => {
    const c = await signupClinic();
    const other = request.agent(app());
    await other.post('/api/auth/login').send({ email: c.email, password: PASSWORD });
    expect((await other.get('/api/auth/me')).status).toBe(200);
    const res = await c.admin.post('/api/auth/change-password').send({ currentPassword: PASSWORD, newPassword: 'another-long-password' });
    expect(res.status).toBe(200);
    expect((await other.get('/api/auth/me')).status).toBe(401);
    expect((await c.admin.get('/api/auth/me')).status).toBe(200);
  });

  it('a person can belong to two clinics and switch between them', async () => {
    const a = await signupClinic();
    const b = await signupClinic();
    // B's admin adds A's owner (existing account) as a doctor in B.
    const add = await b.admin.post('/api/users').send({ name: 'ignored', email: a.email, password: 'whatever-123', role: 'DOCTOR' });
    expect(add.status).toBe(201);
    expect(add.body.existingUser).toBe(true);

    const me = await a.admin.get('/api/auth/me');
    expect(me.body.memberships).toHaveLength(2);
    const sw = await a.admin.post('/api/auth/switch-organization').send({ organizationId: b.orgId });
    expect(sw.status).toBe(200);
    expect(sw.body.organization.id).toBe(b.orgId);
    expect(sw.body.role).toBe('DOCTOR');
    // now acting in B as a doctor: no finance
    expect((await a.admin.get('/api/finance/transactions')).status).toBe(403);
  });
});
