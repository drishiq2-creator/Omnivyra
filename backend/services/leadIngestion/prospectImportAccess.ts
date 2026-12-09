/**
 * THE prospect-import route guard (owner brief 2026-12-07 §2/§15, Agent B) - one reusable check for EVERY import
 * API route, so a direct URL/API call is refused exactly as the wizard is:
 *
 *   1. ENABLE_LEAD_INGESTION (global kill switch; free, before auth, leaks nothing)  -> 404 LEAD_INGESTION_DISABLED
 *   2. company_id from the QUERY, uuid-shaped                                        -> 400
 *   3. membership of THAT company (enforceCompanyAccess, user_company_roles)         -> its own 401/403
 *   4. USER PERMISSION: PROSPECT_INGEST bound to that company (requireCapability)    -> its own 401/403, audited.
 *      Held by COMPANY_ADMIN (role) and SUPER_ADMIN, or by an org-scoped `capability_assignments` grant to an
 *      ordinary user; no content-tier or VIEW_ONLY role holds it.
 *   5. the TENANT gate (prospectImportGate.ts): platform availability, explicit restriction/grant, subscription
 *      entitlement - AFTER authorization, so only an authorised member learns the tenant's state  -> 404
 *
 * Steps 1-5 and their order are exactly what csv/manual/crm/mapping-proposal/mapping-approval already do inline
 * (each still does, unchanged and source-pinned by piTenantScopedIngestionGate / d7ManualCrmImportGate); this module
 * is that sequence once, for every NEW import route (the import-history route) and any route that adopts it.
 * csvGaAcceptanceMatrix.test.ts drives the guard and the existing routes through the same matrix. Response bodies:
 *   - `split`  (csv, manual, crm): a closed ingestion layer keeps LEAD_INGESTION_DISABLED, the rest PROSPECT_IMPORT_DISABLED;
 *   - `folded` (the wizard's mapping routes, history): every closed gate answers PROSPECT_IMPORT_DISABLED.
 * Authentication is never optional: no session -> requireCapability's 401, and nothing downstream runs.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { enforceCompanyAccess } from '../userContextService';
import { requireCapability } from '../../security/requireCapability';
import { PROSPECT_INGEST, type AuthenticatedPrincipal } from '../../../shared/contracts/security';
import { isLeadIngestionEnabled } from './orchestrator';
import { toPublicGateReason } from './publicGateReason';
import {
  prospectImportClosedMessage,
  resolveProspectImportGate,
  type ProspectImportGateDecision,
} from './prospectImportGate';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AuthorizedImportCaller {
  companyId: string;
  principal: AuthenticatedPrincipal;
}

/**
 * Steps 1-4 only. For a route that answers the tenant gate itself (the availability status GET); every other
 * caller uses requireProspectImportAccess. Writes its own response and returns null on any refusal.
 */
export async function authorizeProspectImportCaller(
  req: NextApiRequest,
  res: NextApiResponse,
  options: { reason: string },
): Promise<AuthorizedImportCaller | null> {
  if (!isLeadIngestionEnabled()) {
    res.status(404).json({ error: 'Lead ingestion is not enabled.', code: 'LEAD_INGESTION_DISABLED' });
    return null;
  }
  const companyId = typeof req.query?.company_id === 'string' ? req.query.company_id : null;
  if (!companyId) {
    res.status(400).json({ error: 'company_id is required' });
    return null;
  }
  if (!UUID.test(companyId)) {
    res.status(400).json({ error: 'company_id must be a uuid' });
    return null;
  }
  const access = await enforceCompanyAccess({ req, res, companyId });
  if (!access) return null;
  const guard = await requireCapability(req, res, {
    capability: PROSPECT_INGEST,
    organizationId: companyId,
    reason: options.reason,
  });
  if (guard.ok !== true) return null;
  return { companyId, principal: guard.principal };
}

/** Writes the closed-gate answer in the route's existing contract. */
export function respondProspectImportClosed(
  res: NextApiResponse,
  gate: ProspectImportGateDecision,
  contract: 'split' | 'folded',
): void {
  if (contract === 'split' && gate.reason.startsWith('ingestion:')) {
    res.status(404).json({
      error: 'Lead ingestion is not enabled.',
      code: 'LEAD_INGESTION_DISABLED',
      reason: toPublicGateReason(gate.reason.slice('ingestion:'.length), { route: 'prospectImportAccess' }),
    });
    return;
  }
  res.status(404).json({
    error: prospectImportClosedMessage(gate.reason),
    code: 'PROSPECT_IMPORT_DISABLED',
    reason: toPublicGateReason(gate.reason, { route: 'prospectImportAccess' }),
  });
}

/** Steps 1-5. Returns the authorised caller and the (open) gate, or null after writing the refusal. */
export async function requireProspectImportAccess(
  req: NextApiRequest,
  res: NextApiResponse,
  options: { reason: string; contract: 'split' | 'folded' },
): Promise<(AuthorizedImportCaller & { gate: ProspectImportGateDecision }) | null> {
  const caller = await authorizeProspectImportCaller(req, res, { reason: options.reason });
  if (!caller) return null;
  // ONE argument, always: the PI-LDB schema switch is required here. Only /manual and /crm may skip it (owner
  // decision D3-1, pinned by d7ManualCrmImportGate.test.ts), and they keep their own inline call.
  const gate = await resolveProspectImportGate(caller.companyId);
  if (!gate.allowed) {
    respondProspectImportClosed(res, gate, options.contract);
    return null;
  }
  return { ...caller, gate };
}
