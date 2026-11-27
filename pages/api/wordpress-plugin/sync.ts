import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { tpigErrorResponse } from '../../../backend/services/tpig/governanceService';
import { syncWordPressPluginEvent } from '../../../backend/services/wordpressPluginService';

function bearer(req: NextApiRequest): string {
  const header = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const token = bearer(req) || String(req.body?.access_token || '');
  const { event_type, payload, idempotency_key } = req.body || {};
  if (!token) return res.status(401).json({ error: 'Plugin bearer token is required' });
  if (!event_type) return res.status(400).json({ error: 'event_type is required' });
  // TPIG (Phase B, WS-C): an inbound plugin sync is a USE of the integration; under 'enforce' without the agreement
  // the external sender gets the central 403/503 answer (the service throws before anything is stored).
  let result: Awaited<ReturnType<typeof syncWordPressPluginEvent>>;
  try {
  result = await syncWordPressPluginEvent({
    accessToken: token,
    eventType: String(event_type),
    payload: typeof payload === 'object' && payload !== null ? payload : {},
    idempotencyKey: typeof idempotency_key === 'string' ? idempotency_key : null,
    nonce: typeof req.headers['x-omnivera-nonce'] === 'string' ? req.headers['x-omnivera-nonce'] : null,
    timestamp: typeof req.headers['x-omnivera-timestamp'] === 'string' ? req.headers['x-omnivera-timestamp'] : null,
  });
  } catch (err) {
    const tpig = tpigErrorResponse(err);
    if (tpig) return res.status(tpig.status).json(tpig.body);
    throw err;
  }
  if (!result.accepted) return res.status(401).json({ error: 'Invalid plugin token' });
  return res.status(202).json(result);
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/wordpress-plugin/sync' });
