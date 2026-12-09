"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.env = void 0;
require("dotenv/config");
const zod_1 = require("zod");
/**
 * All configuration is validated once at boot. A missing or weak value stops
 * the server immediately instead of running in an insecure state.
 */
const boolString = zod_1.z.enum(['true', 'false']).transform((v) => v === 'true');
const envSchema = zod_1.z.object({
    NODE_ENV: zod_1.z.enum(['development', 'test', 'production']).default('development'),
    PORT: zod_1.z.coerce.number().int().positive().default(5000),
    DATABASE_URL: zod_1.z.string().min(1, 'DATABASE_URL is required'),
    JWT_SECRET: zod_1.z
        .string()
        .min(32, 'JWT_SECRET must be at least 32 characters (use a random value, e.g. `openssl rand -base64 64`)'),
    ALLOWED_ORIGINS: zod_1.z.string().optional(),
    // Cookie `secure` flag. Defaults to the legacy HTTPS flag so current HTTP
    // deployments keep working; set COOKIE_SECURE=true once HTTPS is in place.
    COOKIE_SECURE: boolString.optional(),
    HTTPS: zod_1.z.string().optional(),
    // Express "trust proxy" (e.g. "1" behind one nginx). Off by default so clients
    // cannot spoof X-Forwarded-For to dodge rate limits.
    TRUST_PROXY: zod_1.z.string().optional(),
    SESSION_TTL_HOURS: zod_1.z.coerce.number().int().positive().default(24 * 7),
    SESSION_IDLE_HOURS: zod_1.z.coerce.number().int().positive().default(24),
    LOG_LEVEL: zod_1.z.enum(['error', 'warn', 'info', 'debug']).optional(),
    // Disable rate limiting (tests only).
    DISABLE_RATE_LIMIT: boolString.optional(),
});
const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    // eslint-disable-next-line no-console
    console.error(`FATAL: invalid environment configuration:\n${problems}`);
    throw new Error('Invalid environment configuration');
}
const raw = parsed.data;
exports.env = {
    ...raw,
    isProduction: raw.NODE_ENV === 'production',
    isTest: raw.NODE_ENV === 'test',
    allowedOrigins: raw.ALLOWED_ORIGINS
        ? raw.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
        : ['http://localhost:3000'],
    cookieSecure: raw.COOKIE_SECURE ?? (raw.NODE_ENV === 'production' && raw.HTTPS === 'true'),
    trustProxy: parseTrustProxy(raw.TRUST_PROXY),
};
function parseTrustProxy(value) {
    if (!value)
        return false;
    if (value === 'true')
        return true;
    if (value === 'false')
        return false;
    const n = Number(value);
    return Number.isInteger(n) ? n : value;
}
