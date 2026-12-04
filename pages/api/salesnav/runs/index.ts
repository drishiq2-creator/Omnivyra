import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { recentRunsHandler, startRunHandler } from '../../../../backend/apiHandlers/salesNav/uiRoutes';

/**
 * Sales Navigator route contract v0.3 - see backend/apiHandlers/salesNav/uiRoutes.ts. POST starts a run (unchanged);
 * GET (gap (b)) lists THIS user's recent runs in the company, read only.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if ((req.method ?? 'GET').toUpperCase() === 'GET') return recentRunsHandler(req, res);
  return startRunHandler(req, res);
}

export default __createApiRoute(handler, { route: '/api/salesnav/runs' });
