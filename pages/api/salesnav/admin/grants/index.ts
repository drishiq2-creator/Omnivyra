import { createApiRoute as __createApiRoute } from '../../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { accountAccessGrantsHandler } from '../../../../../backend/apiHandlers/salesNav/accountAccessAdmin';

/** Company Admin: list (GET) or create (POST) Sales Navigator account usage grants - see backend/apiHandlers/salesNav/accountAccessAdmin.ts. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  return accountAccessGrantsHandler(req, res);
}

export default __createApiRoute(handler, { route: '/api/salesnav/admin/grants' });
