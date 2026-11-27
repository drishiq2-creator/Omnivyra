import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../../backend/security/TenantGuard';
import '../../../backend/services/tpig/tpigWiring';
import { acceptIntegrationAgreement, TpigAcceptRefused } from '../../../backend/services/tpig/acceptanceService';
import { acceptPostCommitHooks } from '../../../backend/services/tpig/postCommitHooks';
import {
  acceptRefusalStatus, requestedCompanyId, tpigAcceptanceEnabled,
} from '../../../backend/services/tpig/governanceRouteSupport';

/**
 * TPIG acceptance (Phase B, Workstream F; D-2).
 *
 *   POST /api/integration-governance/accept?companyId=<uuid>
 *     body: { kind: 'general'|'provider', providerKey?, shownVersion, shownTextSha256, legalCompanyName,
 *             authorityConfirmed: true, acceptedByName, timezone, requestedScopes?, declarations?, idempotencyKey }
 *     -> 201 { consentRecordId, documentId, replayed, agreementId, agreementVersion, postCommit }
 *     404 when TPIG_ACCEPTANCE_ENABLED !== 'true' (owner boundary: no real acceptance outside an opted-in environment)
 *     400 invalid input | 403 not_company_admin | 409 stale / not approved / D-1 unresolved | 503 unknown / write failed
 *
 * The company is the session-verified tenant; the acceptor is the verified user (must be an active COMPANY_ADMIN of
 * THAT company - checked in the service AND again inside the database). Body company/user fields are ignored.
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
  const s = (v: unknown): string => (typeof v === 'string' ? v : '');
  try {
    const out = await acceptIntegrationAgreement({
      organizationId: org,          // from the guard, never the body
      userId: tenant.userId,        // the verified principal
      kind: b.kind === 'general' ? 'general' : b.kind === 'provider' ? 'provider' : (s(b.kind) as never),
      providerKey: typeof b.providerKey === 'string' ? b.providerKey : undefined,
      shownVersion: s(b.shownVersion),
      shownTextSha256: s(b.shownTextSha256),
      legalCompanyName: s(b.legalCompanyName),
      authorityConfirmed: b.authorityConfirmed,
      acceptedByName: s(b.acceptedByName),
      timezone: s(b.timezone),
      requestedScopes: Array.isArray(b.requestedScopes) ? b.requestedScopes.filter((x): x is string => typeof x === 'string') : undefined,
      declarations: b.declarations && typeof b.declarations === 'object' && !Array.isArray(b.declarations)
        ? (b.declarations as Record<string, unknown>) : undefined,
      idempotencyKey: s(b.idempotencyKey),
    }, { afterCommit: acceptPostCommitHooks({ userId: tenant.userId, organizationId: org }) });
    return res.status(out.replayed ? 200 : 201).json({
      consentRecordId: out.consentRecordId, documentId: out.documentId, replayed: out.replayed,
      agreementId: out.agreementId, agreementVersion: out.agreementVersion, postCommit: out.postCommit,
    });
  } catch (e) {
    if (e instanceof TpigAcceptRefused) {
      return res.status(acceptRefusalStatus(e.code)).json({ error: 'INTEGRATION_AGREEMENT_ACCEPT_REFUSED', code: e.code });
    }
    console.error('[integration-governance/accept]', { name: e instanceof Error ? e.name : 'error' });
    return res.status(500).json({ error: 'INTEGRATION_AGREEMENT_ACCEPT_FAILED' });
  }
}

export default __createApiRoute(handler, { route: '/api/integration-governance/accept' });
