"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ROUTE_REGISTRY = void 0;
exports.buildRouter = buildRouter;
const express_1 = require("express");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const rbac_middleware_1 = require("../middlewares/rbac.middleware");
const idempotency_middleware_1 = require("../middlewares/idempotency.middleware");
exports.ROUTE_REGISTRY = [];
function buildRouter(basePath, defs) {
    const router = (0, express_1.Router)();
    for (const def of defs) {
        const chain = [...(def.before ?? [])];
        if (def.access !== 'public')
            chain.push(auth_middleware_1.requireAuth);
        if (typeof def.access === 'object') {
            chain.push('permission' in def.access ? (0, rbac_middleware_1.requirePermission)(def.access.permission) : (0, rbac_middleware_1.requireAnyPermission)(def.access.anyOf));
        }
        if (def.idempotent)
            chain.push(idempotency_middleware_1.idempotency);
        chain.push(def.handler);
        router[def.method](def.path, ...chain);
        exports.ROUTE_REGISTRY.push({
            method: def.method,
            fullPath: `${basePath}${def.path === '/' ? '' : def.path}`,
            access: def.access,
            idempotent: Boolean(def.idempotent),
        });
    }
    return router;
}
