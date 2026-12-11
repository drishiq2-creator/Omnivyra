/**
 * Sales Navigator INTEGRATION READINESS (owner 2026-12-01: "display the actual integration readiness status; do not
 * represent an unavailable capability as operational").
 *
 * PURE and READ-ONLY: it composes what the server already knows WITHOUT a new database read and without changing any
 * switch - the legal switches (gate.ts), the managed-browser login block (rpaLoginBlock.ts, owner decision #17), the
 * TPIG mode and the repository's provider-agreement status (TPIG catalogue), and the extension route gate the setup
 * route has just evaluated.
 *
 * It NEVER says an engine is available. An engine is either 'unavailable' (with every reason this module can prove)
 * or 'decided_at_submission' (no blocker is known here; the Runtime Control Tower decides when a list is submitted,
 * after the per-company agreement, flags, worker and session reads this module deliberately does not make).
 */
import { SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED } from '../rpaWorker/rpaLoginBlock';
import { getAgreementCatalogue, resolveAgreement, resolveProvider } from '../tpig/agreementCatalogue';
// review M-4: the TPIG mode is used for the governance_off reason only; it is internal posture, never sent to tenants
import { tpigEnforcementModeFor } from '../tpig/governanceService';
import { SALESNAV_TPIG_PROVIDER_KEY } from '../tpig/salesNavTpigCondition';
import { salesNavAgreementGateClass, type SalesNavGateDecision } from './contract';
import { salesNavLegalCleared } from './gate';

/** Closed set: the UI maps each to fixed words. */
export type SalesNavReadinessReason =
  | 'legal_not_cleared'              // SALESNAV_<T>_LEGAL_CLEARED is not exactly 'true'
  | 'tenant_flag_off'                // the company's Sales Navigator flags are off
  | 'notice_not_accepted'            // the LinkedIn notice is not accepted at its current version
  | 'notice_not_final'               // the notice itself is a placeholder / draft: the server gate refuses (CT ruling)
  | 'gate_not_checked'               // the route gate could not be read (never "allowed")
  | 'governance_off'                 // TPIG mode is off: the Control Tower never opens an engine
  | 'provider_agreement_draft'       // the Sales Navigator integration agreement is a draft (cannot be accepted)
  | 'provider_agreement_unavailable' // no agreement text is registered / the catalogue could not be read
  | 'browser_login_disabled';        // managed-browser (Playwright) logins are hard-disabled (decision #17)

export interface SalesNavEngineReadiness {
  readonly status: 'unavailable' | 'decided_at_submission';
  readonly reasons: readonly SalesNavReadinessReason[];
}

export interface SalesNavReadiness {
  /** Has Omnivyra authorised Sales Navigator use per route (the legal switches)? */
  readonly providerAuthorisation: { readonly extension: boolean; readonly playwright: boolean };
  readonly customerAgreement: {
    /**
     * P2 (CT D1 + G C2): this company's acceptance of the SN agreement, as the extension route gate decided it (gate.ts
     * step 4) - 'not_evaluated' when the gate closed BEFORE the agreement step (legal switch / flags / a draft text);
     * 'unreadable' is "couldn't check", never "not accepted". (Was the retired LinkedIn notice acknowledgement.)
     */
    readonly acceptance: SalesNavAgreementAcceptance;
    /** The TPIG Sales Navigator integration agreement text, as registered in the repository. */
    readonly providerAgreement: 'approved' | 'draft' | 'unavailable';
  };
  readonly engines: { readonly chrome: SalesNavEngineReadiness; readonly playwright: SalesNavEngineReadiness };
}

export interface SalesNavReadinessInput {
  /** The extension route gate (salesNavRouteGate for transport 'extension'), or null when it was not evaluated. */
  readonly extensionGate: SalesNavGateDecision | null;
}

/**
 * accepted / not_accepted (accept or accept again) / unreadable ("couldn't check") / unavailable (G N-a: a DECIDED refusal
 * that is Omnivyra's - provider_mismatch, draft_agreement, agreement_unavailable, tenant / provider unresolved,
 * not_evaluated) / not_evaluated (the gate closed BEFORE the agreement step, or was not evaluated for this transport).
 */
export type SalesNavAgreementAcceptance = 'accepted' | 'not_accepted' | 'unreadable' | 'unavailable' | 'not_evaluated';
/** P2: the company's SN agreement acceptance as the gate decided it (one classifier: contract.salesNavAgreementGateClass). */
export function agreementAcceptanceFromGate(gate: SalesNavGateDecision | null): SalesNavAgreementAcceptance {
  if (!gate) return 'not_evaluated';            // G N-b: no gate for this transport (rpa /setup) - not a read failure
  if (gate.allowed === true) return 'accepted';
  const c = salesNavAgreementGateClass(String(gate.reason ?? ''));
  if (c === 'not_accepted' || c === 'changed') return 'not_accepted';
  if (c === 'unreadable') return 'unreadable';
  if (c === 'unavailable') return 'unavailable';  // G N-a: decided, and Omnivyra's - never "earlier steps"
  return 'not_evaluated';                         // the gate closed before step 4 (legal / flags / notice_not_final)
}

export interface SalesNavReadinessDeps {
  readonly env?: Record<string, string | undefined>;
  readonly rpaLoginDisabled?: boolean;
  /** Tests only: the provider agreement status (default: the repository catalogue). */
  readonly providerAgreement?: () => 'approved' | 'draft' | 'unavailable';
}

export function salesNavProviderAgreementStatus(): 'approved' | 'draft' | 'unavailable' {
  try {
    const c = getAgreementCatalogue();
    const p = resolveProvider(c, SALESNAV_TPIG_PROVIDER_KEY);
    const a = p ? resolveAgreement(c, p.agreementId) : null;
    if (!a) return 'unavailable';
    return a.status === 'approved' && a.placeholder !== true ? 'approved' : 'draft';   // round 32: a placeholder is never approved
  } catch {
    return 'unavailable';                              // a catalogue that cannot be read is never "approved"
  }
}

function gateReasons(gate: SalesNavGateDecision | null): SalesNavReadinessReason[] {
  if (!gate) return ['gate_not_checked'];
  if (gate.allowed === true) return [];
  const r = String(gate.reason ?? '');
  if (r === 'legal_not_cleared') return ['legal_not_cleared'];
  if (r.startsWith('tenant_flag_off')) return ['tenant_flag_off'];
  if (r === 'notice_not_final') return ['notice_not_final'];
  // P2 (CT D1): the SN agreement - accepting it (again) is the customer's action; unreadable / Omnivyra's -> not checked
  const agreement = salesNavAgreementGateClass(r);
  if (agreement === 'not_accepted' || agreement === 'changed') return ['notice_not_accepted'];
  // G S3: a DECIDED refusal that is Omnivyra's (provider_mismatch, draft_agreement, agreement_unavailable, tenant /
  // provider unresolved, not_evaluated) is named as Omnivyra's - never "couldn't check"
  if (agreement === 'unavailable') return ['provider_agreement_unavailable'];
  return ['gate_not_checked'];                         // flag_unreadable / tpig_agreement:unreadable / anything unknown
}

export function buildSalesNavReadiness(input: SalesNavReadinessInput, deps: SalesNavReadinessDeps = {}): SalesNavReadiness {
  const env = deps.env ?? process.env;
  const extensionLegal = salesNavLegalCleared('extension', env);
  const playwrightLegal = salesNavLegalCleared('rpa', env);
  // P1a: the mode for the SALESNAV category (unlisted in TPIG_ENFORCED_CATEGORIES -> off -> governance_off).
  const mode = tpigEnforcementModeFor('salesnav', env);
  const agreement = (deps.providerAgreement ?? salesNavProviderAgreementStatus)();
  const loginDisabled = deps.rpaLoginDisabled ?? SALESNAV_PLAYWRIGHT_LOGIN_BLOCKED;

  const governance: SalesNavReadinessReason[] = [];
  if (mode === 'off') governance.push('governance_off');
  if (agreement === 'draft') governance.push('provider_agreement_draft');
  if (agreement === 'unavailable') governance.push('provider_agreement_unavailable');

  // The extension gate already reports legal_not_cleared first; keep the legal reason even if the gate was not read.
  const chrome = Array.from(new Set<SalesNavReadinessReason>([
    ...(extensionLegal ? [] : ['legal_not_cleared' as const]),
    ...gateReasons(input.extensionGate),
    ...governance,
  ]));
  const playwright = Array.from(new Set<SalesNavReadinessReason>([
    ...(playwrightLegal ? [] : ['legal_not_cleared' as const]),
    ...(loginDisabled !== false ? ['browser_login_disabled' as const] : []),
    ...governance,
  ]));
  const engine = (reasons: SalesNavReadinessReason[]): SalesNavEngineReadiness =>
    ({ status: reasons.length ? 'unavailable' : 'decided_at_submission', reasons });

  return {
    providerAuthorisation: { extension: extensionLegal, playwright: playwrightLegal },
    customerAgreement: {
      acceptance: agreementAcceptanceFromGate(input.extensionGate),
      providerAgreement: agreement,
    },
    engines: { chrome: engine(chrome), playwright: engine(playwright) },
  };
}
