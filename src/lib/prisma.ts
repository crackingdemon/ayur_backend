import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { env } from '../config/env';

/**
 * Base (unscoped) client. Only auth/session code, the tenant-scoped client
 * factory and a few explicitly cross-tenant lookups may import this.
 * Everything else must use `req.ctx.db` (see lib/tenantDb.ts); a test enforces it.
 */
const pool = new pg.Pool({ connectionString: env.DATABASE_URL });
const adapter = new PrismaPg(pool);

declare global {
  // eslint-disable-next-line no-var
  var __vaidyaPrisma: PrismaClient | undefined;
}

export const prisma = global.__vaidyaPrisma || new PrismaClient({ adapter });

if (!env.isProduction) global.__vaidyaPrisma = prisma;

// Money columns are DECIMAL(12,2). Serialise them as JSON numbers (rupees) so the
// API contract stays the same for the frontend. All arithmetic is done in
// integer paise on the server (lib/money.ts), never with these numbers.
(Prisma.Decimal.prototype as unknown as { toJSON: () => number }).toJSON = function toJSON(this: Prisma.Decimal) {
  return this.toNumber();
};
