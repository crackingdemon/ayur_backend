import winston from 'winston';
import { env } from '../config/env';

/**
 * Structured logger. Never pass request bodies or patient fields in log meta:
 * logs leave the database's protection boundary.
 */
const level = env.LOG_LEVEL ?? (env.isTest ? 'error' : env.isProduction ? 'info' : 'debug');

export const logger = winston.createLogger({
  level,
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  defaultMeta: { service: 'vaidya-os-backend' },
  transports: [
    new winston.transports.Console({
      silent: env.isTest && !env.LOG_LEVEL,
      format: env.isProduction
        ? winston.format.json()
        : winston.format.combine(
            winston.format.colorize(),
            winston.format.printf(({ timestamp, level: lvl, message, ...meta }) => {
              const rest = Object.keys(meta).length ? JSON.stringify(meta) : '';
              return `[${timestamp}] ${lvl}: ${message} ${rest}`;
            }),
          ),
    }),
  ],
});
