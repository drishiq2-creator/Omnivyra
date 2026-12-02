import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../../backend/security/TenantGuard';
import { supabase } from '../../../backend/db/supabaseClient';
import { recordAuditEvent } from '../../../backend/services/auditEventService';
import { isExtensionProduct } from '../../../backend/services/extensionSessionService';

/**
 * POST /api/extension-sessions/revoke  (EXTENSION-SESSION-REVOCATION-DESIGN.md section 2.4; owner priority 1)
 * Web-session authenticated (NOT an extension token). Body: { organization_id, scope: 'self' | 'user' | 'company',
 * user_id?, product?, reason? }.
 *   - self    : any active member revokes their OWN extension sessions in that company (optionally one product);
 *   - user    : a Company Admin revokes ONE member's sessions in THEIR company;
 *   - company : a Company Admin revokes every extension session of THEIR company (e.g. a suspected leak).
 * Effect: a forward-only watermark (tokens issued before now are refused with 401 SESSION_REVOKED on their next
 * request) + the matching heartbeat rows expire (presence no longer picks them). Re-pairing afterwards works.
 * Audited (audit_events). A platform super-admin cross-tenant bypass is NOT allowed here (tenant operation).
 */
const ADMIN_ROLES = ['COMPANY_ADMIN', 'ADMIN', 'SUPER_ADMIN'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const organizationId = typeof body.organization_id === 'string' ? body.organization_id : '';
  const scope = body.scope;
  const product = body.product === undefined || body.product === null ? null : body.product;
  const reasonText = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 200) : null;
  if (!UUID.test(organizationId) || (scope !== 'self' && scope !== 'user' && scope !== 'company')) {
    return res.status(400).json({ error: 'INVALID_REQUEST' });
  }
  if (product !== null && !isExtensionProduct(product)) return res.status(400).json({ error: 'INVALID_PRODUCT' });

  const tenant = await requireTenantAccess(req, res, organizationId, {
    ...(scope === 'self' ? {} : { requireRoleIn: ADMIN_ROLES }),
    noPlatformBypass: true,
  });
  if (!tenant) return;                                       // 401 / 403 already written

  let targetUserId: string | null;
  if (scope === 'self') targetUserId = tenant.userId;
  else if (scope === 'company') targetUserId = null;
  else {
    targetUserId = typeof body.user_id === 'string' && UUID.test(body.user_id) ? body.user_id : null;
    if (!targetUserId) return res.status(400).json({ error: 'USER_REQUIRED' });
  }
  const reason = reasonText ?? (scope === 'self' ? 'self revoke' : scope === 'user' ? 'admin revoked user sessions' : 'admin revoked company sessions');

  const r = await supabase.rpc('revoke_extension_sessions', {
    p_organization_id: organizationId, p_user_id: targetUserId, p_product: product, p_revoked_by: tenant.userId, p_reason: reason,
  });
  if (r.error || typeof r.data !== 'string') {
    // never claim a revocation that did not land
    return res.status(503).json({ error: 'REVOCATION_UNAVAILABLE', retryable: true });
  }
  try {
    await recordAuditEvent({
      companyId: organizationId, actorUserId: tenant.userId, actorType: 'user', action: 'extension_sessions.revoked',
      resourceType: 'extension_session', resourceId: targetUserId, severity: scope === 'company' ? 'warning' : 'info',
      metadata: { scope, product, revoked_before: r.data, reason },
    });
  } catch (err) {
    // the revocation is in force; a failed audit write is logged loudly, never silently dropped
    console.error('[extension-sessions/revoke] audit write failed', (err as Error)?.message);
  }
  return res.status(200).json({ success: true, scope, revoked_before: r.data });
}

export default __createApiRoute(handler, { route: '/api/extension-sessions/revoke' });
