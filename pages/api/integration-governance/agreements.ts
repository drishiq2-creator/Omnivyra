import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../../backend/security/TenantGuard';
import { ACK_UNREADABLE, isTenantCompanyAdmin } from '../../../backend/services/compliance/tenantDataAck';
import { buildAgreementsView } from '../../../backend/services/tpig/agreementHistoryService';
import { requestedCompanyId, tpigAcceptanceEnabled } from '../../../backend/services/tpig/governanceRouteSupport';

/**
 * TPIG catalogue view for the caller's company (Phase B, Workstream F).
 *
 *   GET /api/integration-governance/agreements?companyId=<uuid>
 *     -> { general, providers[], onboardingPlatforms (selection null = configuration_pending), authorityDeclaration,
 *          viewer: { isCompanyAdmin }, acceptanceEnabled, readable }
 *
 * Any active member. The tenant is bound by requireTenantAccess (session), never a body field. The decisions come from
 * the central governance service; a decision is never an authorisation to connect anything.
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
    const [view, admin] = await Promise.all([buildAgreementsView(org), isTenantCompanyAdmin(tenant.userId, org)]);
    return res.status(200).json({
      ...view,
      viewer: { isCompanyAdmin: admin === ACK_UNREADABLE ? null : admin === true },
      acceptanceEnabled: tpigAcceptanceEnabled(),
    });
  } catch (e) {
    console.error('[integration-governance/agreements]', { name: e instanceof Error ? e.name : 'error' });
    return res.status(500).json({ error: 'INTEGRATION_GOVERNANCE_FAILED' });
  }
}

export default __createApiRoute(handler, { route: '/api/integration-governance/agreements' });
