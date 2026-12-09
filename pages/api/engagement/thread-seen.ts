import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';

/**
 * POST /api/engagement/thread-seen - the company-wide "seen" record for the /engagement queues
 * (owner queue rules 2026-12-07; rules in lib/engagement/queueRules.ts, storage in engagementThreadSeenService).
 *
 * Body: { organization_id, record: boolean, threads: [{ thread_id, seen_key, kind: 'message' | 'reaction' }] }
 * Answer: { available, seen: [{ thread_id, seen_key, first_seen_at }], is_admin, recorded, record_error }
 *   - is_admin on every answer (threads may be empty: a role-only read);
 *   - read for any member of the company (enforceCompanyAccess);
 *   - record:true writes first-seen rows ONLY for an active COMPANY_ADMIN, only for this company's threads;
 *   - available:false (table absent / read error) = "nothing is seen": the client shows every thread.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { enforceCompanyAccess, resolveUserContext } from '../../../backend/services/userContextService';
import {
  isCompanyAdmin,
  parseSeenRequest,
  readThreadSeen,
  recordThreadSeen,
} from '../../../backend/services/engagementThreadSeenService';

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Authentication is answered FIRST (AUTH-CTX-001 shape): a caller with no session gets 401 whatever the body, never
  // a 400 that describes the body to someone who may not call this route at all. The tenant check needs the body's
  // organization_id, so it stays after validation (enforceCompanyAccess below).
  const caller = await resolveUserContext(req);
  if (caller.authenticated === false) {
    return res.status(401).json({
      error: 'Authentication required. Please sign in again.',
      code: 'UNAUTHENTICATED',
      reason: caller.authError ?? 'INVALID_AUTH',
    });
  }

  const parsed = parseSeenRequest(req.body);
  if (parsed.ok !== true) return res.status(400).json({ error: (parsed as { error: string }).error });

  const access = await enforceCompanyAccess({ req, res, companyId: parsed.organizationId, requireCampaignId: false });
  if (!access) return;

  const read = await readThreadSeen(parsed.organizationId, parsed.items);

  // Owner 2026-12-07: every answer says whether the caller is an active COMPANY_ADMIN of the company - the same
  // resolution that gates recording also gates the admin-only LinkedIn extension dot on /engagement.
  const isAdmin = await isCompanyAdmin(access.userId, parsed.organizationId);
  let recorded = 0;
  let recordError = false;
  let rejected = 0;
  // Recording needs a working read (to know what is already seen); a failed read records nothing.
  if (parsed.record && read.available && parsed.items.length > 0) {
    if (isAdmin) {
      const outcome = await recordThreadSeen({
        organizationId: parsed.organizationId,
        userId: access.userId,
        items: parsed.items,
        alreadySeen: read.rows,
      });
      recorded = outcome.recorded;
      recordError = outcome.error;
      rejected = outcome.rejected;
    }
  }

  return res.status(200).json({
    available: read.available,
    seen: read.rows,
    is_admin: isAdmin,
    recorded,
    record_error: recordError,
    // G N-3: keys refused because they are not the thread's real latest message (stale or forged)
    rejected,
  });
}

// W0-1 (Gate A): canonical route pipeline - pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/engagement/thread-seen' });
