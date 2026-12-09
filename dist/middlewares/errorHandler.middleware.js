"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.errorHandler = errorHandler;
const client_1 = require("@prisma/client");
const zod_1 = require("zod");
const errors_1 = require("../lib/errors");
const logger_1 = require("../utils/logger");
function prismaToHttp(err) {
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
function isCheckViolation(err) {
    const text = `${err?.message ?? ''} ${JSON.stringify(err?.cause ?? '')}`;
    return /check constraint|CheckViolation|23514/i.test(text);
}
function isForeignKeyViolation(err) {
    const text = `${err?.message ?? ''} ${JSON.stringify(err?.cause ?? '')}`;
    return /foreign key constraint|ForeignKeyConstraintViolation|23503/i.test(text);
}
/**
 * Single place that turns errors into responses. Internal details (stack, SQL,
 * Prisma messages) are logged with the request id and never sent to clients.
 * Request bodies are never logged (they contain patient data).
 */
function errorHandler(err, req, res, _next) {
    const requestId = req.requestId;
    let status = 500;
    let body = { error: 'Something went wrong. Please try again.', code: 'INTERNAL' };
    const bodyParserType = err?.type;
    if (err instanceof errors_1.AppError) {
        status = err.status;
        body = { error: err.message, code: err.code, details: err.details };
    }
    else if (err instanceof zod_1.ZodError) {
        status = 400;
        body = { error: err.issues[0]?.message ?? 'Invalid input', code: 'VALIDATION_FAILED' };
    }
    else if (bodyParserType === 'entity.parse.failed') {
        status = 400;
        body = { error: 'Malformed JSON body.', code: 'BAD_JSON' };
    }
    else if (bodyParserType === 'entity.too.large') {
        status = 413;
        body = { error: 'Request body is too large.', code: 'TOO_LARGE' };
    }
    else if (err instanceof client_1.Prisma.PrismaClientKnownRequestError) {
        const mapped = prismaToHttp(err);
        if (mapped)
            ({ status, body } = mapped);
    }
    else if (isCheckViolation(err)) {
        status = 409;
        body = { error: 'This change breaks a data rule.', code: 'CONSTRAINT_VIOLATION' };
    }
    else if (isForeignKeyViolation(err)) {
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
        errName: err?.name,
        errMessage: err?.message,
        errCode: err?.code,
        stack: status >= 500 ? err?.stack : undefined,
    };
    if (err instanceof errors_1.TenantViolationError) {
        logger_1.logger.error('SECURITY: tenant violation blocked', logMeta);
    }
    else if (status >= 500) {
        logger_1.logger.error('Unhandled error', logMeta);
    }
    else {
        logger_1.logger.warn('Request rejected', logMeta);
    }
    if (res.headersSent)
        return;
    res.status(status).json({ ...body, requestId });
}
