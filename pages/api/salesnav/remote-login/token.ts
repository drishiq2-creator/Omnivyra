import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { remoteLoginTokenHandler } from '../../../../backend/apiHandlers/salesNav/remoteLoginToken';

/** C6: the single-use token for the Sales Navigator server-browser sign-in - see backend/apiHandlers/salesNav/remoteLoginToken.ts. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  return remoteLoginTokenHandler(req, res);
}

export default __createApiRoute(handler, { route: '/api/salesnav/remote-login/token' });
