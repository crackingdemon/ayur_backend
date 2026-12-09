import { defineConfig } from 'vitest/config';

// Run with:  npm run test:local   (uses the local docker DB `vaidyaos_test`)
// The global setup refuses to run against anything that is not localhost.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['tests/globalSetup.ts'],
    setupFiles: ['tests/setup.ts'],
    fileParallelism: false, // one shared database
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: {
      NODE_ENV: 'test',
      DISABLE_RATE_LIMIT: 'true',
      JWT_SECRET: 'test-only-secret-0123456789-abcdefghijklmnopqrstuvwxyz',
      ALLOWED_ORIGINS: 'http://localhost:3000',
    },
  },
});
