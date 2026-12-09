import type { Request, Response } from 'express';
import { z } from 'zod';
import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { optionalText, parse, requiredText, strictObject } from '../lib/http';
import { loginRateLimiter, passwordRateLimiter, signupRateLimiter } from '../middlewares/rateLimiter.middleware';
import { extractToken } from '../middlewares/auth.middleware';
import * as authService from '../services/auth.service';
import { clearAuthCookie, setAuthCookie } from '../services/session.service';

const email = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email('Enter a valid email address').max(254));
const newPassword = z.string().min(8, 'Password must be at least 8 characters').max(128);

const signupSchema = strictObject({
  orgName: requiredText(120),
  address: optionalText(300),
  doctorName: requiredText(120),
  email,
  password: newPassword,
});

const loginSchema = strictObject({
  email,
  password: z.string().min(1, 'Password is required').max(128),
  organizationId: z.string().max(64).optional(),
});

const switchSchema = strictObject({ organizationId: z.string().min(1).max(64) });
const changePasswordSchema = strictObject({ currentPassword: z.string().min(1).max(128), newPassword });

function meta(req: Request) {
  return { ip: req.ip, userAgent: req.headers['user-agent'], requestId: req.requestId };
}

const routes: RouteDef[] = [
  {
    method: 'post',
    path: '/signup',
    access: 'public',
    before: [signupRateLimiter],
    handler: async (req: Request, res: Response) => {
      const body = parse(signupSchema, req.body);
      const { token, me } = await authService.signup(body, meta(req));
      setAuthCookie(res, token);
      res.status(201).json(me);
    },
  },
  {
    method: 'post',
    path: '/login',
    access: 'public',
    before: [loginRateLimiter],
    handler: async (req, res) => {
      const body = parse(loginSchema, req.body);
      const { token, me } = await authService.login(body, meta(req));
      setAuthCookie(res, token);
      res.json(me);
    },
  },
  {
    // Public so a stale/expired cookie can always be cleared.
    method: 'post',
    path: '/logout',
    access: 'public',
    handler: async (req, res) => {
      await authService.logoutByToken(extractToken(req), meta(req));
      clearAuthCookie(res);
      res.json({ message: 'Logged out successfully' });
    },
  },
  {
    method: 'get',
    path: '/me',
    access: 'authenticated',
    handler: async (req, res) => {
      const ctx = getCtx(req);
      res.json(await authService.buildMe(ctx.userId, ctx.organizationId));
    },
  },
  {
    method: 'post',
    path: '/switch-organization',
    access: 'authenticated',
    handler: async (req, res) => {
      const ctx = getCtx(req);
      const body = parse(switchSchema, req.body);
      const { token, me } = await authService.switchOrganization(ctx, body.organizationId, meta(req));
      setAuthCookie(res, token);
      res.json(me);
    },
  },
  {
    method: 'post',
    path: '/change-password',
    access: 'authenticated',
    before: [passwordRateLimiter],
    handler: async (req, res) => {
      const ctx = getCtx(req);
      const body = parse(changePasswordSchema, req.body);
      await authService.changePassword(ctx, body, meta(req));
      res.json({ message: 'Password changed. Other devices have been logged out.' });
    },
  },
];

export const authRoutes = buildRouter('/api/auth', routes);
