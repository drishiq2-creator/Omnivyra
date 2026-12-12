import { createApiRoute as __createApiRoute } from '../../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { accountAccessInvitationRevokeHandler } from '../../../../../backend/apiHandlers/salesNav/accountAccessAdmin';

/** Company Admin: revoke an open Sales Navigator account invitation - see backend/apiHandlers/salesNav/accountAccessAdmin.ts. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  return accountAccessInvitationRevokeHandler(req, res);
}

export default __createApiRoute(handler, { route: '/api/salesnav/admin/invitations/revoke' });
