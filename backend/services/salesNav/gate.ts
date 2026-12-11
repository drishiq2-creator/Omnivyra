/**
 * salesNavRouteGate - the ONE gate every Sales Navigator route passes before it reads anything (contract v2.2;
 * extension a9, RPA 89, API vendors c6). Default OFF. Allowed only when ALL hold, and it FAILS CLOSED on any lookup
 * error:
 *   1. LEGAL CLEARANCE for the transport (owner, after the per-transport legal review - PL-170): the platform switch
 *      SALESNAV_<TRANSPORT>_LEGAL_CLEARED === 'true' (strict; anything else is OFF);
 *   2. the company's `salesnav_extraction` flag AND its `salesnav_transport_<transport>` flag (featureFlagService; no
 *      row = OFF), flipped per company by the owner;
 *   3. the SALES NAVIGATOR AGREEMENT in the catalogue is APPROVED (SN switch-on P2, CT D1 2026-12-11; it replaces the
 *      retired LinkedIn-restriction notice, whose wording is now the agreement's own section): a draft / placeholder
 *      never passes - reason notice_not_final (same code, new source); a catalogue that cannot be read ->
 *      tpig_agreement:unreadable;
 *   4. the company's acceptance of that agreement: decideIntegrationAgreement for salesnav:linkedin_sales_navigator is
 *      allowed - else tpig_agreement:<state> (required / withdrawn / superseded / text_changed / ... / unreadable). DECIDE,
 *      not assert: SN is closed until accepted in EVERY TPIG mode, independent of TPIG_ENFORCED_CATEGORIES. One
 *      acceptance is company-wide (every transport). A read failure is never "not accepted" (unreadable).
 *   The retired restriction acknowledgement (restrictionAck / 073 rows) is no longer read here: its rows are untouched.
 * The order is fixed so the first closed condition names itself in `reason`.
 */
import { evaluateFeatureFlag } from '../featureFlagService';
import { salesNavAgreementGateClass, type SalesNavCallerContext, type SalesNavGateDecision, type SalesNavTransport } from './contract';
import { type AgreementCatalogue, getAgreementCatalogue, resolveAgreement, resolveProvider } from '../tpig/agreementCatalogue';
import { decideIntegrationAgreement, type GovernanceDeps, type TpigDecision } from '../tpig/governanceService';
import { SALESNAV_TPIG_ENTRY_POINT, SALESNAV_TPIG_PROVIDER_KEY } from '../tpig/salesNavTpigCondition';

export const SALESNAV_EXTRACTION_FLAG = 'salesnav_extraction';
export const salesNavTransportFlag = (t: SalesNavTransport): string => `salesnav_transport_${t}`;
export const salesNavLegalSwitch = (t: SalesNavTransport): string => `SALESNAV_${t.toUpperCase()}_LEGAL_CLEARED`;

/**
 * Round 30 / P0-1: the LEGAL switch alone, for the routes that must stop under the legal stop but cannot take the
 * whole gate (/ack records the acknowledgement the gate requires; /bind precedes it). STRICT and FAIL-CLOSED: only the
 * exact string 'true' clears; false, unset, '', 'TRUE', ' true', '1' - and an environment that cannot be read - do not.
 */
export function salesNavLegalCleared(
  transport: SalesNavTransport, env: Record<string, string | undefined> = process.env,
): boolean {
  try {
    return env[salesNavLegalSwitch(transport)] === 'true';
  } catch {
    return false;
  }
}

/**
 * The ONE body a route answers while the legal switch is closed. It names the closed condition and nothing else:
 * no run, binding, member, acknowledgement or tenant state, so a refused caller learns nothing about the company.
 */
export const SALESNAV_LEGAL_STOP_BODY = Object.freeze({ error: 'GATE_CLOSED', reason: 'legal_not_cleared' });

export interface SalesNavGateDeps {
  readonly env?: Record<string, string | undefined>;
  readonly evaluate?: typeof evaluateFeatureFlag;
  /** Tests only: the agreement catalogue (default: the repository catalogue). */
  readonly catalogue?: AgreementCatalogue;
  /** Tests only: the TPIG ledger read handed to decide (default: the real ledger). */
  readonly read?: GovernanceDeps['read'];
  /** Tests only: replaces the decision itself (to prove a throw / shapeless answer is closed). */
  readonly decide?: typeof decideIntegrationAgreement;
}

const UNREADABLE: SalesNavGateDecision = Object.freeze({ allowed: false, reason: 'tpig_agreement:unreadable' });
/** G S2: the only decision states that open Sales Navigator (transition_grace is allowed but never opens SN). */
const OPENING_STATES: ReadonlySet<string> = new Set(['current', 'current_immaterial_update']);

export async function salesNavRouteGate(
  ctx: SalesNavCallerContext, transport: SalesNavTransport, deps: SalesNavGateDeps = {},
): Promise<SalesNavGateDecision> {
  if (!salesNavLegalCleared(transport, deps.env ?? process.env)) return { allowed: false, reason: 'legal_not_cleared' };

  const evaluate = deps.evaluate ?? evaluateFeatureFlag;
  for (const flagKey of [SALESNAV_EXTRACTION_FLAG, salesNavTransportFlag(transport)]) {
    try {
      const r = await evaluate({ organizationId: ctx.organizationId, flagKey, cohortKey: null });
      if (!r.enabled) return { allowed: false, reason: `tenant_flag_off:${flagKey}` };
    } catch {
      return { allowed: false, reason: `flag_unreadable:${flagKey}` };
    }
  }

  return salesNavAgreementDecision(ctx.organizationId, deps);
}

/**
 * Steps 3-4 of the route gate, alone: the company's Sales Navigator AGREEMENT decision. SN P2-B3 (CT decision E,
 * 2026-12-11): THE one decision every caller uses - the route gate above, Company Admin invitation create, the admin's
 * own /bind and the invited member's /bind (redeem). Never throws (a failure is tpig_agreement:unreadable).
 */
export async function salesNavAgreementDecision(
  organizationId: string, deps: Pick<SalesNavGateDeps, 'catalogue' | 'read' | 'decide'> = {},
): Promise<SalesNavGateDecision> {
  // 3. the SN agreement's STATUS first (CT ruling 2026-12-04, kept): a draft / placeholder text can never be relied on.
  let catalogue: AgreementCatalogue;
  let approved: boolean;
  try {
    catalogue = deps.catalogue ?? getAgreementCatalogue();
    const provider = resolveProvider(catalogue, SALESNAV_TPIG_PROVIDER_KEY);
    const agreement = provider ? resolveAgreement(catalogue, provider.agreementId) : null;
    // G S1 (P2c1 review): an APPROVED status on a PLACEHOLDER text is still not relied on
    approved = !!agreement && agreement.status === 'approved' && agreement.placeholder !== true;
  } catch {
    return UNREADABLE;
  }
  if (!approved) return { allowed: false, reason: 'notice_not_final' };

  // 4. the company's acceptance, decided (never asserted: the TPIG mode does not open or close Sales Navigator here).
  let d: TpigDecision | null | undefined;
  try {
    d = await (deps.decide ?? decideIntegrationAgreement)(
      { organizationId, providerKey: SALESNAV_TPIG_PROVIDER_KEY, entryPoint: SALESNAV_TPIG_ENTRY_POINT },
      { catalogue, ...(deps.read ? { read: deps.read } : {}) },
    );
  } catch {
    return UNREADABLE;
  }
  if (!d || typeof d !== 'object' || typeof d.state !== 'string' || !d.state) return UNREADABLE;
  // G N4: decide answers tenant_unresolved / provider_unresolved with providerKey null - name that state; a decision
  // that DOES name a provider must name this one.
  if (d.providerKey !== null && d.providerKey !== undefined && d.providerKey !== SALESNAV_TPIG_PROVIDER_KEY) {
    return { allowed: false, reason: 'tpig_agreement:provider_mismatch' };
  }
  if (d.allowed !== true) return { allowed: false, reason: `tpig_agreement:${d.state}` };
  // G S2: allowed:true alone never opens SN. Only a CURRENT acceptance (current / current_immaterial_update) of THIS
  // provider that rests on a consent record does; transition_grace (allowed, and built without a record of its own)
  // never opens Sales Navigator (the SN agreement has immediateSuspension - no grace).
  if (!OPENING_STATES.has(d.state)) return { allowed: false, reason: `tpig_agreement:${d.state}` };
  if (d.providerKey !== SALESNAV_TPIG_PROVIDER_KEY) return { allowed: false, reason: 'tpig_agreement:provider_mismatch' };
  if (typeof d.consentRecordId !== 'string' || !d.consentRecordId.trim()) return UNREADABLE;   // an acceptance we cannot point at
  return { allowed: true, reason: 'cleared' };
}

/**
 * SN P2-B3: what an agreement decision means for ADDING an account (invitation create / bind / redeem):
 *   accepted    - allowed and cleared;
 *   required    - not accepted, withdrawn, or a newer version / text awaits acceptance (contract class not_accepted /
 *                 changed): a Company Admin can accept it;
 *   unavailable - no approved, final SN agreement (notice_not_final), or a refusal the company cannot cure
 *                 (provider unresolved / mismatch, ...): never "accept";
 *   unreadable  - the decision could not be read, was malformed, or threw: never "accept", never a write.
 */
export type SalesNavAgreementOutcome = 'accepted' | 'required' | 'unavailable' | 'unreadable';
export async function salesNavAgreementOutcome(
  organizationId: string, agreement: (org: string) => Promise<SalesNavGateDecision> = (org) => salesNavAgreementDecision(org),
): Promise<SalesNavAgreementOutcome> {
  let d: unknown;
  try { d = await agreement(organizationId); } catch { return 'unreadable'; }
  const x = (d && typeof d === 'object' ? d : null) as { allowed?: unknown; reason?: unknown } | null;
  if (!x || typeof x.reason !== 'string') return 'unreadable';
  if (x.allowed === true) return x.reason === 'cleared' ? 'accepted' : 'unreadable';
  const cls = salesNavAgreementGateClass(x.reason);
  if (cls === 'unreadable') return 'unreadable';
  if (cls === 'not_accepted' || cls === 'changed') return 'required';
  return 'unavailable';
}
