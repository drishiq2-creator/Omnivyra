import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../../backend/security/TenantGuard';
import '../../../backend/services/tpig/tpigWiring';
import { ACK_UNREADABLE, isTenantCompanyAdmin } from '../../../backend/services/compliance/tenantDataAck';
import { getAgreementDocument, LEDGER_UNREADABLE } from '../../../backend/services/tpig/integrationAgreementLedger';
import { verifyAgreementFingerprint } from '../../../backend/services/tpig/agreementCatalogue';
import { documentRecordView } from '../../../backend/services/tpig/agreementHistoryService';
import { getSignedDocumentUrlProvider } from '../../../backend/services/tpig/documentUrlProvider';
import { requestedCompanyId, tpigAcceptanceEnabled, UUID_RE } from '../../../backend/services/tpig/governanceRouteSupport';


/**
 * TPIG accepted-agreement document (Phase B, Workstream F). COMPANY ADMIN ONLY.
 *
 *   GET /api/integration-governance/document?companyId=<uuid>&documentId=<uuid>
 *     -> 200 { document: { acceptedText, textSha256, fingerprintVerified, signer, legal name, ... }, pdf: {url,...}|null }
 *     403 not a Company Admin | 404 no such document IN THIS COMPANY (a foreign or malformed id answers exactly like a
 *     missing one) | 503 unreadable
 *
 * The PDF link comes from the registered signed-URL provider (another workstream); until it is registered the text
 * record is returned with pdf: null. The provider is called only after the tenant and admin checks.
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
    if (!admin) return res.status(403).json({ error: 'INTEGRATION_GOVERNANCE_FORBIDDEN', code: 'not_company_admin' });

    const id = typeof req.query?.documentId === 'string' ? req.query.documentId : '';
    if (!UUID_RE.test(id)) return res.status(404).json({ error: 'Not found' });
    const doc = await getAgreementDocument(org, id);
    if (doc === LEDGER_UNREADABLE) return res.status(503).json({ error: 'INTEGRATION_GOVERNANCE_UNREADABLE', code: 'ledger_unreadable' });
    if (!doc || doc.organization_id !== org) return res.status(404).json({ error: 'Not found' });

    let pdf: { url: string; expiresInSeconds: number | null } | null = null;
    let pdfStatus: 'available' | 'not_rendered' | 'unavailable' | 'not_configured' = 'not_rendered';
    const sign = getSignedDocumentUrlProvider();
    if (!(doc.storage_path && doc.rendered_at)) {
      pdfStatus = 'not_rendered';
    } else if (!sign) {
      pdfStatus = 'not_configured';
    } else {
      try {
        const s = await sign(org, doc.id);
        const url = typeof s === 'string' ? s : s && typeof s.url === 'string' ? s.url : null;
        if (url) {
          pdf = { url, expiresInSeconds: typeof s === 'object' && s && typeof s.expiresInSeconds === 'number' ? s.expiresInSeconds : null };
          pdfStatus = 'available';
        } else {
          pdfStatus = 'unavailable';
        }
      } catch {
        pdfStatus = 'unavailable';
      }
    }
    return res.status(200).json({ document: documentRecordView(doc, verifyAgreementFingerprint), pdf, pdfStatus });
  } catch (e) {
    console.error('[integration-governance/document]', { name: e instanceof Error ? e.name : 'error' });
    return res.status(500).json({ error: 'INTEGRATION_GOVERNANCE_FAILED' });
  }
}

export default __createApiRoute(handler, { route: '/api/integration-governance/document' });
