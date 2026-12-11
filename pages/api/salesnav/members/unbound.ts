import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { memberOwnerUnboundHandler } from '../../../../backend/apiHandlers/salesNav/memberOwnerRelease';

/** Company Admin: this company's owned LinkedIn members with no binding left (ids only) - see backend/apiHandlers/salesNav/memberOwnerRelease.ts. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  return memberOwnerUnboundHandler(req, res);
}

export default __createApiRoute(handler, { route: '/api/salesnav/members/unbound' });
