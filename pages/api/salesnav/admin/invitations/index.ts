import { createApiRoute as __createApiRoute } from '../../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { accountAccessInvitationsHandler } from '../../../../../backend/apiHandlers/salesNav/accountAccessAdmin';

/** Company Admin: list (GET) or create (POST) Sales Navigator account invitations - see backend/apiHandlers/salesNav/accountAccessAdmin.ts. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  return accountAccessInvitationsHandler(req, res);
}

export default __createApiRoute(handler, { route: '/api/salesnav/admin/invitations' });
