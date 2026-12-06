/**
 * Sales Navigator - Extract (the web half of the owner's flow: "paste a Sales Navigator list/search URL in Omnivyra,
 * Extract, the extension navigates"). One screen, four states, each read from the server, never assumed:
 *   1. the route's GATE (shown honestly when closed, with what is missing);
 *   2. the LinkedIn-restriction ACKNOWLEDGEMENT - the user reads the exact text and accepts it HERE (only ever from
 *      this browser session);
 *   3. the CONNECTION - the Omnivyra extension binds the user's logged-in LinkedIn account; this page only reports it;
 *   4. the RUN - paste a URL, Extract, then a live status (polled) with Cancel / Resume.
 *
 * Runtime Control Tower (owner addendum 2026-11-28): the customer submits the URL ONLY. The page never asks which
 * engine (extension / managed browser) runs it - POST /api/salesnav/extractions decides, and the run panel says which
 * engine was chosen and why, or what the customer must do first ("needs your action"), with "Check again" to re-ask.
 * Anything the page could not read is shown as "couldn't check", never as "not accepted" / "not connected".
 *
 * Round 32 (Agent B, owner brief section 6): the open-gate list input is the saved-list REQUEST form
 * (request/SalesNavRequestForm.tsx: the account, the methods shown as information, the remaining allowance, every
 * closed gate with why / next / who, a confirmation step) and the run panel is the RUN MONITOR (run/SalesNavRunMonitor:
 * accepted is never success; waiting / running / counts / end states with reasons). Both read setup.eligibility.
 *
 * Integration 2026-12-04 (feat/sn-complete-20261204): the page ALWAYS shows the whole workflow, in order, each part
 * with its honest state and next action - also while the LEGAL switch is closed:
 *   1. the onboarding checklist (Agent A: agreement, association, seat evidence, provider authorisation, engines);
 *   2. the saved-list request form (Agent B) - the URL field is always there and checked as it is pasted (THE shared
 *      allow-list parser); submit stays DISABLED until every prerequisite passes, with the exact unmet list beside it;
 *   3. the run monitor for a submitted run, with a link to the Prospect Intelligence records.
 * Under the legal stop (gate reason `legal_not_cleared`) submit can NEVER enable (a page-level hard stop, whatever
 * the readiness says) and start() refuses to POST; the server ALSO refuses (GATE_CLOSED legal_not_cleared) - and
 * /ack, /bind, /runs and /pages - regardless of what any page renders. No acknowledgement panel is offered under the
 * stop (the server refuses /ack); the readiness panel (extension sign-in + revoke, G F-1) and SalesNavStoppedState
 * (the supported import route) stay below the workflow.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  acceptSalesNavRestriction, cancelSalesNavRun, getSalesNavExtraction, getSalesNavSetup, listRecentSalesNavRuns, resumeSalesNavRun,
  SalesNavApiError, submitSalesNavExtraction, type SalesNavExecution, type SalesNavExtractionView, type SalesNavRunView,
  type SalesNavSetup,
} from './salesNavClient';
import SalesNavStoppedState from './SalesNavStoppedState';
import SalesNavReadinessPanel from './SalesNavReadinessPanel';
import ExtensionSessionRevokeControls from './ExtensionSessionRevokeControls';
import { pairExtensionWithClaimCode } from '@/hooks/useExtensionBridge';
import { pairingRefusalText } from '@/hooks/extensionPairingRefusal';
import { SALESNAV_OPEN_STATUSES, SALESNAV_RESUMABLE_STATUSES, SALESNAV_SOURCE } from '@/backend/services/salesNav/contract';
import SalesNavRequestForm from './request/SalesNavRequestForm';
import SalesNavRunMonitor from './run/SalesNavRunMonitor';
import { runMessage } from './run/runMonitorModel';
import SalesNavOnboardingChecklist from './onboarding/SalesNavOnboardingChecklist';
import SalesNavAllocationPanel from './allocation/SalesNavAllocationPanel';
import type { SalesNavAccountReadinessSignal } from './onboarding/readinessTypes';

/** The run status words now live with the run monitor (run/runMonitorModel.ts); re-exported for existing importers. */
export { runMessage };

const POLL_MS = 5000;

/** Plain words for the gate's closed reasons (reason strings from backend/services/salesNav/gate.ts). */
export function gateMessage(reason: string): string {
  if (reason === 'legal_not_cleared') return 'Sales Navigator extraction is not yet enabled for this route. Omnivyra enables it after its legal review.';
  if (reason.startsWith('tenant_flag_off')) return 'Sales Navigator extraction is not switched on for your company yet.';
  if (reason.startsWith('flag_unreadable') || reason === 'ack_unreadable') return "We couldn't check whether extraction is enabled right now. Please try again.";
  if (reason === 'ack_missing') return 'Please read and accept the LinkedIn notice below to continue.';
  if (reason === 'ack_text_changed') return 'The LinkedIn notice has changed. Please read and accept it again.';
  if (reason === 'notice_not_final') return "The LinkedIn notice is still awaiting Omnivyra's legal approval, so extraction cannot start yet.";
  return 'Sales Navigator extraction is not available right now.';
}

/** The legal stop, as the server's gate says it (gate.ts salesNavRouteGate: reason `legal_not_cleared`). */
export const isLegalStop = (setup: SalesNavSetup | null | undefined): boolean =>
  !!setup && setup.gate?.allowed !== true && setup.gate?.reason === 'legal_not_cleared';

/** The words for the legal stop next to the disabled submit (provider authorisation, NOT the customer's consent). */
export const LEGAL_STOP_PREREQUISITE =
  "Omnivyra's legal and provider review is pending, so Sales Navigator extraction is not authorised yet and Omnivyra refuses every request. Who acts: Omnivyra (owner and counsel).";
export const ONBOARDING_PREREQUISITE = 'Complete every step of the setup checklist above.';

/**
 * Agent E (2026-11-28): the open / resumable sets come from THE contract (contract.ts, pure, no imports) instead of a
 * hand-kept copy - the copy missed paused_engine_unavailable, so such a run showed "something went wrong", stopped
 * polling and offered no Resume.
 */
export const OPEN: ReadonlySet<string> = new Set<string>(SALESNAV_OPEN_STATUSES);
export const RESUMABLE: ReadonlySet<string> = new Set<string>(SALESNAV_RESUMABLE_STATUSES);

/** isCompanyAdmin: the page's canSeeRevokeAdminControls (display only - D5 revoke controls; the server re-checks the role). */
export default function SalesNavExtract({ companyId, isCompanyAdmin = false, currentUserId = null }: {
  companyId: string; isCompanyAdmin?: boolean;
  /** CT gap E-2: the signed-in Omnivyra user's id, so an extension session of ANOTHER user of this company is not shown as this user's. */
  currentUserId?: string | null;
}) {
  const [setup, setSetup] = useState<SalesNavSetup | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [accepting, setAccepting] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [run, setRun] = useState<SalesNavExtractionView | null>(null);
  /** The Control Tower's answer to the submit, shown until the first status read replaces it. */
  const [submitted, setSubmitted] = useState<{ url: string; execution: SalesNavExecution } | null>(null);
  const [startActions, setStartActions] = useState<SalesNavExecution['actions']>([]);
  const [runError, setRunError] = useState<string | null>(null);
  const [pairing, setPairing] = useState(false);
  const [pairNote, setPairNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [checking, setChecking] = useState(false);
  /** Gap (b): this user's recent runs (null = loading, 'unreadable' = the read failed - never "no runs"). */
  const [recent, setRecent] = useState<SalesNavRunView[] | 'unreadable' | null>(null);
  /** Step 9 of the onboarding checklist (true ONLY when every mandatory step passes). */
  const [onboardingComplete, setOnboardingComplete] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const loadSetup = useCallback(async () => {
    setSetupError(null);
    try { setSetup(await getSalesNavSetup(companyId)); }
    catch { setSetup(null); setSetupError("We couldn't load Sales Navigator settings. Please try again."); }
  }, [companyId]);

  useEffect(() => { void loadSetup(); }, [loadSetup]);

  // gap (b): after a reload the run monitor comes back - read this user's recent runs; an OPEN one is monitored
  const loadRecent = useCallback(async () => {
    try {
      const runs = await listRecentSalesNavRuns(companyId);
      setRecent(runs);
      const open = runs.find((r) => OPEN.has(r.status));
      if (open) setRunId((cur) => cur ?? open.runId);
    } catch { setRecent('unreadable'); }
  }, [companyId]);
  useEffect(() => { void loadRecent(); }, [loadRecent]);

  const pollRun = useCallback(async (id: string) => {
    try { setRun(await getSalesNavExtraction(companyId, id)); setRunError(null); }
    catch { setRunError("We couldn't refresh the run status. Retrying…"); }
  }, [companyId]);

  useEffect(() => {
    if (!runId) return undefined;
    void pollRun(runId);
    timer.current = setInterval(() => { void pollRun(runId); }, POLL_MS);
    return () => { if (timer.current) clearInterval(timer.current); };
  }, [runId, pollRun]);

  useEffect(() => {                                   // stop polling once the run has ended
    if (run && !OPEN.has(run.status) && timer.current) {
      clearInterval(timer.current); timer.current = null;
      void loadSetup();                                 // the remaining allowance after the run
      void loadRecent();                                // and the run's final line in the recent runs
    }
  }, [run, loadSetup, loadRecent]);

  async function checkAgain() {
    setChecking(true);
    try { await loadSetup(); } finally { setChecking(false); }
  }

  async function accept() {
    if (!setup) return;
    setAccepting(true);
    try {
      await acceptSalesNavRestriction(companyId, { version: setup.ack.version, textSha256: setup.ack.textSha256 });
      await loadSetup();
    } catch (e) {
      setSetupError(e instanceof SalesNavApiError && e.code === 'ACK_TEXT_STALE'
        ? 'The notice changed while you were reading it. Please read the new text.'
        : "We couldn't record your acceptance. Please try again.");
      await loadSetup();
    } finally { setAccepting(false); setAgreed(false); }
  }

  async function start(listUrl: string) {
    // the legal stop never POSTs (the form is disabled too; the server refuses on its own as well)
    if (!setup || isLegalStop(setup)) return;
    setStartError(null); setStartActions([]); setStarting(true);
    try {
      const r = await submitSalesNavExtraction(companyId, listUrl);
      setSubmitted({ url: listUrl, execution: r.execution });
      if (r.runId === runId) { await pollRun(r.runId); if (!timer.current) timer.current = setInterval(() => { void pollRun(r.runId); }, POLL_MS); }
      else { setRun(null); setRunId(r.runId); }
    } catch (e) {
      const code = e instanceof SalesNavApiError ? e.code : null;
      const exec = e instanceof SalesNavApiError ? (e.detail.execution as SalesNavExecution | undefined) : undefined;
      setStartActions(Array.isArray(exec?.actions) ? exec!.actions : []);
      if (code === 'GATE_CLOSED' && (e as SalesNavApiError).detail.reason === 'legal_not_cleared') { await loadSetup(); return; }
      setStartError(
        code === 'URL_REFUSED' ? 'That is not a Sales Navigator people search, saved search or lead list link.'
          : code === 'MEMBER_UNRESOLVED' ? 'Connect your LinkedIn account first: open LinkedIn in Chrome with the Omnivyra extension signed in.'
            : code === 'RUN_ALREADY_OPEN' ? 'A Sales Navigator run is already open for your LinkedIn account. Finish or cancel it first.'
              : code === 'GATE_CLOSED' ? (exec?.message ?? gateMessage(String((e as SalesNavApiError).detail.reason ?? '')))
                : exec?.message ?? "We couldn't start the run. Please try again.");
      if (code === 'GATE_CLOSED') await loadSetup();
    } finally { setStarting(false); }
  }

  /**
   * Review 2 S4-10: sign the Omnivyra SALES NAVIGATOR extension in for this company - the claim code is addressed to
   * product 'salesnav' (that package answers nothing else) and only its reply counts. Pairing redeems a session and
   * nothing more: no run is started, nothing is read; the connection itself is still the extension's to report.
   */
  async function pair() {
    setPairNote(null); setPairing(true);
    try {
      const r = await pairExtensionWithClaimCode(companyId, 'salesnav');
      setPairNote(r?.success
        ? { ok: true, text: 'The Sales Navigator extension is signed in. Open LinkedIn in Chrome so it can connect your account.' }
        // D5 item 3: a refusal after a revocation is said in its own words; no code keeps the existing message
        : { ok: false, text: pairingRefusalText(r) ?? "The Sales Navigator extension couldn't sign in. Please try again." });
      if (r?.success) await loadSetup();
    } catch {
      setPairNote({ ok: false, text: "We couldn't reach the Omnivyra Sales Navigator extension. Is it installed in this Chrome profile?" });
    } finally { setPairing(false); }
  }

  async function act(kind: 'cancel' | 'resume') {
    if (!runId) return;
    try {
      if (kind === 'cancel') await cancelSalesNavRun(companyId, runId); else await resumeSalesNavRun(companyId, runId);
      if (kind === 'resume' && !timer.current) timer.current = setInterval(() => { void pollRun(runId); }, POLL_MS);
      await pollRun(runId);
    } catch { setRunError(kind === 'cancel' ? "We couldn't cancel the run. Please try again." : "We couldn't resume the run yet."); }
  }

  // 1. THE onboarding checklist - always first, whatever the gate says (it reads its own sources; the account signal is
  // Agent B's server signal when setup has answered, else "not yet verifiable")
  const checklist = (
    <SalesNavOnboardingChecklist key={companyId} companyId={companyId} isCompanyAdmin={isCompanyAdmin} currentUserId={currentUserId}
      onSubmissionChange={setOnboardingComplete}
      accountSignal={setup?.eligibility?.accountReadiness as SalesNavAccountReadinessSignal | undefined}
      setupState={setup ? { state: 'ok', setup } : setupError ? { state: 'unreadable' } : { state: 'loading' }}
      onRefreshSetup={loadSetup} />
  );
  if (setupError && !setup) {
    return (
      <div className="space-y-6">
        {checklist}
        <section className="rounded-2xl border border-red-200 bg-white p-6 text-sm text-red-700" role="alert">{setupError}</section>
      </div>
    );
  }
  if (!setup) {
    return (
      <div className="space-y-6">
        {checklist}
        <section className="rounded-2xl border border-gray-200 bg-white p-6 text-sm text-gray-500">Loading…</section>
      </div>
    );
  }

  // THE legal stop outranks every other state: no acknowledgement, no extension-account linking, no extraction - but the
  // whole workflow is SHOWN (owner 2026-12-04), with submit disabled and the stop named as the first unmet prerequisite.
  const legalStop = isLegalStop(setup);
  const needsAck = !legalStop && setup.acked !== true;
  const hardStops = [
    ...(legalStop ? [LEGAL_STOP_PREREQUISITE] : !setup.gate.allowed ? [gateMessage(setup.gate.reason)] : []),
    ...(onboardingComplete ? [] : [ONBOARDING_PREREQUISITE]),
  ];
  return (
    <div className="space-y-6">
      {checklist}
      {setupError && <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800" role="alert">{setupError}</div>}

      {!legalStop && !setup.gate.allowed && !needsAck && (
        <section className="rounded-2xl border border-gray-200 bg-white p-6 text-sm text-gray-700" data-testid="gate-closed">
          {gateMessage(setup.gate.reason)}
        </section>
      )}

      {needsAck && (
        <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm" data-testid="ack-panel">
          <h2 className="text-base font-semibold text-gray-900">Before you extract from Sales Navigator</h2>
          {setup.acked === null
            ? <p className="mt-2 text-sm text-amber-700" role="alert">We couldn't check whether you've already accepted this notice. Please try again.</p>
            : (
              <>
                <p className="mt-3 whitespace-pre-line text-sm text-gray-700" data-testid="ack-text">{setup.ack.text}</p>
                <label className="mt-4 flex items-center gap-2 text-sm text-gray-800">
                  <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
                  I have read this and accept it for my company.
                </label>
                <button type="button" disabled={!agreed || accepting} onClick={() => { void accept(); }}
                  className="mt-3 rounded-lg bg-purple-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
                  {accepting ? 'Saving…' : 'Accept'}
                </button>
              </>
            )}
        </section>
      )}

      {!needsAck && setup.gate.allowed && (
        <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm space-y-3">
          <p className="text-sm text-gray-700" data-testid="connection">
            {setup.bound === true ? 'Your LinkedIn account is connected through the Omnivyra extension.'
              : setup.bound === null ? "We couldn't check your LinkedIn connection right now."
                : 'Connect your LinkedIn account: open LinkedIn in Chrome with the Omnivyra extension signed in.'}
          </p>
          {setup.bound !== true && (
            <div className="space-y-1">
              <button type="button" disabled={pairing} onClick={() => { void pair(); }} data-testid="pair-extension"
                className="rounded-lg border border-purple-600 px-3 py-1.5 text-sm text-purple-700 disabled:opacity-50">
                {pairing ? 'Signing in…' : 'Sign in the Sales Navigator extension'}
              </button>
              {pairNote && <p className={`text-sm ${pairNote.ok ? 'text-gray-700' : 'text-red-700'}`} role={pairNote.ok ? 'status' : 'alert'}>{pairNote.text}</p>}
            </div>
          )}
        </section>
      )}

      {/* 2. the saved-list request form - ALWAYS shown; submit disabled until every prerequisite passes */}
      <SalesNavRequestForm eligibility={setup.eligibility} starting={starting} onSubmit={(u) => { void start(u); }}
        onCheckAgain={() => { void checkAgain(); }} checking={checking} hardStops={hardStops} />
      {startError && <p className="text-sm text-red-700" role="alert">{startError}</p>}
      {startError && startActions.length > 0 && <ActionList actions={startActions} testId="start-actions" />}

      {runId && (
        <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm" data-testid="run-panel">
          {run ? (
            <>
              {/* round 32: the run monitor - a queued run waiting for the customer shows the Control Tower's words */}
              <SalesNavRunMonitor run={run} allowance={setup.eligibility?.allowance} accountRefusal={setup.eligibility?.readiness?.account?.refusal ?? null}
                agreement={setup.eligibility?.signals?.agreement ?? null} integration={setup.eligibility?.signals?.integration ?? null} providerAuthorisation={setup.eligibility?.signals?.providerAuthorisation ?? null} onResume={() => { void act('resume'); }} onCancel={() => { void act('cancel'); }}>
                <ExecutionPanel execution={run.execution} showMessage={false} pairing={pairing} onPair={() => { void pair(); }}
                  onCheckAgain={submitted && waitingForCustomer(run) ? () => { void start(submitted.url); } : null} checking={starting} />
              </SalesNavRunMonitor>
            </>
          ) : submitted
            ? <ExecutionPanel execution={submitted.execution} showMessage pairing={pairing} onPair={() => { void pair(); }} onCheckAgain={null} checking={starting} />
            : <p className="text-sm text-gray-500">Loading run…</p>}
          {runError && <p className="mt-2 text-sm text-amber-700" role="alert">{runError}</p>}
          <p className="mt-3 text-sm">
            {/* gap (c): straight to THIS run's records (the /prospects source + run filter) */}
            <a href={`/prospects?source=${SALESNAV_SOURCE}&run=${encodeURIComponent(runId)}`} className="font-medium text-purple-700 hover:underline" data-testid="run-pi-link">
              View this run&apos;s prospects in Prospect Intelligence
            </a>
            <span className="text-gray-600"> - leads accepted from this run appear there as they are imported.</span>
          </p>
        </section>
      )}

      {/* gap (b): this user's recent runs, so a reload never loses the monitor (newest first; the server's order) */}
      <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm" data-testid="recent-runs">
        <h2 className="text-base font-semibold text-gray-900">Your recent Sales Navigator runs</h2>
        {recent === null ? <p className="mt-2 text-sm text-gray-500">Loading…</p>
          : recent === 'unreadable' ? <p className="mt-2 text-sm text-amber-700" role="alert">We couldn&apos;t load your recent runs. Please reload the page.</p>
            : recent.length === 0 ? <p className="mt-2 text-sm text-gray-600">You have no Sales Navigator runs in this company yet.</p>
              : (
                <ul className="mt-2 divide-y divide-gray-100">
                  {recent.map((r) => (
                    <li key={r.runId} className="flex flex-wrap items-center gap-3 py-2 text-sm" data-testid={`recent-run-${r.runId}`}>
                      <span className="text-gray-800">{runMessage(r)}</span>
                      <span className="text-gray-600">{`${r.added + r.updated} imported`}</span>
                      <span className="text-gray-500">{r.startedAt ? `started ${r.startedAt.slice(0, 16).replace('T', ' ')} UTC` : ''}</span>
                      <button type="button" disabled={runId === r.runId} onClick={() => { setRun(null); setSubmitted(null); setRunId(r.runId); }}
                        className="rounded-lg border border-gray-300 px-2 py-1 text-gray-700 disabled:opacity-50">Monitor</button>
                    </li>
                  ))}
                </ul>
              )}
      </section>

      {/* gap (a): company admins allocate each linked account's daily capacity (display-only role; the server re-checks) */}
      <SalesNavAllocationPanel companyId={companyId} isCompanyAdmin={isCompanyAdmin} />

      {legalStop ? (
        <>
          {/* under the stop: each capability's readiness, Omnivyra's own extension sign-in (the checklist's pairing
              target) and the revoke controls (G F-1); then what is unavailable and the supported import route */}
          <SalesNavReadinessPanel companyId={companyId} readiness={setup.readiness} bound={setup.bound} isCompanyAdmin={isCompanyAdmin} currentUserId={currentUserId} />
          <SalesNavStoppedState />
        </>
      ) : (
        /* G F-1: server-side revocation stays reachable once the legal stop lifts */
        <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm" data-testid="extension-sessions">
          <h2 className="text-base font-semibold text-gray-900">Extension sessions</h2>
          <p className="mt-1 text-sm text-gray-600">End Omnivyra extension sessions on Omnivyra&apos;s servers.</p>
          <ExtensionSessionRevokeControls companyId={companyId} isCompanyAdmin={isCompanyAdmin} />
        </section>
      )}
    </div>
  );
}

/** A queued run the Control Tower could not give an engine: it waits for the customer, and nothing executes it. */
const waitingForCustomer = (run: SalesNavExtractionView): boolean =>
  run.status === 'queued' && run.execution?.state === 'needs_action';

function ActionList({ actions, testId }: { actions: SalesNavExecution['actions']; testId: string }) {
  return (
    <ul className="list-disc space-y-1 pl-5 text-sm text-gray-800" data-testid={testId}>
      {actions.map((a) => <li key={a.code} data-action={a.code}>{a.text}</li>)}
    </ul>
  );
}

/**
 * The Control Tower's view of the run: which engine it chose and why, or what the customer must do first. Built from
 * the server's closed vocabularies only - no member, session or lease identifiers ever reach this component.
 */
export function ExecutionPanel({ execution, showMessage, pairing, onPair, onCheckAgain, checking }: {
  execution: SalesNavExecution | undefined; showMessage: boolean; pairing: boolean; onPair: () => void;
  onCheckAgain: (() => void) | null; checking: boolean;
}) {
  if (!execution) return null;
  const needs = execution.state === 'needs_action' && execution.actions.length > 0;
  return (
    <div className="mt-2 space-y-2" data-testid="execution">
      {execution.engineMessage && <p className="text-sm text-gray-700" data-testid="engine-choice">{execution.engineMessage}</p>}
      {showMessage && <p className="text-sm text-gray-700" data-testid="execution-message">{execution.message}</p>}
      {needs && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3" data-testid="needs-action">
          <p className="text-sm font-semibold text-amber-900">Needs your action</p>
          <ActionList actions={execution.actions} testId="needs-action-list" />
          <div className="mt-2 flex gap-2">
            {execution.actions.some((a) => a.code === 'pair_extension') && (
              <button type="button" disabled={pairing} onClick={onPair} data-testid="needs-action-pair"
                className="rounded-lg border border-purple-600 px-3 py-1.5 text-sm text-purple-700 disabled:opacity-50">
                {pairing ? 'Signing in…' : 'Sign in the Sales Navigator extension'}
              </button>
            )}
            {onCheckAgain && (
              <button type="button" disabled={checking} onClick={onCheckAgain}
                className="rounded-lg bg-purple-600 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50">
                {checking ? 'Checking…' : 'Check again'}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
