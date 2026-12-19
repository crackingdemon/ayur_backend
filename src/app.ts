import express, { type Request, type Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { env } from './config/env';
import { prisma } from './lib/prisma';
import { logger } from './utils/logger';
import { requestId } from './middlewares/requestId.middleware';
import { apiRateLimiter } from './middlewares/rateLimiter.middleware';
import { errorHandler } from './middlewares/errorHandler.middleware';
import { NotFoundError } from './lib/errors';
import { authRoutes } from './routes/auth.routes';
import { facilityRoutes, organizationRoutes } from './routes/facility.routes';
import { userRoutes } from './routes/user.routes';
import { patientRoutes } from './routes/patient.routes';
import { appointmentRoutes } from './routes/appointment.routes';
import { prescriptionRoutes } from './routes/prescription.routes';
import { prescriptionTemplateRoutes } from './routes/prescriptionTemplate.routes';
import { billingRoutes } from './routes/billing.routes';
import { inventoryRoutes } from './routes/inventory.routes';
import { financeRoutes } from './routes/finance.routes';
import { dashboardRoutes } from './routes/dashboard.routes';
import { panchakarmaRoutes } from './routes/panchakarma.routes';
import { bookingRequestRoutes, publicRoutesRouter } from './routes/bookingRequest.routes';
import { auditRoutes } from './routes/audit.routes';
import { onlineBookingRoutes } from './routes/onlineBooking.routes';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.trustProxy);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      // HSTS only makes sense (and is only safe) once the site is served over HTTPS.
      hsts: env.cookieSecure ? { maxAge: 15552000, includeSubDomains: true } : false,
    }),
  );

  app.use(
    cors({
      origin(origin, callback) {
        // Same-origin / server-to-server requests have no Origin header.
        // Disallowed origins get no CORS headers (browser blocks), not a 500.
        callback(null, !origin || env.allowedOrigins.includes(origin));
      },
      credentials: true,
      exposedHeaders: ['X-Request-Id', 'Idempotent-Replayed'],
    }),
  );

  app.use(requestId);
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use('/api', apiRateLimiter);

  app.get('/api/health', async (_req: Request, res: Response) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      res.json({ status: 'ok', database: 'connected' });
    } catch (error) {
      logger.error('Health check: database unreachable', { error: error instanceof Error ? error.message : String(error) });
      res.status(503).json({ status: 'error', database: 'disconnected' });
    }
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/organization', organizationRoutes);
  app.use('/api/facilities', facilityRoutes);
  app.use('/api/users', userRoutes);
  app.use('/api/patients', patientRoutes);
  app.use('/api/appointments', appointmentRoutes);
  app.use('/api/prescriptions', prescriptionRoutes);
  app.use('/api/prescription-templates', prescriptionTemplateRoutes);
  app.use('/api/billing', billingRoutes);
  app.use('/api/inventory', inventoryRoutes);
  app.use('/api/finance', financeRoutes);
  app.use('/api/dashboard', dashboardRoutes);
  app.use('/api/panchakarma', panchakarmaRoutes);
  app.use('/api/booking-requests', bookingRequestRoutes);
  app.use('/api/online-booking', onlineBookingRoutes);
  app.use('/api/public', publicRoutesRouter);
  app.use('/api/audit', auditRoutes);

  app.use('/api', (_req, _res, next) => next(new NotFoundError('Endpoint')));
  app.use(errorHandler);
  return app;
}
