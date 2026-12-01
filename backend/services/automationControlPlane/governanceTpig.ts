/**
 * CONTROL PLANE - the TPIG governance step for Sales Navigator engine selection (Workstream D, 2026-11-28).
 *
 * salesNavEngineSelection.ts consumes a `SalesNavGovernance` per engine, AFTER the provider's own gate
 * (salesNavRouteGate: legal switch -> tenant flags -> acknowledgement). This module is that step, built on TPIG's
 * central decision (assertIntegrationAgreement) and TPIG's pure composer (composeSalesNavWithTpig). It adds ONE extra
 * closed-by-default condition and never replaces, reorders or relaxes the provider gate:
 *
 *   allowed  <=>  provider gate allowed === true
 *            AND  TPIG produced a REAL decision for salesnav:linkedin_sales_navigator
 *            AND  that decision is allowed.
 *
 * THE RULES (each is tested in controlPlaneGovernanceTpig.test.ts):
 *  1. The provider gate refusal wins and is reported unchanged (legal_not_cleared stays legal_not_cleared whatever
 *     TPIG says). TPIG is not even consulted while the provider gate is closed - an accepted agreement is never
 *     LinkedIn's permission.
 *  2. TPIG mode 'off' (the default, and any value but 'observe'/'enforce'): assertIntegrationAgreement answers
 *     decision NULL ("not consulted"). There is NO exception to the rule "null is CLOSED": the composer answers
 *     'tpig_agreement:not_evaluated'. Consequence, deliberate: with TPIG off the Control Plane never opens a Sales
 *     Navigator engine. (Existing entry points keep their 'off' = unchanged behaviour; the Control Plane is a NEW
 *     path and starts closed.)
 *  3. TPIG mode 'observe': for existing entry points observe means "log and proceed"; for the Control Plane it does
 *     NOT - the returned decision is composed, so a closed decision refuses ('tpig_agreement:<state>').
 *  4. TPIG mode 'enforce': TpigAgreementRequired -> 'tpig_agreement:<state>'; TpigAgreementUnreadable ->
 *     'tpig_agreement:unreadable'; any other throw -> 'tpig_agreement:unreadable'.
 *  5. A decision for another provider, or an unreadable/missing/shapeless result -> closed.
 *
 * Reads only (TPIG ledger rows through TPIG's own reader); no write, no env change, no switch change.
 */
import {
  assertIntegrationAgreement, TpigAgreementRequired, TpigAgreementUnreadable, type AssertResult, type GovernanceDeps,
} from '../tpig/governanceService';
import { composeSalesNavWithTpig, SALESNAV_TPIG_ENTRY_POINT, SALESNAV_TPIG_PROVIDER_KEY } from '../tpig/salesNavTpigCondition';
import type { SalesNavGateDecision } from '../salesNav/contract';
import type { SalesNavGovernance } from './salesNavEngineSelection';

export interface TpigGovernanceDeps extends GovernanceDeps {
  /** Tests only: the environment TPIG reads its mode from (default process.env). */
  readonly env?: Record<string, string | undefined>;
  readonly log?: (line: Record<string, unknown>) => void;
  /** Tests only: replaces the TPIG assertion itself (to prove a throw / shapeless answer is closed). */
  readonly assert?: typeof assertIntegrationAgreement;
}

const UNREADABLE: SalesNavGateDecision = { allowed: false, reason: 'tpig_agreement:unreadable' };

/** The TPIG adapter the engine selection consumes as `deps.governance`. Never throws. */
export function tpigSalesNavGovernance(deps: TpigGovernanceDeps = {}): SalesNavGovernance {
  return async (ctx, _transport, gate) => {
    // rule 1: the provider gate refusal wins, unchanged, and TPIG is not consulted
    if (!gate || gate.allowed !== true) return { allowed: false, reason: gate?.reason ?? 'legal_not_cleared' };
    let r: AssertResult;
    try {
      r = await (deps.assert ?? assertIntegrationAgreement)(
        { organizationId: ctx?.organizationId, providerKey: SALESNAV_TPIG_PROVIDER_KEY, entryPoint: SALESNAV_TPIG_ENTRY_POINT },
        { catalogue: deps.catalogue, read: deps.read, now: deps.now, env: deps.env, log: deps.log },
      );
    } catch (e) {
      // rule 4 (enforce): a closed decision names its state; unreadable is never "not accepted"
      if (e instanceof TpigAgreementUnreadable) return UNREADABLE;
      if (e instanceof TpigAgreementRequired && e.decision && typeof e.decision.state === 'string') {
        return { allowed: false, reason: `tpig_agreement:${e.decision.state}` };
      }
      return UNREADABLE;
    }
    if (!r || typeof r !== 'object' || !('decision' in r)) return UNREADABLE;
    // rules 2, 3, 5: null (off) -> not_evaluated; observe composes the decision; provider mismatch / closed -> closed
    const out = composeSalesNavWithTpig(gate, r.decision);
    return out.allowed === true ? { allowed: true, reason: out.reason } : { allowed: false, reason: out.reason };
  };
}
