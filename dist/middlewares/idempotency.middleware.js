"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.idempotency = idempotency;
const node_crypto_1 = require("node:crypto");
const client_1 = require("@prisma/client");
const context_1 = require("../auth/context");
const errors_1 = require("../lib/errors");
const logger_1 = require("../utils/logger");
const KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const TTL_MS = 24 * 60 * 60 * 1000;
/**
 * Idempotency-Key support (Stripe-style) for money/stock/booking mutations.
 * Same key + same request → the stored response is replayed, the action is not
 * repeated. Same key + different request → 422. Still running → 409.
 * Only successful (2xx) responses are stored; failures can be retried.
 * The header is optional; without it the request runs normally (the services
 * are additionally protected by conditional updates).
 */
async function idempotency(req, res, next) {
    const key = req.headers['idempotency-key'];
    if (key === undefined)
        return next();
    if (typeof key !== 'string' || !KEY_RE.test(key)) {
        throw new errors_1.BadRequestError('Invalid Idempotency-Key header', 'BAD_IDEMPOTENCY_KEY');
    }
    const ctx = (0, context_1.getCtx)(req);
    const db = ctx.db;
    const requestHash = (0, node_crypto_1.createHash)('sha256')
        .update(`${req.method} ${req.originalUrl.split('?')[0]} ${JSON.stringify(req.body ?? null)}`)
        .digest('hex');
    // housekeeping: forget keys older than the TTL
    await db.idempotencyKey.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - TTL_MS) } } });
    const existing = await db.idempotencyKey.findUnique({
        where: { organizationId_key: { organizationId: ctx.organizationId, key } },
    });
    if (existing) {
        if (existing.requestHash !== requestHash || existing.userId !== ctx.userId) {
            throw new errors_1.UnprocessableError('This Idempotency-Key was already used for a different request.', 'IDEMPOTENCY_KEY_REUSED');
        }
        if (existing.statusCode === null) {
            throw new errors_1.ConflictError('The same request is still being processed.', 'IDEMPOTENCY_IN_PROGRESS');
        }
        res.setHeader('Idempotent-Replayed', 'true');
        res.status(existing.statusCode).json(existing.responseBody);
        return;
    }
    let recordId;
    try {
        const created = await db.idempotencyKey.create({
            data: {
                organizationId: ctx.organizationId,
                userId: ctx.userId,
                key,
                method: req.method,
                path: req.originalUrl.split('?')[0].slice(0, 300),
                requestHash,
            },
        });
        recordId = created.id;
    }
    catch (err) {
        if (err instanceof client_1.Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            throw new errors_1.ConflictError('The same request is still being processed.', 'IDEMPOTENCY_IN_PROGRESS');
        }
        throw err;
    }
    let captured;
    const originalJson = res.json.bind(res);
    res.json = (body) => {
        captured = body;
        return originalJson(body);
    };
    res.on('finish', () => {
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        const op = ok
            ? db.idempotencyKey.update({
                where: { id: recordId },
                data: {
                    statusCode: res.statusCode,
                    responseBody: (captured === undefined ? client_1.Prisma.JsonNull : JSON.parse(JSON.stringify(captured))),
                },
            })
            : db.idempotencyKey.delete({ where: { id: recordId } });
        op.catch((e) => logger_1.logger.error('idempotency bookkeeping failed', { requestId: req.requestId, err: e.message }));
    });
    next();
}
