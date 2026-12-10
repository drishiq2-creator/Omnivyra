import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireAdminRateLimit, requireSuperAdminUser } from '../../../backend/services/requestAccessService';
import { requireCapability } from '../../../backend/security/requireCapability';
import { BILLING_PLAN_MANAGE, type StepUpRequirement } from '../../../shared/contracts/security';
import { prospectImportAccessHandler } from '../../../backend/apiHandlers/superAdmin/prospectImportAccessRoutes';

/**
 * GAP-CSV-01 / A2 (owner 2026-12-09): the Super Admin grants, suspends or clears CSV import for one company.
 *
 * GET (read only) keeps the salesnav-seat-evidence guard: requireSuperAdminUser answers 401/403 before anything else
 * runs, so no database access happens for any other caller.
 *
 * POST is an ENTITLEMENT WRITE (A2 G N3, CT decision 2026-12-10): the canonical capability gate with
 * requireCapability(BILLING_PLAN_MANAGE) - the plan / entitlement management capability, which has a registered
 * passkey step-up policy - plus requirePlatformAuthority (an active canonical platform SUPER_ADMIN; a direct
 * capability grant is not enough) and requireStepUp. SUPER_ADMIN_DASHBOARD_VIEW is deliberately NOT used: it has no
 * step-up policy, so `requireStepUp: true` on it would require nothing. A per-route write rate limit runs first.
 *
 * A2 G2 item 3: the step-up policy is route-specific. It has the same strength as the registered BILLING_PLAN_MANAGE
 * policy (passkey, trusted device, 10 minutes) and its own reason; the shared registry is not changed. A unit test
 * pins the strength to the registry's, so the two cannot drift apart.
 */
const CSV_IMPORT_ACCESS_STEP_UP: StepUpRequirement = {
  capability: BILLING_PLAN_MANAGE,
  maxAgeSeconds: 600,
  phishingResistantOnly: true,
  trustedDeviceRequired: true,
  reason: "Confirm with a passkey on a trusted device to change a company's CSV import access.",
};
async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method === 'GET') {
    const user = await requireSuperAdminUser(req, res);
    if (!user) return; // 401 / 403 already answered
    return prospectImportAccessHandler(req, res, user);
  }
  if (req.method === 'POST') {
    if (!(await requireAdminRateLimit(req, res, 'rl:super-admin:prospect-import-access', 20, 60, { sensitive: true }))) return;
    const guard = await requireCapability(req, res, {
      capability: BILLING_PLAN_MANAGE,
      reason: 'super-admin changes a company CSV import entitlement',
      requirePlatformAuthority: true,
      requireStepUp: true,
      stepUpOverride: CSV_IMPORT_ACCESS_STEP_UP,
    });
    if (guard.ok !== true) return; // 401 / 403 already answered
    return prospectImportAccessHandler(req, res, { id: guard.principal.userId });
  }
  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ error: 'Method not allowed' });
}

// W0-1 (Gate A): canonical route pipeline - pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/super-admin/prospect-import-access' });
