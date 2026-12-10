import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { remoteLoginDisconnectHandler } from '../../../../backend/apiHandlers/salesNav/remoteLoginDisconnect';

/** Disconnect the Sales Navigator server-browser sign-in - see backend/apiHandlers/salesNav/remoteLoginDisconnect.ts. */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  return remoteLoginDisconnectHandler(req, res);
}

export default __createApiRoute(handler, { route: '/api/salesnav/remote-login/disconnect' });
