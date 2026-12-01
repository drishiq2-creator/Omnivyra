import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../../backend/security/TenantGuard';
import '../../../backend/services/tpig/tpigWiring';
import { TpigAcceptRefused, withdrawIntegrationAgreement } from '../../../backend/services/tpig/acceptanceService';
import { withdrawPostCommitHooks } from '../../../backend/services/tpig/postCommitHooks';
import {
  acceptRefusalStatus, requestedCompanyId, tpigAcceptanceEnabled,
} from '../../../backend/services/tpig/governanceRouteSupport';

/**
 * TPIG withdrawal (Phase B, Workstream F): a Company Admin withdraws THIS company's acceptance. The ledger keeps the
 * row (one-way revoked_at); the document is never touched.
 *
 *   POST /api/integration-governance/withdraw?companyId=<uuid>   body: { consentRecordId }
 *     -> 200 { outcome: 'withdrawn', postCommit }
 *     404 when TPIG_ACCEPTANCE_ENABLED !== 'true', or the id is not a live TPIG acceptance of THIS company
 *         (another company's id answers exactly like a missing one)
 *     400 malformed id | 403 not_company_admin | 503
 */
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if ((req.method ?? 'GET') !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!tpigAcceptanceEnabled()) return res.status(404).json({ error: 'Not found' });
  const tenant = await requireTenantAccess(req, res, requestedCompanyId(req.query as Record<string, unknown>));
  if (!tenant) return;
  const org = tenant.organizationId;
  const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  try {
    const out = await withdrawIntegrationAgreement(
      { organizationId: org, userId: tenant.userId, consentRecordId: typeof b.consentRecordId === 'string' ? b.consentRecordId : '' },
      { afterCommit: withdrawPostCommitHooks({ userId: tenant.userId, organizationId: org }) },
    );
    if (out.outcome !== 'withdrawn') return res.status(404).json({ error: 'Not found', code: 'not_found_or_already_withdrawn' });
    return res.status(200).json({ outcome: out.outcome, postCommit: out.postCommit });
  } catch (e) {
    if (e instanceof TpigAcceptRefused) {
      const status = e.code === 'agreement_unavailable' ? 400 : acceptRefusalStatus(e.code);
      return res.status(status).json({ error: 'INTEGRATION_AGREEMENT_WITHDRAW_REFUSED', code: e.code });
    }
    console.error('[integration-governance/withdraw]', { name: e instanceof Error ? e.name : 'error' });
    return res.status(500).json({ error: 'INTEGRATION_AGREEMENT_WITHDRAW_FAILED' });
  }
}

export default __createApiRoute(handler, { route: '/api/integration-governance/withdraw' });
