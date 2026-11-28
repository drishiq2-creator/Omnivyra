import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { extractionStatusHandler } from '../../../../backend/apiHandlers/salesNav/controlTowerRoutes';

/** Runtime Control Tower: a run's status + the customer execution view - see backend/apiHandlers/salesNav/controlTowerRoutes.ts. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  return extractionStatusHandler(req, res);
}

export default __createApiRoute(handler, { route: '/api/salesnav/extractions/[id]' });
