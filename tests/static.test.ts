import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { app } from './helpers';
import { ROUTE_REGISTRY } from '../src/routes/registry';

const SRC = join(__dirname, '..', 'src');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

/**
 * Files allowed to use the un-scoped Prisma client. Everything else must go
 * through ctx.db (tenant-scoped), so forgetting `organizationId` is impossible.
 */
const RAW_PRISMA_ALLOWLIST = new Set([
  'lib/prisma.ts', // defines it
  'lib/tenantDb.ts', // wraps it
  'lib/audit.ts', // auditSystem for login events (no clinic context yet)
  'services/session.service.ts', // resolves the session → clinic
  'services/auth.service.ts', // signup/login/switch clinic: User + Organization are global
  'services/staff.service.ts', // User is a global table (one person, many clinics)
  'services/publicBooking.service.ts', // public page, looked up by slug
  'app.ts', // health check
  'index.ts', // disconnect on shutdown
  'middlewares/idempotency.middleware.ts', // keyed by user + org explicitly
  'services/mailWorker.ts', // sends queued emails of every clinic (rows were queued by clinic-scoped code)
]);

describe('static guarantees', () => {
  it('no service uses the raw Prisma client outside the reviewed allowlist', () => {
    const offenders = walk(SRC)
      .map((f) => relative(SRC, f))
      .filter((rel) => !RAW_PRISMA_ALLOWLIST.has(rel))
      .filter((rel) => /from ['"](\.\.?\/)+lib\/prisma['"]|from ['"]\.\/prisma['"]/.test(readFileSync(join(SRC, rel), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('no file reads organizationId from the request body or query', () => {
    const offenders = walk(SRC).filter((f) => /req\.(body|query)\??\.organizationId/.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => relative(SRC, f))).toEqual([]);
  });

  it('every route declares an access rule; public/authenticated-only routes are on an allowlist', () => {
    app(); // registers all routers
    expect(ROUTE_REGISTRY.length).toBeGreaterThan(40);

    const PUBLIC = new Set([
      'post /api/auth/signup',
      'post /api/auth/login',
      'post /api/auth/logout',
      'get /api/public/clinics/:slug',
      'get /api/public/clinics/:slug/slots',
      'post /api/public/clinics/:slug/booking-requests',
    ]);
    const AUTHENTICATED_ONLY = new Set([
      'get /api/auth/me',
      'post /api/auth/switch-organization',
      'post /api/auth/change-password',
      'get /api/organization',
      // patient-email switch and meeting link (no secrets), read by the booking screen
      'get /api/organization/patient-emails',
      // self-service or checked in the service (own schedule/leave, or schedule:manage)
      'put /api/users/:userId/schedule',
      'post /api/users/:userId/leaves',
      'delete /api/users/:userId/leaves/:leaveId',
    ]);

    for (const r of ROUTE_REGISTRY) {
      const key = `${r.method} ${r.fullPath}`;
      expect(r.access, key).toBeTruthy();
      if (r.access === 'public') expect(PUBLIC.has(key), `unexpected public route ${key}`).toBe(true);
      if (r.access === 'authenticated') expect(AUTHENTICATED_ONLY.has(key), `unexpected auth-only route ${key}`).toBe(true);
    }
    const keys = new Set(ROUTE_REGISTRY.map((r) => `${r.method} ${r.fullPath}`));
    expect(keys.size).toBe(ROUTE_REGISTRY.length); // no duplicate registrations
  });

  it('money / stock / booking mutations accept an Idempotency-Key', () => {
    const mustBeIdempotent = [
      'post /api/appointments',
      'post /api/prescriptions/:id/dispense',
      'post /api/billing/patients/:patientId/invoice',
      'post /api/billing/invoice/:invoiceId/pay',
      'post /api/inventory/:id/adjust',
      'post /api/finance/transactions',
    ];
    app();
    for (const key of mustBeIdempotent) {
      const r = ROUTE_REGISTRY.find((x) => `${x.method} ${x.fullPath}` === key);
      expect(r, key).toBeTruthy();
      expect(r!.idempotent, key).toBe(true);
    }
  });
});
