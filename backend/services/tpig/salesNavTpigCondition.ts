/**
 * TPIG Phase B, Workstream C - the Sales Navigator composition (PURE; no reads, no env).
 *
 * The Sales Navigator legal stop is owned by backend/services/salesNav/gate.ts (salesNavRouteGate: legal switch ->
 * tenant flags -> LinkedIn-restriction acknowledgement). TPIG adds ONE EXTRA condition after it and never replaces,
 * reorders or relaxes any of them:
 *
 *   allowed  <=>  salesNavRouteGate(...).allowed === true  AND  the TPIG decision for
 *                 salesnav:linkedin_sales_navigator is allowed.
 *
 * - The Sales Navigator refusal is ALWAYS reported first: while SALESNAV_<T>_LEGAL_CLEARED is not exactly 'true' the
 *   answer stays `legal_not_cleared`, whatever the TPIG decision says (an accepted TPIG agreement is NOT LinkedIn's
 *   permission and never opens anything on its own).
 * - A missing TPIG decision (null/undefined: TPIG not consulted) is CLOSED, never "allowed by default".
 *
 * WIRING (corrected 2026-12-05, SN agreement gap A-4): this composer is NOT called from salesNav/gate.ts (the
 * route gate stays the round-30 legal stop, unchanged). It IS live through THE execution governance:
 * automationControlPlane/governanceTpig.ts (tpigSalesNavGovernance) -> executionGovernance.salesNavProductionGovernance,
 * evaluated at submission and at every execution step (lease claim/renew, /next, /pages, resume, worker dispatch).
 * So a withdrawn, superseded or missing provider agreement CLOSES Sales Navigator execution; with TPIG mode 'off' the
 * answer is 'tpig_agreement:not_evaluated', which is also closed.
 */
import type { TpigDecision } from './governanceService';

export const SALESNAV_TPIG_PROVIDER_KEY = 'salesnav:linkedin_sales_navigator' as const;
export const SALESNAV_TPIG_ENTRY_POINT = 'salesnav:gate' as const;

export interface SalesNavGateResultLike { readonly allowed: boolean; readonly reason: string }

export function composeSalesNavWithTpig(
  salesNavGateResult: SalesNavGateResultLike,
  tpigDecision: TpigDecision | null | undefined,
): { allowed: boolean; reason: string } {
  // 1. The Sales Navigator gate's own refusal wins, unchanged (legal_not_cleared first, then flags, then ack).
  if (!salesNavGateResult || salesNavGateResult.allowed !== true) {
    return { allowed: false, reason: salesNavGateResult?.reason ?? 'legal_not_cleared' };
  }
  // 2. Only then the TPIG provider agreement, which must be a real, allowed decision for THIS provider.
  if (!tpigDecision) return { allowed: false, reason: 'tpig_agreement:not_evaluated' };
  if (tpigDecision.providerKey !== SALESNAV_TPIG_PROVIDER_KEY) return { allowed: false, reason: 'tpig_agreement:provider_mismatch' };
  if (tpigDecision.allowed !== true) return { allowed: false, reason: `tpig_agreement:${tpigDecision.state}` };
  return { allowed: true, reason: salesNavGateResult.reason };
}
