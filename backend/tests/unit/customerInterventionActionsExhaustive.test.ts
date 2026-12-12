/**
 * QA I-2 (2026-11-29): every reason D's availability read (sessionAvailability.eligibilityFor) and the engine selection
 * (salesNavEngineSelection.evaluateEngineEligibility) can put in engine_selection_detail maps to at least one customer
 * action - so a future reason cannot silently fall through to "Needs your action" with nothing to do.
 *
 * The default branch of interventionActions (an unrecognised `extension:<why>` -> gateCategory 'unavailable' -> [])
 * is made LOUD here: every enumerated reason must be handled explicitly (EXTENSION_REASON_ACTIONS or a known gate
 * category), never by that default. The extension reasons are read at RUNTIME from EXTENSION_INELIGIBLE_REASONS (the
 * keys of D's exhaustive RANK record), so a reason added to D's union is walked here automatically.
 */
import {
  EXTENSION_REASON_ACTIONS, describeRunExecution, describeSubmitResult, gateCategory, interventionActions,
} from '../../services/automationControlPlane/customerExecutionStatus';
import { EXTENSION_INELIGIBLE_REASONS } from '../../services/sessionAvailability/sessionAvailability';

/** The selection's own fallback when an availability read throws / answers nothing (evaluateEngineEligibility.ask). */
const SELECTION_FALLBACK = ['unreadable'];
/** Closed gate / governance reasons that reach `extension:<why>` when ONLY the extension gate is closed. */
const GATE_REASONS = [
  'tenant_flag_off:salesnav_extension_enabled', 'flag_unreadable:salesnav_extension_enabled',
  // SN switch-on P2 (CT D1 2026-12-11), NAMED CONTRACT CHANGE: the gate reasons are tpig_agreement:<state> (was ack_*)
  'tpig_agreement:required', 'tpig_agreement:superseded', 'gate_unreadable', 'tpig_agreement:unreadable', 'tpig_agreement:not_evaluated',
  'tpig_agreement:missing',
];
/** Playwright's reasons (Omnivyra's to fix - never the customer's action); they always FOLLOW an extension token. */
const PLAYWRIGHT_REASONS = [
  'rpa_login_disabled', 'worker_unavailable', 'worker_unreadable',
  'session_login_disabled', 'session_no_session', 'session_session_invalid', 'session_unreadable',
];
const IDS = /[0-9a-f]{8}-[0-9a-f]{4}|ACoA|urn:li|wkr:|ext:/i;
const hasOwn = (k: string) => Object.prototype.hasOwnProperty.call(EXTENSION_REASON_ACTIONS, k);

describe('QA I-2: every availability / selection reason has a customer action', () => {
  it('D\'s runtime reason list is the full union (12 reasons today, including the five that had no action and P0-5\'s two)', () => {
    expect([...EXTENSION_INELIGIBLE_REASONS].sort()).toEqual([
      'binding_unreadable', 'member_mismatch', 'membership_revoked', 'membership_unknown', 'no_live_session',
      'not_fresh_for_mode', 'presence_unreadable', 'product_not_salesnav', 'run_user_unknown', 'session_user_mismatch',
      'token_expiring', 'token_expiry_unknown',
    ]);
  });

  it.each([...EXTENSION_INELIGIBLE_REASONS, ...SELECTION_FALLBACK])('extension:%s is mapped EXPLICITLY (never the silent default)', (why) => {
    expect(hasOwn(why)).toBe(true);
    for (const p of PLAYWRIGHT_REASONS) {
      expect(interventionActions(`extension:${why},playwright:${p}`).length).toBeGreaterThanOrEqual(1);
    }
  });

  it.each(GATE_REASONS)('a closed extension gate (%s) maps to a known category with an action', (why) => {
    expect(gateCategory(why)).not.toBe('unavailable');
    expect(interventionActions(`extension:${why},playwright:rpa_login_disabled`).length).toBeGreaterThanOrEqual(1);
  });

  it('selection_not_recorded:* maps to try_again', () => {
    expect(interventionActions('selection_not_recorded:lease_held')).toEqual(['try_again']);
  });

  it('LOUD default: an unrecognised reason is caught by the explicit-mapping check above (CONTROL)', () => {
    // the production default still answers nothing for an unknown reason - which is exactly what the it.each above
    // forbids for every reason that can actually be emitted
    expect(hasOwn('some_future_reason')).toBe(false);
    expect(interventionActions('extension:some_future_reason')).toEqual([]);
  });

  it.each([
    ['token_expiring', ['sign_in_extension_again']],
    ['token_expiry_unknown', ['sign_in_extension_again']],
    ['not_fresh_for_mode', ['open_chrome_extension']],
    ['membership_revoked', ['contact_admin_membership']],
    ['membership_unknown', ['try_again', 'contact_admin_membership']],
  ])('extension:%s -> %j, with a specific message and no ids', (why, codes) => {
    const detail = `extension:${why},playwright:worker_unavailable`;
    expect(interventionActions(detail)).toEqual(codes);
    const sub = describeSubmitResult({ outcome: 'customer_intervention_required', runId: 'r-1', detail, idempotent: false } as never);
    const exec = (sub.body as any).execution;
    expect(exec.state).toBe('needs_action');
    expect(exec.actions.map((a: any) => a.code)).toEqual(codes);
    expect(exec.message).not.toMatch(/could not find a way/);
    expect(JSON.stringify(exec)).not.toMatch(IDS);
    const run = describeRunExecution({ status: 'queued', code: null, activeRoute: 'extension', selectionReason: 'customer_intervention_required',
      selectionDetail: detail, reconciliationRequired: false, neverStarted: false });
    expect(run.actions.map((a) => a.code)).toEqual(codes);
    expect(JSON.stringify(run)).not.toMatch(IDS);
  });
});
