"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.logger = void 0;
const winston_1 = __importDefault(require("winston"));
const env_1 = require("../config/env");
/**
 * Structured logger. Never pass request bodies or patient fields in log meta:
 * logs leave the database's protection boundary.
 */
const level = env_1.env.LOG_LEVEL ?? (env_1.env.isTest ? 'error' : env_1.env.isProduction ? 'info' : 'debug');
exports.logger = winston_1.default.createLogger({
    level,
    format: winston_1.default.format.combine(winston_1.default.format.timestamp(), winston_1.default.format.json()),
    defaultMeta: { service: 'vaidya-os-backend' },
    transports: [
        new winston_1.default.transports.Console({
            silent: env_1.env.isTest && !env_1.env.LOG_LEVEL,
            format: env_1.env.isProduction
                ? winston_1.default.format.json()
                : winston_1.default.format.combine(winston_1.default.format.colorize(), winston_1.default.format.printf(({ timestamp, level: lvl, message, ...meta }) => {
                    const rest = Object.keys(meta).length ? JSON.stringify(meta) : '';
                    return `[${timestamp}] ${lvl}: ${message} ${rest}`;
                })),
        }),
    ],
});
