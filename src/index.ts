import { env } from './config/env';
import { createApp } from './app';
import { prisma } from './lib/prisma';
import { logger } from './utils/logger';
import { startMailWorker, stopMailWorker } from './services/mailWorker';

const app = createApp();

const server = app.listen(env.PORT, '0.0.0.0', () => {
  logger.info(`Server is running on port ${env.PORT}`);
  startMailWorker();
});

async function shutdown(signal: string) {
  logger.info(`${signal} received, shutting down`);
  stopMailWorker();
  server.close(async () => {
    await prisma.$disconnect().catch(() => undefined);
    process.exit(0);
  });
  // Force-exit if connections do not drain.
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', { reason: reason instanceof Error ? reason.message : String(reason) });
});
