"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const env_1 = require("./config/env");
const app_1 = require("./app");
const prisma_1 = require("./lib/prisma");
const logger_1 = require("./utils/logger");
const mailWorker_1 = require("./services/mailWorker");
const app = (0, app_1.createApp)();
const server = app.listen(env_1.env.PORT, '0.0.0.0', () => {
    logger_1.logger.info(`Server is running on port ${env_1.env.PORT}`);
    (0, mailWorker_1.startMailWorker)();
});
async function shutdown(signal) {
    logger_1.logger.info(`${signal} received, shutting down`);
    (0, mailWorker_1.stopMailWorker)();
    server.close(async () => {
        await prisma_1.prisma.$disconnect().catch(() => undefined);
        process.exit(0);
    });
    // Force-exit if connections do not drain.
    setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => {
    logger_1.logger.error('Unhandled promise rejection', { reason: reason instanceof Error ? reason.message : String(reason) });
});
