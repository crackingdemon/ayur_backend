import { execSync } from 'node:child_process';

/** Refuse to run tests against anything but a local database, then migrate it. */
export function assertLocalDatabase(url: string | undefined): string {
  if (!url) throw new Error('DATABASE_URL is not set. Run tests with `npm run test:local`.');
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(`Refusing to run tests against non-local database host "${host}".`);
  }
  if (!/test/i.test(new URL(url).pathname)) {
    throw new Error('Refusing to run tests: the database name must contain "test" (tests truncate every table).');
  }
  return url;
}

export default function setup() {
  assertLocalDatabase(process.env.DATABASE_URL);
  execSync('npx prisma migrate deploy', { stdio: 'pipe', env: process.env });
}
