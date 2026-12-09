import type { NextFunction, Request, Response } from 'express';
import { AUTH_COOKIE, buildContext } from '../services/session.service';
import { UnauthorizedError } from '../lib/errors';

function extractToken(req: Request): string | null {
  const cookie = (req.cookies as Record<string, string> | undefined)?.[AUTH_COOKIE];
  if (cookie) return cookie;
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.slice(7).trim() || null;
  return null;
}

/** Authenticates the request and attaches `req.ctx` (see auth/context.ts). */
export async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const token = extractToken(req);
  if (!token) throw new UnauthorizedError('Please log in.', 'NO_SESSION');
  req.ctx = await buildContext(token, {
    facilityHeader: req.headers['x-facility-id'] as string | undefined,
    requestId: req.requestId,
    ip: req.ip,
    userAgent: req.headers['user-agent'],
  });
  next();
}

export { extractToken };
