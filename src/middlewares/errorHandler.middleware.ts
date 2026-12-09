import type { NextFunction, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { AppError, TenantViolationError } from '../lib/errors';
import { logger } from '../utils/logger';

interface ErrorBody {
  error: string;
  code?: string;
  details?: unknown;
  requestId?: string;
}

function prismaToHttp(err: Prisma.PrismaClientKnownRequestError): { status: number; body: ErrorBody } | null {
  switch (err.code) {
    case 'P2002':
      return { status: 409, body: { error: 'This record already exists.', code: 'DUPLICATE' } };
    case 'P2003':
      return {
        status: 400,
        body: { error: 'A referenced record does not exist in this clinic.', code: 'INVALID_REFERENCE' },
      };
    case 'P2004':
      return { status: 409, body: { error: 'This change breaks a data rule.', code: 'CONSTRAINT_VIOLATION' } };
    case 'P2025':
      return { status: 404, body: { error: 'Record not found.', code: 'NOT_FOUND' } };
    case 'P2034':
      return { status: 409, body: { error: 'The record was changed at the same time. Please retry.', code: 'WRITE_CONFLICT' } };
    default:
      return null;
  }
}

function isCheckViolation(err: unknown): boolean {
  const text = `${(err as Error)?.message ?? ''} ${JSON.stringify((err as { cause?: unknown })?.cause ?? '')}`;
  return /check constraint|CheckViolation|23514/i.test(text);
}

function isForeignKeyViolation(err: unknown): boolean {
  const text = `${(err as Error)?.message ?? ''} ${JSON.stringify((err as { cause?: unknown })?.cause ?? '')}`;
  return /foreign key constraint|ForeignKeyConstraintViolation|23503/i.test(text);
}

/**
 * Single place that turns errors into responses. Internal details (stack, SQL,
 * Prisma messages) are logged with the request id and never sent to clients.
 * Request bodies are never logged (they contain patient data).
 */
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  const requestId = req.requestId;
  let status = 500;
  let body: ErrorBody = { error: 'Something went wrong. Please try again.', code: 'INTERNAL' };

  const bodyParserType = (err as { type?: string })?.type;

  if (err instanceof AppError) {
    status = err.status;
    body = { error: err.message, code: err.code, details: err.details };
  } else if (err instanceof ZodError) {
    status = 400;
    body = { error: err.issues[0]?.message ?? 'Invalid input', code: 'VALIDATION_FAILED' };
  } else if (bodyParserType === 'entity.parse.failed') {
    status = 400;
    body = { error: 'Malformed JSON body.', code: 'BAD_JSON' };
  } else if (bodyParserType === 'entity.too.large') {
    status = 413;
    body = { error: 'Request body is too large.', code: 'TOO_LARGE' };
  } else if (err instanceof Prisma.PrismaClientKnownRequestError) {
    const mapped = prismaToHttp(err);
    if (mapped) ({ status, body } = mapped);
  } else if (isCheckViolation(err)) {
    status = 409;
    body = { error: 'This change breaks a data rule.', code: 'CONSTRAINT_VIOLATION' };
  } else if (isForeignKeyViolation(err)) {
    status = 400;
    body = { error: 'A referenced record does not exist in this clinic.', code: 'INVALID_REFERENCE' };
  }

  const logMeta = {
    requestId,
    method: req.method,
    path: req.path,
    status,
    userId: req.ctx?.userId,
    organizationId: req.ctx?.organizationId,
    errName: (err as Error)?.name,
    errMessage: (err as Error)?.message,
    errCode: (err as { code?: string })?.code,
    stack: status >= 500 ? (err as Error)?.stack : undefined,
  };

  if (err instanceof TenantViolationError) {
    logger.error('SECURITY: tenant violation blocked', logMeta);
  } else if (status >= 500) {
    logger.error('Unhandled error', logMeta);
  } else {
    logger.warn('Request rejected', logMeta);
  }

  if (res.headersSent) return;
  res.status(status).json({ ...body, requestId });
}
