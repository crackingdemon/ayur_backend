"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.requestId = requestId;
const node_crypto_1 = require("node:crypto");
const logger_1 = require("../utils/logger");
/** Tags each request with an id (echoed as X-Request-Id) and logs one access line. */
function requestId(req, res, next) {
    const incoming = req.headers['x-request-id'];
    req.requestId =
        typeof incoming === 'string' && /^[A-Za-z0-9._-]{8,100}$/.test(incoming) ? incoming : (0, node_crypto_1.randomUUID)();
    res.setHeader('X-Request-Id', req.requestId);
    const started = process.hrtime.bigint();
    res.on('finish', () => {
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        logger_1.logger.info('http', {
            requestId: req.requestId,
            method: req.method,
            path: req.path, // no query string: it can contain patient search terms
            status: res.statusCode,
            ms: Math.round(ms),
            userId: req.ctx?.userId,
            organizationId: req.ctx?.organizationId,
        });
    });
    next();
}
