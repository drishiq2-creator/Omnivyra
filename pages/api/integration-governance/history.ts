import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../../backend/security/TenantGuard';
import { ACK_UNREADABLE, isTenantCompanyAdmin } from '../../../backend/services/compliance/tenantDataAck';
import { buildHistoryView } from '../../../backend/services/tpig/agreementHistoryService';
import { requestedCompanyId, tpigAcceptanceEnabled } from '../../../backend/services/tpig/governanceRouteSupport';


/**
 * TPIG agreement history for the caller's company (Phase B, Workstream F).
 *
 *   GET /api/integration-governance/history?companyId=<uuid>
 *     -> { audience: 'company_admin' | 'member', entries[] }
 *
 * Every general acknowledgement and provider acceptance of THIS company (verified tenant), with status
 * current / superseded / withdrawn. A Company Admin sees every field; any other member gets the status-only
 * projection (no names, no user ids, no document id; the accepted text is never in this route). Decided server side.
 * An unreadable ledger is 503, never an empty history.
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if ((req.method ?? 'GET') !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!tpigAcceptanceEnabled()) return res.status(404).json({ error: 'Not found' });
  const tenant = await requireTenantAccess(req, res, requestedCompanyId(req.query as Record<string, unknown>));
  if (!tenant) return;
  const org = tenant.organizationId;
  try {
    const admin = await isTenantCompanyAdmin(tenant.userId, org);
    if (admin === ACK_UNREADABLE || (admin !== true && admin !== false)) {
      return res.status(503).json({ error: 'INTEGRATION_GOVERNANCE_UNREADABLE', code: 'membership_unknown' });
    }
    const view = await buildHistoryView(org, admin);
    if (view.readable !== true) return res.status(503).json({ error: 'INTEGRATION_GOVERNANCE_UNREADABLE', code: 'ledger_unreadable' });
    return res.status(200).json({ audience: view.audience, entries: view.entries });
  } catch (e) {
    console.error('[integration-governance/history]', { name: e instanceof Error ? e.name : 'error' });
    return res.status(500).json({ error: 'INTEGRATION_GOVERNANCE_FAILED' });
  }
}

export default __createApiRoute(handler, { route: '/api/integration-governance/history' });
