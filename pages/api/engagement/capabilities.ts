import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';

/**
 * GET /api/engagement/capabilities
 *
 * Returns the current (platform, action) capability matrix so any client
 * can gate its UI without duplicating the map. Static response in this
 * version — no per-org variance yet.
 *
 * Shape:
 *   {
 *     engagement_platforms: string[],  // inbox-surface platforms
 *     publish_platforms:    string[],  // post_create-verified platforms
 *     matrix: {
 *       [platform]: {
 *         reply:       { status, mode?, account_type?, reason? },
 *         like:        { ... },
 *         dm:          { ... },
 *         post_create: { ... }
 *       }
 *     },
 *     // T-10 (E2-B4, 2026-11-29), ADDITIVE: comment-moderation declarations,
 *     // same entry shape as `matrix` (status, executable, reason, reason_code,
 *     // dimensions, blocked_by). Presentation only — every entry is
 *     // non-executable today and no route performs a hide. Kept out of
 *     // `matrix` so its four action keys (the extension contract) do not move.
 *     moderation: { [platform]: { hide: { ... } } }
 *   }
 */

import type { NextApiRequest, NextApiResponse } from 'next';
import {
  ENGAGEMENT_CAPABILITY_MATRIX,
  VERIFIED_ENGAGEMENT_PLATFORMS,
  VERIFIED_PUBLISH_PLATFORMS,
} from '../../../backend/services/engagementCapabilityMap';
import { ENGAGEMENT_MODERATION_DECLARATIONS } from '../../../lib/engagementCapabilities';

function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Cache for 5 minutes; the matrix is static between deploys.
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');
  return res.status(200).json({
    engagement_platforms: [...VERIFIED_ENGAGEMENT_PLATFORMS],
    publish_platforms: [...VERIFIED_PUBLISH_PLATFORMS],
    matrix: ENGAGEMENT_CAPABILITY_MATRIX,
    moderation: ENGAGEMENT_MODERATION_DECLARATIONS,
  });
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/engagement/capabilities' });
