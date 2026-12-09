"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.prisma = void 0;
const client_1 = require("@prisma/client");
const adapter_pg_1 = require("@prisma/adapter-pg");
const pg_1 = __importDefault(require("pg"));
const env_1 = require("../config/env");
/**
 * Base (unscoped) client. Only auth/session code, the tenant-scoped client
 * factory and a few explicitly cross-tenant lookups may import this.
 * Everything else must use `req.ctx.db` (see lib/tenantDb.ts); a test enforces it.
 */
const pool = new pg_1.default.Pool({ connectionString: env_1.env.DATABASE_URL });
const adapter = new adapter_pg_1.PrismaPg(pool);
exports.prisma = global.__vaidyaPrisma || new client_1.PrismaClient({ adapter });
if (!env_1.env.isProduction)
    global.__vaidyaPrisma = exports.prisma;
// Money columns are DECIMAL(12,2). Serialise them as JSON numbers (rupees) so the
// API contract stays the same for the frontend. All arithmetic is done in
// integer paise on the server (lib/money.ts), never with these numbers.
client_1.Prisma.Decimal.prototype.toJSON = function toJSON() {
    return this.toNumber();
};
