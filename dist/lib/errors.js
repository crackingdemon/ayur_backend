"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TenantViolationError = exports.UnprocessableError = exports.ConflictError = exports.NotFoundError = exports.ForbiddenError = exports.UnauthorizedError = exports.BadRequestError = exports.AppError = void 0;
/**
 * Typed errors. The central error handler turns these into JSON responses of the
 * form `{ error: <human message>, code?: <machine code>, details?: ... }`.
 * Anything that is not an AppError becomes a generic 500 with no internals.
 */
class AppError extends Error {
    status;
    code;
    details;
    constructor(status, message, code, details) {
        super(message);
        this.status = status;
        this.code = code;
        this.details = details;
        this.name = new.target.name;
    }
}
exports.AppError = AppError;
class BadRequestError extends AppError {
    constructor(message = 'Bad request', code = 'BAD_REQUEST', details) {
        super(400, message, code, details);
    }
}
exports.BadRequestError = BadRequestError;
class UnauthorizedError extends AppError {
    constructor(message = 'Unauthorized', code = 'UNAUTHORIZED') {
        super(401, message, code);
    }
}
exports.UnauthorizedError = UnauthorizedError;
class ForbiddenError extends AppError {
    constructor(message = 'You do not have permission for this action', code = 'FORBIDDEN', details) {
        super(403, message, code, details);
    }
}
exports.ForbiddenError = ForbiddenError;
class NotFoundError extends AppError {
    constructor(what = 'Resource', code = 'NOT_FOUND') {
        super(404, `${what} not found`, code);
    }
}
exports.NotFoundError = NotFoundError;
class ConflictError extends AppError {
    constructor(message, code = 'CONFLICT', details) {
        super(409, message, code, details);
    }
}
exports.ConflictError = ConflictError;
class UnprocessableError extends AppError {
    constructor(message, code = 'UNPROCESSABLE', details) {
        super(422, message, code, details);
    }
}
exports.UnprocessableError = UnprocessableError;
/** Thrown when code tries to read/write outside the caller's clinic. Always a bug. */
class TenantViolationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'TenantViolationError';
    }
}
exports.TenantViolationError = TenantViolationError;
