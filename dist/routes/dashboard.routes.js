"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.dashboardRoutes = void 0;
const registry_1 = require("./registry");
const context_1 = require("../auth/context");
const dashboard_service_1 = require("../services/dashboard.service");
const routes = [
    {
        method: 'get',
        path: '/stats',
        access: { permission: 'dashboard:read' },
        handler: async (req, res) => {
            res.json(await (0, dashboard_service_1.getDashboardStats)((0, context_1.getCtx)(req)));
        },
    },
];
exports.dashboardRoutes = (0, registry_1.buildRouter)('/api/dashboard', routes);
