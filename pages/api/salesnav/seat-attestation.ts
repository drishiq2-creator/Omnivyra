import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../../backend/security/TenantGuard';
import { seatAttestationHandler } from '../../../backend/apiHandlers/salesNav/seatAttestationRoutes';

/**
 * 060 (owner D-3 changed 2026-12-04): a Company Admin attests its team's Sales Navigator seats - list / attest / renew /
 * revoke for its OWN company. Two independent server-side checks, both from the session:
 *   1. requireTenantAccess (the platform tenant gate: the caller belongs to companyId) - first, before anything is
 *      read or written;
 *   2. the handler's resolveAllowanceActor (G-2): the caller's role in that company must be COMPANY_ADMIN; it mints
 *      the actor the writes and the audit carry.
 * All logic: backend/apiHandlers/salesNav/seatAttestationRoutes.ts.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  const companyId = typeof req.query?.companyId === 'string' ? req.query.companyId.trim() : '';
  if (!companyId) return res.status(400).json({ error: 'COMPANY_REQUIRED' });
  const access = await requireTenantAccess(req, res, companyId);
  if (!access) return;                                 // 401 / 403 already answered
  return seatAttestationHandler(req, res, { requireTenant: async () => ({ userId: access.userId }) });
}

// W0-1 (Gate A): canonical route pipeline - pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/salesnav/seat-attestation' });
