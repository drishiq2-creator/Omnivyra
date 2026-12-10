import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';

/**
 * GET /api/engagement/integrations
 * Returns connected social platforms for the company.
 * Source of truth is connected accounts only, matching Company Admin's
 * "Connected" state. Configured-but-not-connected platforms stay hidden.
 *
 * UAT-001: also returns `reconnect_platforms` - platforms whose account was parked
 * after the provider rejected its credential - so the Engagement Center shows
 * "reconnect needed" instead of the platform silently disappearing. A failed read
 * answers 503 INTEGRATIONS_UNREADABLE, never an empty (= "nothing connected") list.
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import { setPrivateCache, CACHE_TTL } from '../../../lib/platform/httpCache';
import { enforceCompanyAccess } from '../../../backend/services/userContextService';
import { normalizePlatform } from '../../../utils/platformIcons';
import {
  getPlatformsNeedingReconnectForOrg,
  getPlatformsWithActiveSocialAccountsForOrg,
  getPlatformsWithTokensForOrg,
} from '../../../backend/services/platformTokenService';

/**
 * Normalise and expand derived platforms (Meta -> its family), de-duplicated and sorted.
 *
 * UAT-06 (owner 2026-12-03): Threads is NEVER derived from Instagram (or Meta). A company has Threads only when a
 * social_accounts row with platform 'threads' exists - metaDerivedAccountsService writes one only when Graph returns a
 * threads_account for the Instagram account - and that row reaches this list on its own. Before, every Instagram
 * connection added a Threads tab although no Threads account was ever connected.
 */
function expandPlatforms(raw: string[]): string[] {
  return Array.from(
    new Set(
      raw
        .flatMap((platform) => {
          const normalized = normalizePlatform(platform);
          if (normalized === 'meta') return ['facebook', 'instagram', 'whatsapp'];
          return normalized ? [normalized] : [];
        })
        .filter(Boolean)
    )
  ).sort();
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const organizationId = (req.query.organization_id ?? req.query.organizationId ?? req.query.companyId) as string | undefined;
  const companyId = organizationId?.trim();
  if (!companyId) {
    return res.status(400).json({ error: 'organization_id, organizationId, or companyId is required' });
  }

  try {
    const access = await enforceCompanyAccess({
      req,
      res,
      companyId,
      requireCampaignId: false,
    });
    if (!access) return;

    let tokenPlatforms: string[];
    let activeSocialPlatforms: string[];
    let parkedPlatforms: string[];
    try {
      [tokenPlatforms, activeSocialPlatforms, parkedPlatforms] = await Promise.all([
        getPlatformsWithTokensForOrg(companyId),
        getPlatformsWithActiveSocialAccountsForOrg(companyId),
        getPlatformsNeedingReconnectForOrg(companyId),
      ]);
    } catch (readErr) {
      // A failed read is not "nothing connected": say so, so the page can show an error instead of hiding platforms.
      console.error('[engagement/integrations] platform read failed:', (readErr as Error)?.message);
      return res.status(503).json({ error: 'INTEGRATIONS_UNREADABLE' });
    }

    const platforms = expandPlatforms([...activeSocialPlatforms, ...tokenPlatforms]);
    const connected = new Set(platforms);
    const reconnect_platforms = expandPlatforms(parkedPlatforms).filter((p) => !connected.has(p));

    // OPT-002: P3 private, STANDARD (60 s). TTL-only invalidation — connect/
    // disconnect happen on other URIs; the consumer never refetches after them.
    setPrivateCache(res, CACHE_TTL.STANDARD);
    return res.status(200).json({ platforms, reconnect_platforms });
  } catch (err) {
    console.error('[engagement/integrations]', err);
    return res.status(500).json({
      error: (err as Error)?.message ?? 'Failed to fetch integrations',
    });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/engagement/integrations' });
