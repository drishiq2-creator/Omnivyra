import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { enforceCompanyAccess, resolveUserContext } from '../../../backend/services/userContextService';
import { getSupabaseUserFromRequest } from '../../../backend/services/supabaseAuthService';
import { EXTENSION_BROWSER_INGESTION_SUSPENDED, refuseSuspendedIngestion } from '../../../backend/services/extensionIngestionSuspension';

function readBody(req: NextApiRequest): Record<string, unknown> {
  return req.method === 'GET'
    ? (req.query as Record<string, unknown>)
    : ((req.body || {}) as Record<string, unknown>);
}

function clampWindowDays(value: unknown): number {
  const parsed = Number(value ?? 7);
  if (!Number.isFinite(parsed)) return 7;
  return Math.min(30, Math.max(1, Math.floor(parsed)));
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ success: false, error: 'Method not allowed' });
  }

  // The Omnivyra Chrome extension fires this endpoint on every Facebook page
  // load, including when the user is not signed in to Omnivyra. Without this
  // guard, resolveUserContext falls back to a dev-only context and the
  // downstream enforceCompanyAccess crashes with a 500. Return 401 cleanly
  // so the extension can no-op instead of spamming the error log.
  const { user: authedUser } = await getSupabaseUserFromRequest(req);
  if (!authedUser?.id) {
    return res.status(401).json({ success: false, error: 'Not authenticated' });
  }

  const user = await resolveUserContext(req);
  const input = readBody(req);
  const organizationId = String(input.organization_id ?? input.organizationId ?? user.defaultCompanyId ?? '').trim();
  if (!organizationId) {
    return res.status(400).json({ success: false, error: 'organization_id required' });
  }

  const access = await enforceCompanyAccess({ req, res, companyId: organizationId });
  if (!access) return;

  const windowDays = clampWindowDays(input.window_days ?? input.windowDays);
  const until = new Date();
  const since = new Date(until.getTime() - windowDays * 24 * 60 * 60 * 1000);
  const platform = typeof input.platform === 'string' && input.platform.trim()
    ? input.platform.trim().toLowerCase()
    : null;

  // P0 (owner, 2026-12-09): this answered success:true with ingestion 'extension_driven' while browser
  // ingestion is suspended (R-3), so it claimed a sync that does not and cannot happen. Nothing is synced
  // here: answer the same explicit refusal as every other suspended browser-collection route. Extension
  // 1.4.1+ no longer calls this route (removed from its allow-list); only legacy 1.4.0 installs reach it.
  if (EXTENSION_BROWSER_INGESTION_SUSPENDED) return refuseSuspendedIngestion(res);

  return res.status(200).json({
    success: true,
    mode: 'sync_recent',
    sync_recent: {
      organization_id: organizationId,
      platform,
      window_days: windowDays,
      since: since.toISOString(),
      until: until.toISOString(),
      ingestion: 'extension_driven',
    },
  });
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/engagement/sync' });
