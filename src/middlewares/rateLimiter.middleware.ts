import rateLimit, { type Options } from 'express-rate-limit';
import { env } from '../config/env';

function limiter(windowMs: number, limit: number, message: string, extra: Partial<Options> = {}) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skip: () => env.DISABLE_RATE_LIMIT === true,
    message: { error: message, code: 'RATE_LIMITED' },
    ...extra,
  });
}

export const loginRateLimiter = limiter(
  15 * 60 * 1000,
  10,
  'Too many login attempts from this network. Please try again in 15 minutes.',
);

export const signupRateLimiter = limiter(60 * 60 * 1000, 5, 'Too many sign-ups from this network. Please try later.');

export const passwordRateLimiter = limiter(15 * 60 * 1000, 10, 'Too many attempts. Please try again later.');

export const publicReadRateLimiter = limiter(15 * 60 * 1000, 120, 'Too many requests. Please try again later.');

export const bookingRequestRateLimiter = limiter(
  60 * 60 * 1000,
  5,
  'Too many booking requests from this network. Please call the clinic instead.',
);

/** Coarse safety net for every API call. */
export const apiRateLimiter = limiter(60 * 1000, 600, 'Too many requests. Please slow down.');
