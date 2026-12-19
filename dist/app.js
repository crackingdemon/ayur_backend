"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createApp = createApp;
const express_1 = __importDefault(require("express"));
const cors_1 = __importDefault(require("cors"));
const helmet_1 = __importDefault(require("helmet"));
const cookie_parser_1 = __importDefault(require("cookie-parser"));
const env_1 = require("./config/env");
const prisma_1 = require("./lib/prisma");
const logger_1 = require("./utils/logger");
const requestId_middleware_1 = require("./middlewares/requestId.middleware");
const rateLimiter_middleware_1 = require("./middlewares/rateLimiter.middleware");
const errorHandler_middleware_1 = require("./middlewares/errorHandler.middleware");
const errors_1 = require("./lib/errors");
const auth_routes_1 = require("./routes/auth.routes");
const facility_routes_1 = require("./routes/facility.routes");
const user_routes_1 = require("./routes/user.routes");
const patient_routes_1 = require("./routes/patient.routes");
const appointment_routes_1 = require("./routes/appointment.routes");
const prescription_routes_1 = require("./routes/prescription.routes");
const prescriptionTemplate_routes_1 = require("./routes/prescriptionTemplate.routes");
const billing_routes_1 = require("./routes/billing.routes");
const inventory_routes_1 = require("./routes/inventory.routes");
const finance_routes_1 = require("./routes/finance.routes");
const dashboard_routes_1 = require("./routes/dashboard.routes");
const panchakarma_routes_1 = require("./routes/panchakarma.routes");
const bookingRequest_routes_1 = require("./routes/bookingRequest.routes");
const audit_routes_1 = require("./routes/audit.routes");
const onlineBooking_routes_1 = require("./routes/onlineBooking.routes");
function createApp() {
    const app = (0, express_1.default)();
    app.disable('x-powered-by');
    app.set('trust proxy', env_1.env.trustProxy);
    app.use((0, helmet_1.default)({
        crossOriginResourcePolicy: { policy: 'cross-origin' },
        // HSTS only makes sense (and is only safe) once the site is served over HTTPS.
        hsts: env_1.env.cookieSecure ? { maxAge: 15552000, includeSubDomains: true } : false,
    }));
    app.use((0, cors_1.default)({
        origin(origin, callback) {
            // Same-origin / server-to-server requests have no Origin header.
            // Disallowed origins get no CORS headers (browser blocks), not a 500.
            callback(null, !origin || env_1.env.allowedOrigins.includes(origin));
        },
        credentials: true,
        exposedHeaders: ['X-Request-Id', 'Idempotent-Replayed'],
    }));
    app.use(requestId_middleware_1.requestId);
    app.use(express_1.default.json({ limit: '1mb' }));
    app.use((0, cookie_parser_1.default)());
    app.use('/api', rateLimiter_middleware_1.apiRateLimiter);
    app.get('/api/health', async (_req, res) => {
        try {
            await prisma_1.prisma.$queryRaw `SELECT 1`;
            res.json({ status: 'ok', database: 'connected' });
        }
        catch (error) {
            logger_1.logger.error('Health check: database unreachable', { error: error instanceof Error ? error.message : String(error) });
            res.status(503).json({ status: 'error', database: 'disconnected' });
        }
    });
    app.use('/api/auth', auth_routes_1.authRoutes);
    app.use('/api/organization', facility_routes_1.organizationRoutes);
    app.use('/api/facilities', facility_routes_1.facilityRoutes);
    app.use('/api/users', user_routes_1.userRoutes);
    app.use('/api/patients', patient_routes_1.patientRoutes);
    app.use('/api/appointments', appointment_routes_1.appointmentRoutes);
    app.use('/api/prescriptions', prescription_routes_1.prescriptionRoutes);
    app.use('/api/prescription-templates', prescriptionTemplate_routes_1.prescriptionTemplateRoutes);
    app.use('/api/billing', billing_routes_1.billingRoutes);
    app.use('/api/inventory', inventory_routes_1.inventoryRoutes);
    app.use('/api/finance', finance_routes_1.financeRoutes);
    app.use('/api/dashboard', dashboard_routes_1.dashboardRoutes);
    app.use('/api/panchakarma', panchakarma_routes_1.panchakarmaRoutes);
    app.use('/api/booking-requests', bookingRequest_routes_1.bookingRequestRoutes);
    app.use('/api/online-booking', onlineBooking_routes_1.onlineBookingRoutes);
    app.use('/api/public', bookingRequest_routes_1.publicRoutesRouter);
    app.use('/api/audit', audit_routes_1.auditRoutes);
    app.use('/api', (_req, _res, next) => next(new errors_1.NotFoundError('Endpoint')));
    app.use(errorHandler_middleware_1.errorHandler);
    return app;
}
