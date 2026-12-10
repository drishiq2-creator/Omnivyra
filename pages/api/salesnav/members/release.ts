import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { memberOwnerReleaseHandler } from '../../../../backend/apiHandlers/salesNav/memberOwnerRelease';

/** Company Admin: release this company's ownership of an unbound LinkedIn member - see backend/apiHandlers/salesNav/memberOwnerRelease.ts. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  return memberOwnerReleaseHandler(req, res);
}

export default __createApiRoute(handler, { route: '/api/salesnav/members/release' });
