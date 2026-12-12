/**
 * Sales Navigator RUN MONITOR - the display model of one run (round 32, owner brief section 6 C3; Agent B). Pure.
 *
 * Built from the server's run status view (GET /api/salesnav/extractions/:id: the run row's counts + the shared
 * execution lifecycle + the Control Tower's customer view). Never assumed:
 *   - an ACCEPTED request is not a success: until a page is read it says so ("nothing has been read yet");
 *   - waiting for an eligible execution (queued, needs your action) is its own phase, never "Starting";
 *   - the counts are the run's own: processed (leads read), accepted into Prospect Intelligence (added + updated),
 *     duplicates (skipped, already have), held for review, rejected (not imported), not read (over the allowance);
 *   - the end states are distinct: completed, cancelled, blocked (refused / rate limited), failed, outcome unknown.
 */
import { SALESNAV_OPEN_STATUSES, SALESNAV_RESUMABLE_STATUSES } from '@/backend/services/salesNav/contract';

/** The run fields the monitor reads (salesNavClient.SalesNavExtractionView + the lifecycle fields the route adds). */
export interface MonitorRunInput {
  readonly status: string;
  readonly code: string | null;
  readonly pagesRead: number; readonly leadsRead: number; readonly added: number; readonly updated: number;
  readonly heldForReview: number; readonly skippedAlreadyHave: number; readonly dropped: number; readonly notReadOverCap: number;
  readonly reconciliationRequired?: boolean;
  readonly neverStarted?: boolean;
  /** engine (G 1-2): the engine the Control Tower ran this request on ('extension' | 'cloud_browser'), when known. */
  readonly execution?: { readonly state: string; readonly message: string; readonly engine?: string | null } | null;
}

export type MonitorPhase =
  | 'accepted' | 'waiting' | 'running' | 'paused' | 'needs_review'
  | 'completed' | 'cancelled' | 'blocked' | 'failed' | 'outcome_unknown' | 'not_started';

export const PHASE_TITLE: Readonly<Record<MonitorPhase, string>> = Object.freeze({
  accepted: 'Request accepted - nothing has been read yet',
  waiting: 'Waiting for an eligible way to read your list',
  running: 'Running',
  paused: 'Paused',
  needs_review: 'Stopped - needs a review',
  completed: 'Completed',
  cancelled: 'Cancelled',
  blocked: 'Blocked',
  failed: 'Failed',
  outcome_unknown: 'Outcome unknown',
  not_started: 'Not started',
});

export interface MonitorCount { readonly key: string; readonly label: string; readonly value: number }

export interface MonitorModel {
  readonly phase: MonitorPhase;
  readonly title: string;
  /** The reason / what is happening, in plain words. */
  readonly detail: string;
  readonly final: boolean;
  readonly counts: readonly MonitorCount[];
  readonly canResume: boolean;
  readonly canCancel: boolean;
}

/** A run closed refused/gate_closed records no finer cause on the row: say so without blaming the company switch. */
export const GATE_CLOSED_GENERIC = 'Stopped: a required check closed while this list was being read (for example the LinkedIn account, '
  + "the agreement or Omnivyra's authorisation). Nothing more is read.";

/**
 * G L-1: the ACCOUNT gate's causes, keyed on the account refusal reason (setup.eligibility.readiness.account.refusal -
 * the live account read; the run row itself only records gate_closed). null = not an account cause.
 */
export function accountGateMessage(reason: string | null | undefined): string | null {
  switch (reason) {
    case 'subscription_unverified': case 'subscription_expired': case 'subscription_unreadable':
      return 'Stopped: Omnivyra could not verify an active Sales Navigator subscription for the LinkedIn account this list was read with. Nothing more is read.';
    case 'member_not_owned': case 'identity_mismatch': case 'account_not_connected': case 'identity_unreadable':
      return 'Stopped: the LinkedIn account this list was read with is no longer connected to your Omnivyra account. Nothing more is read.';
    case 'member_departed': case 'company_inactive': case 'membership_unreadable':
      return 'Stopped: your membership of this company in Omnivyra has ended (or could not be confirmed), so nothing more is read.';
    case 'free_linkedin_account':
      return 'Stopped: the LinkedIn account this list was read with is not eligible for Sales Navigator extraction. Nothing more is read.';
    default: return null;
  }
}

/**
 * SN agreement gap A-1 (2026-12-05) + G 1-1: the AGREEMENT (TPIG) step's causes, keyed on the live agreement signal
 * (setup.eligibility.signals.agreement). Every DECIDED non-accepted state has words - 'pending' / 'not_evaluated' /
 * 'draft_agreement' (today's state: the registered text is a placeholder) close the gate exactly like 'withdrawn'.
 * Only 'unreadable' / absent claim nothing. null = not an agreement cause.
 */
export function agreementGateMessage(agreement: string | null | undefined): string | null {
  switch (agreement) {
    case 'withdrawn':
      return 'Stopped: your company withdrew its acceptance of the Sales Navigator customer agreement, so nothing more is read. '
        + 'A Company Admin must accept the agreement again before a list can be read.';
    case 'superseded':
      return 'Stopped: there is a new version of the Sales Navigator customer agreement that your company has not accepted yet, '
        + 'so nothing more is read. A Company Admin must review and accept it.';
    case 'pending': case 'not_evaluated': case 'draft_agreement':
      return 'Stopped: the Sales Navigator customer agreement is not in force for your company (not yet accepted, or still '
        + "awaiting Omnivyra's legal approval), so nothing more is read. When it is available, a Company Admin accepts it.";
    default: return null;
  }
}

/** G 1-1: the provider route gate's company-level causes (tenant flags, then the Sales Navigator agreement), keyed on signals.integration. */
export function integrationGateMessage(integration: string | null | undefined): string | null {
  switch (integration) {
    case 'not_enabled':
      return 'Stopped: Sales Navigator extraction is not switched on for your company, so nothing more is read. '
        + 'Who acts: Omnivyra (it is switched on per company).';
    case 'notice_not_final':
      return "Stopped: the Sales Navigator agreement is still awaiting Omnivyra's legal approval, so nothing more is read. Who acts: Omnivyra.";
    case 'notice_not_accepted':
      return 'Stopped: your company has not accepted the Sales Navigator agreement at its current version, so nothing more is read. '
        + 'A Company Admin accepts it in Sales Navigator settings, then start again.';
    default: return null;
  }
}

/** A-1: provider authorisation (the per-engine legal switch) is not in force - Omnivyra's to fix, never the customer's. */
export const PROVIDER_AUTHORISATION_STOP = "Stopped: Omnivyra's authorisation for Sales Navigator extraction is not in force "
  + "(Omnivyra's legal and provider review), so nothing more is read. Your company's acceptance of the agreement does not "
  + 'change this. Who acts: Omnivyra.';

/** The live signals that name WHY a refused/gate_closed run stopped (the row records only gate_closed). */
export interface StopCauseSignals {
  /** setup.eligibility.readiness.account.refusal */
  readonly accountRefusal?: string | null;
  /** setup.eligibility.signals.agreement */
  readonly agreement?: string | null;
  /** setup.eligibility.signals.integration (tenant flags + LinkedIn notice, past the legal switch) */
  readonly integration?: string | null;
  /** setup.eligibility.signals.providerAuthorisation; absent = unknown (never reported as "not in force") */
  readonly providerAuthorisation?: { readonly extension?: boolean; readonly playwright?: boolean } | null;
}

/**
 * G 1-2: is the legal switch of THIS run's engine off? The extraction view carries no transport, only
 * execution.engine. Known engine -> that engine's switch. Unknown engine -> AMBIGUOUS: fail toward the authorisation
 * cause when EITHER switch is explicitly off (never toward blaming the customer). Absent signal -> not reported.
 */
function legalSwitchOff(engine: string | null | undefined, pa: StopCauseSignals['providerAuthorisation']): boolean {
  if (!pa || typeof pa !== 'object') return false;
  if (engine === 'extension') return pa.extension === false;
  if (engine === 'cloud_browser') return pa.playwright === false;
  return pa.extension === false || pa.playwright === false;
}

/**
 * The cause in the SERVER's exact order (executionGovernance.ts evaluateExecutionGovernance -> gate.ts
 * salesNavRouteGate: legal switch -> tenant flags -> notice / acknowledgement; then the TPIG agreement; then the
 * account gate), so the FIRST closed condition is the one named. An unreadable signal names nothing and falls through.
 */
export function gateClosedCause(s: StopCauseSignals, engine: string | null = null): string | null {
  if (legalSwitchOff(engine, s.providerAuthorisation)) return PROVIDER_AUTHORISATION_STOP;
  return integrationGateMessage(s.integration) ?? agreementGateMessage(s.agreement) ?? accountGateMessage(s.accountRefusal);
}

const OPEN: ReadonlySet<string> = new Set<string>(SALESNAV_OPEN_STATUSES);
const RESUMABLE: ReadonlySet<string> = new Set<string>(SALESNAV_RESUMABLE_STATUSES);

/** What a run's status means to the user (statuses / codes: the shared contract's closed sets). */
export function runMessage(run: Pick<MonitorRunInput, 'status' | 'code'> & { reconciliationRequired?: boolean; neverStarted?: boolean }): string {
  if (run.reconciliationRequired) {
    return 'Stopped: a page may have been read but was not confirmed. It needs a review in Omnivyra before this list can continue.';
  }
  // review 3 R3-9: a run that never started was closed (unknown/run_stale) - it did not stall while reading
  if (run.neverStarted && run.status === 'unknown') {
    return 'Not started: this run was waiting to start and was closed before anything was read. Nothing was imported - start it again.';
  }
  switch (run.status) {
    case 'running': return 'Reading your list. Keep Chrome open with the Omnivyra extension signed in.';
    case 'queued': return 'Starting…';
    case 'paused_daily_cap': return "Paused for today's limit. It continues after midnight (UTC) - press Resume then.";
    case 'auth_expired': return 'LinkedIn signed you out (or asked for a check). Sign in to LinkedIn in Chrome, then press Resume.';
    case 'paused_engine_unavailable': return 'The extension stopped before reading; press Resume.';
    case 'completed': return run.code === 'empty_first_page' ? 'Done - the list was empty.' : 'Done - the whole list was read.';
    case 'cancelled': return 'Cancelled.';
    case 'rate_limited': return 'Stopped: LinkedIn asked us to slow down. Nothing more was read; try again later.';
    case 'refused':
      if (run.code === 'reader_version_unsupported') return 'Stopped: please update the Omnivyra extension, then start again.';
      if (run.code === 'member_mismatch') return 'Stopped: a different LinkedIn account is signed in than the one connected.';
      if (run.code === 'url_not_allowed') return 'Stopped: LinkedIn redirected away from the list.';
      if (run.code === 'gate_closed') return GATE_CLOSED_GENERIC;
      return 'Stopped: extraction is not enabled for your company right now.';
    case 'unknown': return run.code === 'run_stale'
      ? 'Stalled: no page arrived for two minutes. Is Chrome open with the extension signed in?'
      : 'Stopped: we could not confirm a page was read correctly, so nothing further was imported.';
    default: return 'Stopped: something went wrong while reading.';
  }
}

function phaseOf(run: MonitorRunInput): MonitorPhase {
  if (run.reconciliationRequired) return 'needs_review';
  if (run.neverStarted && !OPEN.has(run.status)) return 'not_started';
  switch (run.status) {
    case 'queued': return run.execution?.state === 'needs_action' ? 'waiting' : 'accepted';
    case 'running': return run.pagesRead > 0 ? 'running' : 'accepted';
    case 'paused_daily_cap': case 'auth_expired': case 'paused_engine_unavailable': return 'paused';
    case 'completed': return 'completed';
    case 'cancelled': return 'cancelled';
    case 'refused': case 'rate_limited': return 'blocked';
    case 'unknown': return 'outcome_unknown';
    default: return 'failed';
  }
}

export function buildMonitorModel(run: MonitorRunInput, opts: StopCauseSignals = {}): MonitorModel {
  const phase = phaseOf(run);
  const accountCause = run.status === 'refused' && run.code === 'gate_closed' ? gateClosedCause(opts, run.execution?.engine ?? null) : null;
  const detail = accountCause ? accountCause
    : phase === 'waiting' && run.execution?.message ? run.execution.message
    : phase === 'accepted' ? (run.status === 'running'
      ? 'Omnivyra has started your request. No page has been read yet; the counts below update as pages are read.'
      : 'Omnivyra accepted your request and is starting it. Nothing has been read or imported yet.')
      : runMessage(run);
  const counts: MonitorCount[] = [
    { key: 'processed', label: 'Processed (leads read)', value: run.leadsRead },
    { key: 'accepted', label: 'Accepted into Prospect Intelligence', value: run.added + run.updated },
    { key: 'duplicates', label: 'Duplicates (already have)', value: run.skippedAlreadyHave },
    { key: 'held', label: 'Held for review', value: run.heldForReview },
    { key: 'rejected', label: 'Rejected (not imported)', value: run.dropped },
    { key: 'not_read', label: "Not read (over today's allowance)", value: run.notReadOverCap },
  ];
  return {
    phase, title: PHASE_TITLE[phase], detail, counts,
    final: !OPEN.has(run.status),
    canResume: RESUMABLE.has(run.status) && !run.reconciliationRequired,
    canCancel: OPEN.has(run.status),
  };
}
