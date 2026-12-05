import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireSuperAdminUser } from '../../../backend/services/requestAccessService';
import { seatEvidenceHandler } from '../../../backend/apiHandlers/salesNav/seatEvidenceRoutes';

/**
 * G-4: Super Admin Sales Navigator SEAT EVIDENCE - record / renew / revoke eligibility for (company, member) and list a
 * company's members with their state and expiry; owner 2026-12-04: also set / revoke the COMPANY entitlement. Two independent server-side checks, both from the session:
 *   1. requireSuperAdminUser (the platform gate: canonical identity + an ACTIVE SUPER_ADMIN membership) - first,
 *      before anything is read or written;
 *   2. the handler's resolveAllowanceActor (G-2), which mints the actor the writes and the audit carry.
 * All logic: backend/apiHandlers/salesNav/seatEvidenceRoutes.ts.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const user = await requireSuperAdminUser(req, res);
  if (!user) return;                                   // 401 / 403 already answered
  return seatEvidenceHandler(req, res);
}

// W0-1 (Gate A): canonical route pipeline - pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/super-admin/salesnav-seat-evidence' });
