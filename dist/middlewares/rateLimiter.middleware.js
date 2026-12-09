"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.apiRateLimiter = exports.bookingRequestRateLimiter = exports.publicReadRateLimiter = exports.passwordRateLimiter = exports.signupRateLimiter = exports.loginRateLimiter = void 0;
const express_rate_limit_1 = __importDefault(require("express-rate-limit"));
const env_1 = require("../config/env");
function limiter(windowMs, limit, message, extra = {}) {
    return (0, express_rate_limit_1.default)({
        windowMs,
        limit,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        skip: () => env_1.env.DISABLE_RATE_LIMIT === true,
        message: { error: message, code: 'RATE_LIMITED' },
        ...extra,
    });
}
exports.loginRateLimiter = limiter(15 * 60 * 1000, 10, 'Too many login attempts from this network. Please try again in 15 minutes.');
exports.signupRateLimiter = limiter(60 * 60 * 1000, 5, 'Too many sign-ups from this network. Please try later.');
exports.passwordRateLimiter = limiter(15 * 60 * 1000, 10, 'Too many attempts. Please try again later.');
exports.publicReadRateLimiter = limiter(15 * 60 * 1000, 120, 'Too many requests. Please try again later.');
exports.bookingRequestRateLimiter = limiter(60 * 60 * 1000, 5, 'Too many booking requests from this network. Please call the clinic instead.');
/** Coarse safety net for every API call. */
exports.apiRateLimiter = limiter(60 * 1000, 600, 'Too many requests. Please slow down.');
