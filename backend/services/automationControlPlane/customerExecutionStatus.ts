/**
 * RUNTIME CONTROL TOWER - what the CUSTOMER is told about a Sales Navigator extraction (owner addendum 2026-11-28).
 *
 * The Control Tower (salesNavEngineSelection.ts) decides which engine runs a submitted URL; this module turns that
 * decision, and a run's later state, into the words and "needs your action" items the customer sees. Pure: no I/O.
 *
 * What it NEVER returns: a LinkedIn member id, a lease owner / generation, a worker id, a session reference, a user
 * id, a page index or a vendor cursor. It reads only the closed vocabularies (outcome, engine, selection reason, the
 * engine_selection_detail tokens, run status/code) and answers fixed sentences. An unrecognised value falls through
 * to a neutral sentence - it is never echoed.
 */
import type { ControlPlaneSubmitResult } from './salesNavEngineSelection';
import type { ExtensionIneligibleReason } from '../sessionAvailability/sessionAvailability';
import { SALESNAV_LEGAL_STOP_BODY } from '../salesNav/gate';
import { salesNavAgreementGateClass } from '../salesNav/contract';

/** Who runs the list, in the customer's words. 'cloud_browser' is the Playwright engine ('rpa' internally). */
export type CustomerEngine = 'extension' | 'cloud_browser';

export type CustomerExecutionState =
  | 'running'        // an engine was chosen and is (or may now be) reading
  | 'starting'       // the run exists; no engine decision recorded yet
  | 'needs_action'   // nothing runs until the customer does something (listed in actions)
  | 'paused'         // the daily limit; continues later
  | 'finished'       // completed or cancelled
  | 'not_started'    // closed before anything was read
  | 'stopped'        // ended for another reason (message says which)
  | 'legal_stop'     // the legal switch is closed: nothing is offered
  | 'refused';       // the submission was refused (actions say what to fix, if anything)

export type CustomerActionCode =
  | 'pair_extension'      // sign in the Omnivyra Sales Navigator extension (the page's pair button)
  | 'connect_linkedin'    // open LinkedIn in Chrome as yourself so the extension can connect your account
  | 'sign_in_linkedin'    // LinkedIn signed the user out / asked for a check
  | 'resume_run'          // the engine stopped before reading (paused_engine_unavailable): Resume continues it
  | 'update_extension'
  | 'accept_notice'       // the Sales Navigator agreement must be (re)accepted (P2: was the LinkedIn notice)
  | 'review_needed'       // a page may have been read and was not confirmed: a review in Omnivyra first
  | 'start_again'
  | 'finish_open_run'
  | 'check_link'
  | 'contact_admin'       // not switched on / no agreement for the company
  | 'sign_in_extension_again'   // QA I-2: the extension's sign-in expires soon / its expiry could not be checked
  | 'open_chrome_extension'     // QA I-2: the extension has not checked in recently enough for this kind of run
  | 'contact_admin_membership'  // QA I-2: the extension's account is not (or not provably) a member of the company
  | 'try_again';          // something could not be checked right now

export interface CustomerAction { readonly code: CustomerActionCode; readonly text: string }

export interface CustomerExecutionView {
  readonly state: CustomerExecutionState;
  /** The engine the Control Tower chose; null while none is chosen. */
  readonly engine: CustomerEngine | null;
  /** Why that engine was chosen (null when none was). */
  readonly engineMessage: string | null;
  readonly message: string;
  /** The "needs your action" items, deduplicated, in the order to do them. Empty when nothing is needed. */
  readonly actions: readonly CustomerAction[];
}

const ACTION_TEXT: Record<CustomerActionCode, string> = {
  pair_extension: 'Sign in the Omnivyra Sales Navigator extension in Chrome (use "Sign in the Sales Navigator extension" on this page) and keep Chrome open.',
  connect_linkedin: 'Open LinkedIn in Chrome, signed in as yourself, so the Omnivyra extension can connect your LinkedIn account.',
  sign_in_linkedin: 'Sign in to LinkedIn in Chrome, then press Resume.',
  resume_run: 'Press Resume to continue from the same page.',
  update_extension: 'Update the Omnivyra Sales Navigator extension, then start again.',
  accept_notice: 'A Company Admin reads and accepts the Sales Navigator agreement in Sales Navigator settings.',
  review_needed: 'A page may have been read but was not confirmed. It needs a review in Omnivyra before this list can continue; nothing more is read until then.',
  start_again: 'Start the extraction again.',
  finish_open_run: 'Finish or cancel the Sales Navigator extraction that is already open for your LinkedIn account.',
  check_link: 'Paste a Sales Navigator people search, saved search or lead list link.',
  contact_admin: 'Ask your Omnivyra administrator to switch Sales Navigator extraction on for your company.',
  sign_in_extension_again: 'Sign in to the Omnivyra Sales Navigator extension again in Chrome (its sign-in is about to expire), then keep Chrome open.',
  open_chrome_extension: 'Open Chrome with the Omnivyra Sales Navigator extension signed in, and keep Chrome open while your list is read.',
  contact_admin_membership: 'Ask your Omnivyra administrator to check that your account still belongs to this company in Omnivyra.',
  try_again: 'Please try again in a moment.',
};

const act = (codes: CustomerActionCode[]): CustomerAction[] =>
  [...new Set(codes)].map((code) => ({ code, text: ACTION_TEXT[code] }));

/** The engine, in customer words, from the INTERNAL lease engine. */
export function customerEngine(engine: unknown): CustomerEngine | null {
  return engine === 'extension' ? 'extension' : engine === 'rpa' ? 'cloud_browser' : null;
}

export function engineMessage(engine: CustomerEngine | null): string | null {
  if (engine === 'extension') {
    return 'Omnivyra is using the Omnivyra extension in your Chrome, because it is signed in and connected to your LinkedIn account.';
  }
  if (engine === 'cloud_browser') {
    return "Omnivyra is using its managed browser, because your company has a connected LinkedIn session there.";
  }
  return null;
}

// -- the gate's closed reasons, as customer categories -------------------------------------------------------------

/** A customer-safe category for a gate / governance reason (gate.ts, TPIG composer). Unknown -> 'unavailable'. */
export type GateCategory = 'legal_not_cleared' | 'notice_not_accepted' | 'notice_changed' | 'not_enabled' | 'agreement_missing'
  | 'subscription_unverified' | 'account_not_eligible' | 'unreadable' | 'unavailable';

export function gateCategory(reason: unknown): GateCategory {
  const r = typeof reason === 'string' ? reason : '';
  if (r === 'legal_not_cleared') return 'legal_not_cleared';
  // integration 2026-12-04: the notice is not final (placeholder / draft) - Omnivyra's to fix, never "accept it"
  if (r === 'notice_not_final') return 'unavailable';
  if (r.startsWith('tenant_flag_off')) return 'not_enabled';
  // P2 (CT D1): ONE classifier for the agreement states (the route gate's step 4 and execution governance's TPIG check)
  const agreement = salesNavAgreementGateClass(r);
  if (agreement === 'unreadable') return 'unreadable';
  if (agreement === 'not_accepted') return 'notice_not_accepted';
  if (agreement === 'changed') return 'notice_changed';
  if (agreement === 'unavailable') return 'agreement_missing';
  // round 32: the account gate (salesNav/accountEligibilityGate.ts) - its read failures end ':unreadable' (above)
  if (r === 'account_eligibility:unreadable') return 'unreadable';
  if (r === 'account_eligibility:subscription_unverified') return 'subscription_unverified';
  if (r.startsWith('account_eligibility:')) return 'account_not_eligible';
  if (r.startsWith('flag_unreadable') || r === 'gate_unreadable') return 'unreadable';
  return 'unavailable';
}

const GATE_MESSAGE: Record<GateCategory, string> = {
  legal_not_cleared: 'Sales Navigator extraction is not yet enabled. Omnivyra enables it after its legal review.',
  notice_not_accepted: 'Your company has not accepted the Sales Navigator agreement. A Company Admin accepts it to continue.',
  notice_changed: 'The Sales Navigator agreement has changed. A Company Admin reads and accepts it again to continue.',
  not_enabled: 'Sales Navigator extraction is not switched on for your company yet.',
  agreement_missing: 'Sales Navigator extraction is not available for your company yet: the agreement Omnivyra needs for it is not in place.',
  subscription_unverified: 'Sales Navigator extraction is not available for your LinkedIn account yet: Omnivyra has not verified a Sales Navigator subscription for it, so nothing is read.',
  account_not_eligible: 'Sales Navigator extraction is not available for your LinkedIn account: it is not eligible (for example a free LinkedIn account, an expired subscription, a different connected account, or you are no longer a member of this company).',
  unreadable: "We couldn't check whether extraction is enabled right now.",
  unavailable: 'Sales Navigator extraction is not available right now.',
};
const GATE_ACTIONS: Record<GateCategory, CustomerActionCode[]> = {
  legal_not_cleared: [], notice_not_accepted: ['accept_notice'], notice_changed: ['accept_notice'],
  not_enabled: ['contact_admin'], agreement_missing: ['contact_admin'], unreadable: ['try_again'], unavailable: [],
  subscription_unverified: ['contact_admin'], account_not_eligible: ['contact_admin'],
};
/** The most actionable category first: what the customer can fix beats what only Omnivyra can. */
const GATE_PRIORITY: GateCategory[] = [
  'notice_not_accepted', 'notice_changed', 'unreadable', 'not_enabled', 'agreement_missing', 'account_not_eligible', 'subscription_unverified',
  'unavailable', 'legal_not_cleared',
];

// -- the engine_selection_detail tokens, as actions ----------------------------------------------------------------

/**
 * Actions for a customer_intervention_required detail (salesNavEngineSelection.evaluateEngineEligibility: comma list
 * of `extension:<why>` / `playwright:<why>`). Playwright's reasons are Omnivyra's to fix (login disabled, no worker,
 * no tenant session) - they are not the customer's action and are not shown.
 */
/**
 * QA I-2: the customer action for EVERY extension availability reason (D's eligibilityFor) plus the selection's own
 * 'unreadable' fallback (salesNavEngineSelection.evaluateEngineEligibility). A Record over the union: a new reason does
 * not compile until it is given an action here (and the unit test walks EXTENSION_INELIGIBLE_REASONS at runtime).
 */
export const EXTENSION_REASON_ACTIONS: Readonly<Record<ExtensionIneligibleReason | 'unreadable', readonly CustomerActionCode[]>> = {
  no_live_session: ['pair_extension'],
  product_not_salesnav: ['pair_extension'],
  member_mismatch: ['pair_extension', 'connect_linkedin'],
  presence_unreadable: ['try_again'],
  binding_unreadable: ['try_again'],
  unreadable: ['try_again'],
  token_expiring: ['sign_in_extension_again'],
  token_expiry_unknown: ['sign_in_extension_again'],
  not_fresh_for_mode: ['open_chrome_extension'],
  membership_revoked: ['contact_admin_membership'],
  membership_unknown: ['try_again', 'contact_admin_membership'],
  // P0-5: the only live session is another user's - the run's user must pair their OWN extension
  session_user_mismatch: ['pair_extension'],
  run_user_unknown: ['try_again'],
};
const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

export function interventionActions(detail: unknown): CustomerActionCode[] {
  const tokens = (typeof detail === 'string' ? detail : '').split(',').map((t) => t.trim()).filter(Boolean);
  const out: CustomerActionCode[] = [];
  for (const t of tokens) {
    if (t.startsWith('selection_not_recorded:')) { out.push('try_again'); continue; }
    if (!t.startsWith('extension:')) continue;
    const why = t.slice('extension:'.length);
    if (hasOwn(EXTENSION_REASON_ACTIONS, why)) out.push(...EXTENSION_REASON_ACTIONS[why as keyof typeof EXTENSION_REASON_ACTIONS]);
    // anything else is a closed gate / governance reason (the extension's gate was closed, Playwright's open)
    else out.push(...GATE_ACTIONS[gateCategory(why)]);
  }
  return out;
}

function interventionMessage(detail: unknown): string {
  const d = typeof detail === 'string' ? detail : '';
  if (d.includes('extension:product_not_salesnav')) {
    return "Needs your action: an Omnivyra extension is signed in, but we couldn't confirm it is the Sales Navigator extension. Nothing is being read yet.";
  }
  if (d.includes('extension:member_mismatch')) {
    return 'Needs your action: no signed-in Omnivyra extension is connected to your LinkedIn account. Nothing is being read yet.';
  }
  if (d.includes('extension:no_live_session')) {
    return 'Needs your action: the Omnivyra Sales Navigator extension is not signed in and open in Chrome. Nothing is being read yet.';
  }
  // QA I-2: D's freshness / token / membership reasons (fixed sentences; no id is ever echoed)
  if (d.includes('extension:token_expiring') || d.includes('extension:token_expiry_unknown')) {
    return "Needs your action: the Omnivyra Sales Navigator extension's sign-in is about to expire (or could not be checked), so it cannot run this list now. Nothing is being read yet.";
  }
  if (d.includes('extension:not_fresh_for_mode')) {
    return 'Needs your action: the Omnivyra Sales Navigator extension has not checked in recently enough to run this list. Nothing is being read yet.';
  }
  if (d.includes('extension:membership_revoked')) {
    return 'Needs your action: the account signed in to the Omnivyra extension no longer belongs to this company. Nothing is being read yet.';
  }
  if (d.includes('extension:membership_unknown')) {
    return "We couldn't confirm that the account signed in to the Omnivyra extension belongs to this company. Nothing is being read yet.";
  }
  if (d.includes('unreadable') || d.startsWith('selection_not_recorded')) {
    return "We couldn't check how to run this list right now. Nothing is being read yet.";
  }
  return 'Needs your action: Omnivyra could not find a way to run this list for you yet. Nothing is being read.';
}

const INTERVENTION_FOOTER = ' When that is done, press "Check again".';

// -- the submit answer -----------------------------------------------------------------------------------------------

export interface SubmitHttpAnswer { readonly status: number; readonly body: Record<string, unknown> }

/** The HTTP answer for a Control Tower submission (POST /api/salesnav/extractions). */
export function describeSubmitResult(result: ControlPlaneSubmitResult): SubmitHttpAnswer {
  if (result.outcome === 'engine_selected') {
    const engine = customerEngine(result.engine);
    return { status: result.idempotent ? 200 : 201, body: { runId: result.runId, idempotent: result.idempotent, execution: {
      state: 'running', engine, engineMessage: engineMessage(engine), message: 'Started.', actions: [],
    } satisfies CustomerExecutionView } };
  }
  if (result.outcome === 'customer_intervention_required') {
    const codes = interventionActions(result.detail);
    return { status: result.idempotent ? 200 : 202, body: { runId: result.runId, idempotent: result.idempotent, execution: {
      state: 'needs_action', engine: null, engineMessage: null,
      message: interventionMessage(result.detail) + (codes.length ? INTERVENTION_FOOTER : ''), actions: act(codes),
    } satisfies CustomerExecutionView } };
  }
  if (result.outcome === 'existing_run') {
    const engine = result.reason === 'extension_eligible' || result.reason === 'playwright_eligible' ? customerEngine(result.engine) : null;
    return { status: 200, body: { runId: result.runId, idempotent: true, execution: {
      state: engine ? 'running' : 'starting', engine, engineMessage: engineMessage(engine),
      message: 'This list is already being extracted.', actions: [],
    } satisfies CustomerExecutionView } };
  }
  return describeRefusal(result.reason, result.gates);
}

const refused = (status: number, error: string, message: string, codes: CustomerActionCode[], extra: Record<string, unknown> = {}): SubmitHttpAnswer => ({
  status, body: { error, ...extra, execution: { state: 'refused', engine: null, engineMessage: null, message, actions: act(codes) } satisfies CustomerExecutionView },
});

function describeRefusal(reason: string, gates?: Record<string, string>): SubmitHttpAnswer {
  if (reason === 'gate_closed') {
    const cats = Object.values(gates ?? {}).map(gateCategory);
    if (!cats.length || cats.every((c) => c === 'legal_not_cleared')) return { status: 403, body: { ...SALESNAV_LEGAL_STOP_BODY } };
    const cat = GATE_PRIORITY.find((c) => cats.includes(c)) ?? 'unavailable';
    return refused(cat === 'unreadable' ? 503 : 403, 'GATE_CLOSED', GATE_MESSAGE[cat], GATE_ACTIONS[cat], { reason: cat });
  }
  if (reason === 'url_unsupported_parameter') {
    return refused(422, 'URL_REFUSED', 'That link has a parameter Omnivyra does not accept. Sales Navigator lead list links may carry only '
      + 'sortCriteria and sortOrder; search links only query and savedSearchId. Copy the link again from Sales Navigator, or remove the extra part.', ['check_link']);
  }
  if (reason.startsWith('url_')) return refused(422, 'URL_REFUSED', 'That is not a Sales Navigator people search, saved search or lead list link.', ['check_link']);
  switch (reason) {
    case 'provider_unsupported': return refused(400, 'PROVIDER_UNSUPPORTED', 'Only LinkedIn Sales Navigator links can be extracted here.', ['check_link']);
    case 'member_unresolved': return refused(409, 'MEMBER_UNRESOLVED', 'Needs your action: your LinkedIn account is not connected yet.', ['pair_extension', 'connect_linkedin']);
    case 'run_already_open': return refused(409, 'RUN_ALREADY_OPEN', 'A different Sales Navigator list is already being extracted for your LinkedIn account.', ['finish_open_run']);
    case 'store_unreadable': return refused(503, 'STORE_UNREADABLE', "We couldn't start the extraction right now.", ['try_again']);
    default: return refused(503, 'SUBMIT_FAILED', "We couldn't start the extraction right now.", ['try_again']);
  }
}

// -- a run's state ---------------------------------------------------------------------------------------------------

/** The run fields this view reads (a SalesNavRunRow + toRunStatusView's derived flags). */
export interface RunExecutionInput {
  readonly status: string;
  readonly code: string | null;
  readonly activeRoute: unknown;
  readonly selectionReason: string | null;
  readonly selectionDetail: string | null;
  readonly reconciliationRequired: boolean;
  readonly neverStarted: boolean;
}

/** The execution view of a run (GET /api/salesnav/extractions/:id). `status`/`code` are the EFFECTIVE ones. */
export function describeRunExecution(run: RunExecutionInput): CustomerExecutionView {
  const chosen = run.selectionReason === 'extension_eligible' || run.selectionReason === 'playwright_eligible';
  const engine = chosen ? customerEngine(run.activeRoute) : null;
  const base = { engine, engineMessage: engineMessage(engine) };
  const view = (state: CustomerExecutionState, message: string, codes: CustomerActionCode[] = []): CustomerExecutionView =>
    ({ state, ...base, message, actions: act(codes) });

  // a possibly-read page outranks every status: nothing continues until it is reviewed
  if (run.reconciliationRequired) return view('needs_action', 'Stopped: a page may have been read but was not confirmed.', ['review_needed']);
  if (run.neverStarted && run.status !== 'queued') {
    return view('not_started', 'Not started: this extraction was waiting to start and was closed before anything was read. Nothing was imported.', ['start_again']);
  }
  switch (run.status) {
    case 'queued': {
      if (run.selectionReason === 'customer_intervention_required') {
        const codes = interventionActions(run.selectionDetail);
        return view('needs_action', interventionMessage(run.selectionDetail) + (codes.length ? INTERVENTION_FOOTER : ''), codes);
      }
      return view('starting', 'Starting…');
    }
    case 'running': return view('running', 'Reading your list.');
    case 'paused_daily_cap': return view('paused', "Paused for today's limit. It continues after midnight (UTC).");
    case 'auth_expired': return view('needs_action', 'Paused: LinkedIn signed you out (or asked for a check).', ['sign_in_linkedin']);
    // Workstream D / Agent E: the ENGINE stopped before opening the reserved page (lease unconfirmed / going offline);
    // nothing was read on that page and the user resumes it (it continues at the same page). QA I-1 (owner rule D3):
    // also the state an operator's reconcile 'confirmed_not_sent' reopens an unknown/response_lost run into - the
    // customer is asked to Resume (governance + entitlement re-checked); it is never shown, or executed, as running
    case 'paused_engine_unavailable': return view('needs_action', engine === 'cloud_browser'
      ? "Paused: Omnivyra's managed browser stopped before reading. Nothing was read on that page."
      : 'Paused: the extension stopped before reading. Nothing was read on that page.', ['resume_run']);
    case 'completed': return view('finished', run.code === 'empty_first_page' ? 'Done - the list was empty.' : 'Done - the whole list was read.');
    case 'cancelled': return view('finished', 'Cancelled.');
    case 'refused':
      if (run.code === 'reader_version_unsupported') return view('needs_action', 'Stopped: the Omnivyra extension needs an update.', ['update_extension']);
      if (run.code === 'member_mismatch') return view('needs_action', 'Stopped: a different LinkedIn account is signed in than the one connected.', ['connect_linkedin', 'start_again']);
      return view('stopped', 'Stopped: extraction is not enabled for your company right now.');
    case 'rate_limited': return view('stopped', 'Stopped: LinkedIn asked us to slow down. Nothing more was read; try again later.');
    case 'unknown': return view('stopped', run.code === 'run_stale'
      ? 'Stalled: no page arrived for two minutes.'
      : 'Stopped: we could not confirm a page was read correctly, so nothing further was imported.');
    default: return view('stopped', 'Stopped: something went wrong while reading.');
  }
}
