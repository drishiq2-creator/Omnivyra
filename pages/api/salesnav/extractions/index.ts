import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { submitExtractionHandler } from '../../../../backend/apiHandlers/salesNav/controlTowerRoutes';

/** Runtime Control Tower: submit a Sales Navigator URL; the Control Tower picks the engine - see backend/apiHandlers/salesNav/controlTowerRoutes.ts. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  return submitExtractionHandler(req, res);
}

export default __createApiRoute(handler, { route: '/api/salesnav/extractions' });
