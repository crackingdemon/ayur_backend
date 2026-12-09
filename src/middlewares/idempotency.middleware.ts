import { createHash } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { getCtx } from '../auth/context';
import { BadRequestError, ConflictError, UnprocessableError } from '../lib/errors';
import { logger } from '../utils/logger';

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
export async function idempotency(req: Request, res: Response, next: NextFunction): Promise<void> {
  const key = req.headers['idempotency-key'];
  if (key === undefined) return next();
  if (typeof key !== 'string' || !KEY_RE.test(key)) {
    throw new BadRequestError('Invalid Idempotency-Key header', 'BAD_IDEMPOTENCY_KEY');
  }

  const ctx = getCtx(req);
  const db = ctx.db;
  const requestHash = createHash('sha256')
    .update(`${req.method} ${req.originalUrl.split('?')[0]} ${JSON.stringify(req.body ?? null)}`)
    .digest('hex');

  // housekeeping: forget keys older than the TTL
  await db.idempotencyKey.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - TTL_MS) } } });

  const existing = await db.idempotencyKey.findUnique({
    where: { organizationId_key: { organizationId: ctx.organizationId, key } },
  });

  if (existing) {
    if (existing.requestHash !== requestHash || existing.userId !== ctx.userId) {
      throw new UnprocessableError('This Idempotency-Key was already used for a different request.', 'IDEMPOTENCY_KEY_REUSED');
    }
    if (existing.statusCode === null) {
      throw new ConflictError('The same request is still being processed.', 'IDEMPOTENCY_IN_PROGRESS');
    }
    res.setHeader('Idempotent-Replayed', 'true');
    res.status(existing.statusCode).json(existing.responseBody);
    return;
  }

  let recordId: string;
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
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new ConflictError('The same request is still being processed.', 'IDEMPOTENCY_IN_PROGRESS');
    }
    throw err;
  }

  let captured: unknown;
  const originalJson = res.json.bind(res);
  res.json = (body: unknown) => {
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
            responseBody: (captured === undefined ? Prisma.JsonNull : JSON.parse(JSON.stringify(captured))) as Prisma.InputJsonValue,
          },
        })
      : db.idempotencyKey.delete({ where: { id: recordId } });
    op.catch((e: unknown) => logger.error('idempotency bookkeeping failed', { requestId: req.requestId, err: (e as Error).message }));
  });

  next();
}
