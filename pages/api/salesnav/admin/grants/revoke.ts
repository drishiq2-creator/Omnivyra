import { createApiRoute as __createApiRoute } from '../../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { accountAccessGrantRevokeHandler } from '../../../../../backend/apiHandlers/salesNav/accountAccessAdmin';

/** Company Admin: revoke one Sales Navigator account usage grant - see backend/apiHandlers/salesNav/accountAccessAdmin.ts. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  return accountAccessGrantRevokeHandler(req, res);
}

export default __createApiRoute(handler, { route: '/api/salesnav/admin/grants/revoke' });
