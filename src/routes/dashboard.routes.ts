import { buildRouter, type RouteDef } from './registry';
import { getCtx } from '../auth/context';
import { getDashboardStats } from '../services/dashboard.service';

const routes: RouteDef[] = [
  {
    method: 'get',
    path: '/stats',
    access: { permission: 'dashboard:read' },
    handler: async (req, res) => {
      res.json(await getDashboardStats(getCtx(req)));
    },
  },
];

export const dashboardRoutes = buildRouter('/api/dashboard', routes);
