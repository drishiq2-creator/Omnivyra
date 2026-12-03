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
 * Round 30 / P0-1: while the LEGAL switch is closed (gate reason `legal_not_cleared`) none of the four states is
 * shown: no acknowledgement, no list input, no Extract. The page renders SalesNavStoppedState instead - what is
 * unavailable, and the supported route (the customer's own data through the import wizard). The server refuses
 * /ack, /bind, /runs and /pages in this state regardless of what any page renders.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  acceptSalesNavRestriction, cancelSalesNavRun, getSalesNavExtraction, getSalesNavSetup, resumeSalesNavRun,
  SalesNavApiError, submitSalesNavExtraction, type SalesNavExecution, type SalesNavExtractionView, type SalesNavRunView,
  type SalesNavSetup,
} from './salesNavClient';
import SalesNavStoppedState from './SalesNavStoppedState';
import SalesNavReadinessPanel from './SalesNavReadinessPanel';
import ExtensionSessionRevokeControls from './ExtensionSessionRevokeControls';
import { pairExtensionWithClaimCode } from '@/hooks/useExtensionBridge';
import { pairingRefusalText } from '@/hooks/extensionPairingRefusal';
import { SALESNAV_OPEN_STATUSES, SALESNAV_RESUMABLE_STATUSES } from '@/backend/services/salesNav/contract';

const POLL_MS = 5000;

/** Plain words for the gate's closed reasons (reason strings from backend/services/salesNav/gate.ts). */
export function gateMessage(reason: string): string {
  if (reason === 'legal_not_cleared') return 'Sales Navigator extraction is not yet enabled for this route. Omnivyra enables it after its legal review.';
  if (reason.startsWith('tenant_flag_off')) return 'Sales Navigator extraction is not switched on for your company yet.';
  if (reason.startsWith('flag_unreadable') || reason === 'ack_unreadable') return "We couldn't check whether extraction is enabled right now. Please try again.";
  if (reason === 'ack_missing') return 'Please read and accept the LinkedIn notice below to continue.';
  if (reason === 'ack_text_changed') return 'The LinkedIn notice has changed. Please read and accept it again.';
  return 'Sales Navigator extraction is not available right now.';
}

/** What a run's status means to the user (statuses / codes: the shared contract's closed sets). */
export function runMessage(run: Pick<SalesNavRunView, 'status' | 'code'> & { reconciliationRequired?: boolean; neverStarted?: boolean }): string {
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
      return 'Stopped: extraction is not enabled for your company right now.';
    case 'unknown': return run.code === 'run_stale'
      ? 'Stalled: no page arrived for two minutes. Is Chrome open with the extension signed in?'
      : 'Stopped: we could not confirm a page was read correctly, so nothing further was imported.';
    default: return 'Stopped: something went wrong while reading.';
  }
}

/**
 * Agent E (2026-11-28): the open / resumable sets come from THE contract (contract.ts, pure, no imports) instead of a
 * hand-kept copy - the copy missed paused_engine_unavailable, so such a run showed "something went wrong", stopped
 * polling and offered no Resume.
 */
export const OPEN: ReadonlySet<string> = new Set<string>(SALESNAV_OPEN_STATUSES);
export const RESUMABLE: ReadonlySet<string> = new Set<string>(SALESNAV_RESUMABLE_STATUSES);

/** isCompanyAdmin: the page's canSeeRevokeAdminControls (display only - D5 revoke controls; the server re-checks the role). */
export default function SalesNavExtract({ companyId, isCompanyAdmin = false }: { companyId: string; isCompanyAdmin?: boolean }) {
  const [setup, setSetup] = useState<SalesNavSetup | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [accepting, setAccepting] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [url, setUrl] = useState('');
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
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const loadSetup = useCallback(async () => {
    setSetupError(null);
    try { setSetup(await getSalesNavSetup(companyId)); }
    catch { setSetup(null); setSetupError("We couldn't load Sales Navigator settings. Please try again."); }
  }, [companyId]);

  useEffect(() => { void loadSetup(); }, [loadSetup]);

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
    if (run && !OPEN.has(run.status) && timer.current) { clearInterval(timer.current); timer.current = null; }
  }, [run]);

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

  async function start(listUrl: string = url.trim()) {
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

  if (setupError && !setup) {
    return <section className="rounded-2xl border border-red-200 bg-white p-6 text-sm text-red-700" role="alert">{setupError}</section>;
  }
  if (!setup) return <section className="rounded-2xl border border-gray-200 bg-white p-6 text-sm text-gray-500">Loading…</section>;

  // THE legal stop first: it outranks every other state, including an acknowledgement nobody has given yet. Still no
  // acknowledgement, list input or Extract - but (owner 2026-12-01) the readiness of each capability is shown, and
  // Omnivyra's own extension sign-in is testable. Linking a LinkedIn account / extraction / messaging stay stopped.
  if (!setup.gate.allowed && setup.gate.reason === 'legal_not_cleared') {
    return (
      <div className="space-y-6">
        <SalesNavReadinessPanel companyId={companyId} readiness={setup.readiness} bound={setup.bound} isCompanyAdmin={isCompanyAdmin} />
        <SalesNavStoppedState />
      </div>
    );
  }

  const needsAck = setup.acked !== true;
  return (
    <div className="space-y-6">
      {setupError && <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800" role="alert">{setupError}</div>}

      {!setup.gate.allowed && !needsAck && (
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
          <label className="block text-sm font-medium text-gray-800" htmlFor="salesnav-url">Sales Navigator list or search link</label>
          <input id="salesnav-url" type="url" value={url} onChange={(e) => setUrl(e.target.value)}
            placeholder="https://www.linkedin.com/sales/lists/people/…" className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
          <button type="button" disabled={!url.trim() || starting} onClick={() => { void start(); }}
            className="rounded-lg bg-purple-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
            {starting ? 'Starting…' : 'Extract'}
          </button>
          {startError && <p className="text-sm text-red-700" role="alert">{startError}</p>}
          {startError && startActions.length > 0 && <ActionList actions={startActions} testId="start-actions" />}
        </section>
      )}

      {runId && (
        <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm" data-testid="run-panel">
          {run ? (
            <>
              {/* a queued run waiting for the customer is NOT "Starting…": the Control Tower's words say what is needed */}
              <p className="text-sm font-medium text-gray-900" data-testid="run-message">
                {waitingForCustomer(run) ? run.execution.message : runMessage(run)}
              </p>
              <ExecutionPanel execution={run.execution} showMessage={false} pairing={pairing} onPair={() => { void pair(); }}
                onCheckAgain={submitted && waitingForCustomer(run) ? () => { void start(submitted.url); } : null} checking={starting} />
              <dl className="mt-3 grid grid-cols-2 gap-2 text-sm text-gray-700 sm:grid-cols-3">
                <div><dt className="text-gray-500">Pages read</dt><dd>{run.pagesRead}</dd></div>
                <div><dt className="text-gray-500">Added</dt><dd>{run.added}</dd></div>
                <div><dt className="text-gray-500">Updated</dt><dd>{run.updated}</dd></div>
                <div><dt className="text-gray-500">Skipped (already have)</dt><dd>{run.skippedAlreadyHave}</dd></div>
                <div><dt className="text-gray-500">Held for review</dt><dd>{run.heldForReview}</dd></div>
                <div><dt className="text-gray-500">Not checked / not imported</dt><dd>{run.dropped}</dd></div>
              </dl>
              <div className="mt-4 flex gap-2">
                {RESUMABLE.has(run.status) && !run.reconciliationRequired && (
                  <button type="button" onClick={() => { void act('resume'); }} className="rounded-lg border border-purple-600 px-3 py-1.5 text-sm text-purple-700">Resume</button>
                )}
                {OPEN.has(run.status) && (
                  <button type="button" onClick={() => { void act('cancel'); }} className="rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700">Cancel</button>
                )}
              </div>
            </>
          ) : submitted
            ? <ExecutionPanel execution={submitted.execution} showMessage pairing={pairing} onPair={() => { void pair(); }} onCheckAgain={null} checking={starting} />
            : <p className="text-sm text-gray-500">Loading run…</p>}
          {runError && <p className="mt-2 text-sm text-amber-700" role="alert">{runError}</p>}
        </section>
      )}

      {/* G F-1: server-side revocation stays reachable once the legal stop lifts (under the stop it lives in the
          readiness panel above). Appended last so the open-gate flow above is unchanged. */}
      <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm" data-testid="extension-sessions">
        <h2 className="text-base font-semibold text-gray-900">Extension sessions</h2>
        <p className="mt-1 text-sm text-gray-600">End Omnivyra extension sessions on Omnivyra&apos;s servers.</p>
        <ExtensionSessionRevokeControls companyId={companyId} isCompanyAdmin={isCompanyAdmin} />
      </section>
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
