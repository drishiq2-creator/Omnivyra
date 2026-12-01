import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../../backend/security/TenantGuard';
import { requestAgreementFromAdmins, TpigRequestRefused } from '../../../backend/services/tpig/acceptanceService';
import { notifyAdminsOfRequest } from '../../../backend/services/tpig/adminRequestNotifier';
import {
  requestedCompanyId, requestRefusalStatus, tpigAcceptanceEnabled,
} from '../../../backend/services/tpig/governanceRouteSupport';

/**
 * TPIG admin routing (Phase B, Workstream F; D-2): any ACTIVE member asks the Company Admins to accept a provider
 * agreement. Every active COMPANY_ADMIN / ADMIN of the company gets an in-app notification.
 *
 *   POST /api/integration-governance/request?companyId=<uuid>   body: { providerKey, note? }
 *     -> 201 { request, created: true, notified } | 200 { request, created: false } (one pending per provider)
 *     404 when TPIG_ACCEPTANCE_ENABLED !== 'true' | 400 | 403 not_a_member | 503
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
    const out = await requestAgreementFromAdmins({
      organizationId: org,
      userId: tenant.userId,
      providerKey: typeof b.providerKey === 'string' ? b.providerKey : '',
      note: typeof b.note === 'string' ? b.note : null,
    }, { notify: notifyAdminsOfRequest(org) });
    const r = out.request;
    return res.status(out.created ? 201 : 200).json({
      request: { id: r.id, providerKey: r.provider_key, status: r.status, requestedAt: r.requested_at },
      created: out.created,
      notified: out.notified,
    });
  } catch (e) {
    if (e instanceof TpigRequestRefused) {
      return res.status(requestRefusalStatus(e.code)).json({ error: 'INTEGRATION_AGREEMENT_REQUEST_REFUSED', code: e.code });
    }
    console.error('[integration-governance/request]', { name: e instanceof Error ? e.name : 'error' });
    return res.status(500).json({ error: 'INTEGRATION_AGREEMENT_REQUEST_FAILED' });
  }
}

export default __createApiRoute(handler, { route: '/api/integration-governance/request' });
