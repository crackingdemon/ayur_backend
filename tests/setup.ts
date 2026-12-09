import { afterAll, beforeAll } from 'vitest';
import { assertLocalDatabase } from './globalSetup';
import { prisma } from '../src/lib/prisma';
import { resetDb } from './helpers';

assertLocalDatabase(process.env.DATABASE_URL);

beforeAll(async () => {
  await resetDb();
});

afterAll(async () => {
  await prisma.$disconnect();
});
