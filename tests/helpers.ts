import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/app';
import { prisma } from '../src/lib/prisma';
import { addDays, todayInZone } from '../src/lib/time';

let appInstance: Express | null = null;
export function app(): Express {
  appInstance ??= createApp();
  return appInstance;
}

export type Agent = ReturnType<typeof request.agent>;

export async function resetDb(): Promise<void> {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length === 0) return;
  const list = tables.map((t) => `"public"."${t.tablename}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}

let counter = 0;
export function uniq(prefix = 'x'): string {
  counter += 1;
  return `${prefix}${Date.now().toString(36)}${counter}`;
}

export interface Clinic {
  admin: Agent;
  adminId: string;
  orgId: string;
  slug: string;
  mainFacilityId: string;
  email: string;
  password: string;
}

export const PASSWORD = 'correct-horse-battery';

export async function signupClinic(name = uniq('Clinic ')): Promise<Clinic> {
  const admin = request.agent(app());
  const email = `${uniq('admin')}@example.test`;
  const res = await admin.post('/api/auth/signup').send({ orgName: name, doctorName: `Dr ${name}`, email, password: PASSWORD });
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${JSON.stringify(res.body)}`);
  return {
    admin,
    adminId: res.body.user.id,
    orgId: res.body.organization.id,
    slug: res.body.organization.slug,
    mainFacilityId: res.body.facilities[0].id,
    email,
    password: PASSWORD,
  };
}

export interface Staff {
  agent: Agent;
  id: string;
  email: string;
}

export async function addStaff(
  clinic: Clinic,
  role: 'ADMIN' | 'DOCTOR' | 'RECEPTIONIST' | 'PHARMACIST',
  opts: { facilityIds?: string[]; isClinician?: boolean; name?: string } = {},
): Promise<Staff> {
  const email = `${uniq(role.toLowerCase())}@example.test`;
  const res = await clinic.admin.post('/api/users').send({
    name: opts.name ?? `${role} ${uniq()}`,
    email,
    password: PASSWORD,
    role,
    facilityIds: opts.facilityIds ?? [clinic.mainFacilityId],
    ...(opts.isClinician !== undefined ? { isClinician: opts.isClinician } : {}),
  });
  if (res.status !== 201) throw new Error(`addStaff failed: ${res.status} ${JSON.stringify(res.body)}`);
  const agent = request.agent(app());
  const login = await agent.post('/api/auth/login').send({ email, password: PASSWORD, organizationId: clinic.orgId });
  if (login.status !== 200) throw new Error(`staff login failed: ${login.status} ${JSON.stringify(login.body)}`);
  return { agent, id: res.body.id, email };
}

/** A clinic-local calendar date N days from today (clinic timezone = Asia/Kolkata). */
export function day(offset = 1): string {
  return addDays(todayInZone('Asia/Kolkata'), offset);
}

export async function book(
  agent: Agent,
  input: {
    doctorId: string;
    date?: string;
    time?: string;
    duration?: number;
    patientId?: string;
    facilityId?: string;
    force?: boolean;
    allowPast?: boolean;
    name?: string;
  },
) {
  return agent.post('/api/appointments').send({
    isNewPatient: !input.patientId,
    ...(input.patientId ? { patientId: input.patientId } : { name: input.name ?? uniq('Patient '), age: 40, gender: 'Female', phone: '9876543210' }),
    date: input.date ?? day(1),
    time: input.time ?? '10:00',
    duration: input.duration ?? 15,
    reason: 'Checkup',
    source: 'Walk-in',
    doctorId: input.doctorId,
    ...(input.facilityId ? { facilityId: input.facilityId } : {}),
    ...(input.force !== undefined ? { force: input.force } : {}),
    ...(input.allowPast !== undefined ? { allowPast: input.allowPast } : {}),
  });
}

export async function createPatient(agent: Agent, name = uniq('Patient ')) {
  const res = await agent.post('/api/patients').send({ name, age: 30, gender: 'Male', phone: '9000000000' });
  if (res.status !== 201) throw new Error(`createPatient failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { id: string; name: string };
}

export async function createInventory(agent: Agent, input: { name?: string; price?: number; stockCount?: number; facilityId?: string | null } = {}) {
  const res = await agent.post('/api/inventory').send({
    name: input.name ?? uniq('Ashwagandha '),
    type: 'Churna',
    stockCount: input.stockCount ?? 50,
    unit: 'g',
    price: input.price ?? 12.5,
    ...(input.facilityId !== undefined ? { facilityId: input.facilityId } : {}),
  });
  if (res.status !== 201) throw new Error(`createInventory failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { id: string; name: string; stockCount: number; price: number };
}
