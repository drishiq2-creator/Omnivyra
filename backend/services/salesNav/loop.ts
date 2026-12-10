/**
 * THE SHARED PAGE LOOP (owner: one Sales Navigator module, one core). The two decisions every browser route makes
 * per page, implemented ONCE and called by both: the extension (over HTTP, extensionRoutes.ts, which adds the signed
 * envelope) and the Playwright RPA route (89, in-process). So both get the same run state (a Cancel stops the next
 * page), the same cap (the 074 consume, idempotent per page, never refunded), the same handoff position and the same
 * ingestion rules - there is no second implementation of the loop.
 *
 *   decideNextPage  -> read (with the reserved maxLeads) | resubmit | paused | stop
 *   submitPage      -> the page's counts, or a refusal; ingests at most the reservation, never without one
 *
 * Review3 R3-2 (wire contract W2): on a LEASE-MANAGED run a /next that finds its page already reserved is the SAME live
 * holder asking again (only the reserving holder can pass the renew: a claim by anyone else with a reservation
 * outstanding closes the run unknown/response_lost, a handoff refuses it). That page is never re-issued for reading:
 * the answer is 'resubmit' - the holder re-POSTs the outcome it already holds to /pages. submitPage INGESTS before it
 * RECORDS the page, so a resubmission after an ingest-then-record failure ingests the same leads again: that is
 * idempotent at the PI layer (identical records resolve to the existing person + evidence; realschema
 * salesnav_page_end_to_end), and a page already recorded answers page_already_recorded without ingesting anything.
 * Review 4 F-4: submitPage is SINGLE-FLIGHT per reservation - it claims the reservation (store.claimPageSubmission)
 * before screening + ingesting; a concurrent submission of the same reservation (a resubmit while the first is still
 * working) ingests nothing and answers 503 PAGE_SUBMIT_IN_PROGRESS, which a client treats as unconfirmed (it keeps the
 * outcome and resubmits later, then gets page_already_recorded).
 *
 * cb (2026-11-21): the reservation IS the allowance consume. Consume first, then mark the run pending. If the mark
 * fails after a granted consume, the allowance stays spent; a retried decideNextPage carries the SAME reservation key
 * (Package G) and the database replays the original grant - charged once, never more than one page ingested.
 *
 * Owner decision D-1 (2026-12-04, F-1): "the daily READ limit = THE ALLOWANCE ITSELF". The allowance counts every
 * record READ - imported, screened, held or duplicate alike - so it is RESERVED here, before the engine reads, for the
 * page's read budget (maxLeads); the envelope refuses a page with more leads than its reservation, so reading can
 * never exceed the reservation, and the reservation can never exceed the allowance (050 salesnav_allowance_reserve:
 * atomic across account and company). Import needs no charge of its own: every imported record was read, so import
 * <= read <= allowance. This keeps the customer notice (restrictionAck.ts: "Omnivyra limits reading to your daily
 * cap") true. Design: C:/tmp/sn-readbudget-evidence/READ-BUDGET-DESIGN.md (supersedes harness gap 3's charge-on-import).
 */
import { ingestLeadBatch } from '../leadIngestion/orchestrator';
import { screenDiscoveredRecords, type ScreenFn } from '../prospectImportReview/screen';
import {
  ACCEPTED_READER_VERSIONS, canonicalMemberId, isAllowedClose, isAllowedPause, isCommandedPage, isRepeatedPage, MAX_SALESNAV_PAGE,
  pageReservationRequest, pageUrlFor, salesNavReservationKey, SALESNAV_RESUMABLE_STATUSES, SALESNAV_ROUTE_REPORTABLE_PAUSES, SALESNAV_SOURCE,
  type SalesNavCallerContext, type SalesNavPagePosition, type SalesNavRunStatus,
} from './contract';
import { tallyProspectOutcomes } from '../../../lib/prospects/prospectOutcomeTally';
import { SALESNAV_LEGAL_STOP_BODY, salesNavLegalCleared, salesNavRouteGate } from './gate';
import { evaluateExecutionGovernance, type SalesNavGovernance } from '../automationControlPlane/executionGovernance';
// Agent E's envelope rule: THE one copy (register E-Q2; B's local stand-in removed at integration, W3)
import { validatePageEnvelope } from '../browserSecurity/pageReadResult';
import { fromWire, registerSalesNavLeadSource, toBatchRecord } from './ingestAdapter';
import {
  allowanceStatusToday, claimPageSubmission, closeSalesNavRun, LEGACY_UNLEASED, loadRun, markPendingReservation, pauseSalesNavRun, recordSalesNavPage,
  releasePageSubmission, reserveSalesNavQuota, toRunStatusView, type SalesNavEngineFence, type SalesNavRunRow,
  type SalesNavStoreDeps, recordStopSignal } from './store';
import {
  claimRunLease, instanceLeaseOwner, isRunLease, releaseRunLease, renewRunLease, stopRunNotAttempted,
  type NotAttemptedStopStatus, type RunLease,
} from './runLease';

export type BrowserRoute = 'extension' | 'rpa';

export interface SalesNavLoopDeps {
  readonly store?: SalesNavStoreDeps;
  readonly gate?: typeof salesNavRouteGate;
  /**
   * Fifth review finding 1 (B): the TPIG step evaluated with the gate at EVERY execution path (/next, /pages)
   * through evaluateExecutionGovernance. Default: TPIG's own adapter (closed while TPIG is 'off'). Tests only.
   */
  readonly governance?: SalesNavGovernance;
  /** Round 30: the legal switch checked by submitPage (default: the strict env read). Tests only. */
  readonly legalCleared?: typeof salesNavLegalCleared;
  readonly screen?: ScreenFn;
  readonly ingest?: typeof ingestLeadBatch;
  readonly now?: () => Date;
}

/** A refusal with the HTTP status a route should answer (the in-process RPA route reads `error`). */
export interface LoopRefusal { readonly kind: 'refusal'; readonly http: number; readonly error: string; readonly extra?: Record<string, unknown> }

export type NextDecision =
  | { readonly kind: 'read'; readonly runId: string; readonly memberId: string; readonly pageIndex: number;
      readonly pageUrl: string; readonly position: SalesNavPagePosition; readonly maxLeads: number }
  /** R3-2 (W2): the caller's page is already reserved by it - re-POST the outcome it holds to /pages, never re-read. */
  | { readonly kind: 'resubmit'; readonly runId: string; readonly pageIndex: number }
  | { readonly kind: 'paused'; readonly status: SalesNavRunStatus; readonly code: string | null; readonly resumesAt?: string;
      /** Round 4 (R-7): why the provider-evidence hook paused the run (a closed vocabulary, never data). */
      readonly reason?: string }
  | { readonly kind: 'stop'; readonly status: SalesNavRunStatus | string; readonly code: string | null;
      /** why the server stopped the run, when its code alone is ambiguous (a closed vocabulary, never data) */
      readonly reason?: string }
  | LoopRefusal;

const nextUtcMidnight = (now: Date): string =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();

async function runOrRefusal(org: string, runId: string | undefined, store: SalesNavStoreDeps): Promise<SalesNavRunRow | LoopRefusal> {
  if (!runId) return { kind: 'refusal', http: 400, error: 'RUN_ID_REQUIRED' };
  const run = await loadRun(org, runId, store);
  if (run === 'unreadable') return { kind: 'refusal', http: 503, error: 'STORE_UNREADABLE' };
  if (!run) return { kind: 'refusal', http: 404, error: 'RUN_NOT_FOUND' };
  return run;
}
const isRefusal = (v: unknown): v is LoopRefusal => !!v && typeof v === 'object' && (v as LoopRefusal).kind === 'refusal';

/**
 * Review 2 S4-1 (rollout): lease enforcement is PER RUN. A run is LEASE-MANAGED once any lease function has changed
 * its holder (claim, handoff, release, uncertain close, reconcile, engine selection): lease_generation >= 1, durable in
 * the row, and the fence trigger never lets it decrease - so a lease-managed run can never become legacy again.
 * A run no lease was ever taken on (generation 0: every run started by today's POST /api/salesnav/runs and driven by
 * today's extension builds, which send no lease) keeps exactly the pre-lease behaviour; its engine writes carry
 * LEGACY_UNLEASED (generation still 0), so a legacy writer racing a first claim changes nothing.
 * Legacy mode is removed after an extension release that speaks the lease protocol (CONTROL-PLANE-CONTRACT.md 7).
 */
export function isLeaseManaged(run: Pick<SalesNavRunRow, 'lease_generation'>): boolean {
  const g = Number((run as { lease_generation?: unknown }).lease_generation ?? 0);
  // anything but a clean 0 (incl. an unparseable value) is treated as managed: fail toward the lease, never away
  return !(Number.isFinite(g) && g === 0);
}

/**
 * Workstream 4 (20270315000020): the engine must HOLD the run's lease at the generation it presents. Verified by
 * RENEWING it (one row lock in SQL - an atomic ownership check that also extends the lease for the work that
 * follows). Anything but 'renewed' refuses, and the engine must stop: a lost, lapsed or superseded lease is never
 * worked around. The writes that follow (the reservation, the page record) carry the same fence, so a handoff
 * that lands in between still changes nothing they write.
 */
async function leaseOrRefusal(
  ctx: SalesNavCallerContext, run: SalesNavRunRow, lease: unknown, store: SalesNavStoreDeps,
): Promise<RunLease | LoopRefusal> {
  if (!isRunLease(lease)) return { kind: 'refusal', http: 409, error: 'LEASE_REQUIRED' };
  const r = await renewRunLease(ctx, run.id, lease, store);
  if (r.outcome === 'store_unreadable') return { kind: 'refusal', http: 503, error: 'LEASE_UNREADABLE' };
  if (r.outcome !== 'renewed') {
    // the current generation is NOT returned: a fenced engine must re-claim (a new generation), never adopt one
    return { kind: 'refusal', http: 409, error: 'LEASE_FENCED', extra: { reason: r.outcome } };
  }
  return lease;
}

/** The server's decision for the NEXT page of a run, for the route that holds it. */
export async function decideNextPage(
  ctx: SalesNavCallerContext, runId: string | undefined,
  input: {
    route: BrowserRoute; attestedMemberId: unknown;
    /** The engine's run lease (owner + fencing generation). Required before anything is reserved or re-issued. */
    lease?: unknown;
    /**
     * Round 4 / review R-7 (provider authentication before the first provider operation): asked on THIS function's own
     * read of the run, after the lease, member, governance and resubmit checks and immediately BEFORE a NEW page is
     * reserved on a LEASE-MANAGED run - so "a new reservation" always implies "the evidence was checked" (no second
     * read can disagree). null = evidence ok, reserve. A decision (a pause / a refusal) is returned as it is and
     * nothing is reserved. A throw is treated as a refusal (503), never as "ok". Legacy runs are not asked.
     */
    providerEvidence?: (run: SalesNavRunRow) => Promise<NextDecision | null>;
  },
  deps: SalesNavLoopDeps = {},
): Promise<NextDecision> {
  const store = deps.store ?? {};
  const now = (deps.now ?? (() => new Date()))();
  const loaded = await runOrRefusal(ctx.organizationId, runId, store);
  if (isRefusal(loaded)) return loaded;
  const run = loaded;
  if (run.active_route !== input.route) return { kind: 'refusal', http: 409, error: 'RUN_NOT_HELD_BY_ROUTE', extra: { heldBy: run.active_route } };
  if ((SALESNAV_RESUMABLE_STATUSES as readonly string[]).includes(run.status)) {
    return { kind: 'paused', status: run.status, code: run.status_code,
      ...(run.status === 'paused_daily_cap' ? { resumesAt: nextUtcMidnight(now) } : {}) };
  }
  // a Cancel (or any close) STOPS the next page for every route
  if (run.status !== 'running') return { kind: 'stop', status: run.status, code: run.status_code };

  // Review 2 S4-6: on a lease-managed run the lease comes FIRST - before any decision that WRITES (the member-mismatch,
  // gate and command closes below). The member-mismatch close is decided from the request BODY (attestedMemberId),
  // so an unfenced caller (a lapsed or superseded holder, another instance) must not be able to trigger it: it is
  // refused here and changes nothing. Every close below also carries the fence, so it applies only for the live
  // holder. A legacy run (S4-1) keeps the pre-lease order; its closes carry LEGACY_UNLEASED.
  let lease: SalesNavEngineFence = LEGACY_UNLEASED;
  if (isLeaseManaged(run)) {
    const held = await leaseOrRefusal(ctx, run, input.lease, store);
    if (isRefusal(held)) return held;
    lease = held;
  }
  // R-7: with the provider-evidence hook, a lease-managed request that names NO member is not a mismatch for a NEW
  // page - the hook pauses it (auth_expired, nothing reserved) on this same read. Everywhere else (a resubmit, a legacy
  // run, no hook) it keeps today's refused/member_mismatch close.
  const memberAbsent = canonicalMemberId(input.attestedMemberId) === null;
  const deferAbsentToEvidence = memberAbsent && !!input.providerEvidence && isLeaseManaged(run);
  const mismatchClose = async (): Promise<NextDecision> => {
    await closeSalesNavRun(ctx, { runId: run.id, status: 'refused', code: 'member_mismatch', fence: lease }, store);
    return { kind: 'stop', status: 'refused', code: 'member_mismatch' };
  };
  if (canonicalMemberId(input.attestedMemberId) !== run.member_id && !deferAbsentToEvidence) return mismatchClose();
  // Fifth review finding 1 (B): the route gate AND TPIG, at execution time. A DECIDED refusal closes the run (as the
  // gate alone did); an UNREADABLE read refuses this request and writes NOTHING (B-Q6: a failed read is not a decision).
  // G C-1: the account gate evaluates the RUN's member, through the run's own store
  const gov = await evaluateExecutionGovernance({ ...ctx, runMemberId: run.member_id } as SalesNavCallerContext, input.route, {
    gate: deps.gate, governance: deps.governance, store,
  });
  // R-7: a deferred member-less request that will not reach a NEW reservation gets exactly today's answer
  if (deferAbsentToEvidence && gov.decision !== 'open') return mismatchClose();
  if (gov.decision === 'unreadable') {
    return { kind: 'refusal', http: 503, error: 'GOVERNANCE_UNREADABLE', extra: { reason: gov.reason } };
  }
  if (gov.decision !== 'open') {
    await closeSalesNavRun(ctx, { runId: run.id, status: 'refused', code: 'gate_closed', fence: lease }, store);
    return { kind: 'stop', status: 'refused', code: 'gate_closed' };
  }
  const pageIndex = run.next_page_index;
  const commanded = pageUrlFor(run.canonical_url, pageIndex);
  if (!commanded && deferAbsentToEvidence) return mismatchClose();
  if (!commanded) {
    await closeSalesNavRun(ctx, { runId: run.id, status: 'failed', code: 'internal_error', fence: lease }, store);
    return { kind: 'stop', status: 'failed', code: 'internal_error' };
  }

  // R3-2 (W2): the live holder (the renew above passed) asks for a page it has already reserved: never a second read
  if (isLeaseManaged(run) && run.pending_page_index === pageIndex && typeof run.pending_granted === 'number') {
    if (deferAbsentToEvidence) return mismatchClose();   // today's answer for a member-less resubmit
    return { kind: 'resubmit', runId: run.id, pageIndex };
  }
  let granted: number;
  if (run.pending_page_index === pageIndex && typeof run.pending_granted === 'number') {
    granted = run.pending_granted;                       // LEGACY run (S4-1): idempotent re-issue, NO second consume
  } else {
    // R-7: a NEW reservation of a lease-managed run - the provider evidence on this very read, before anything is spent
    if (input.providerEvidence && isLeaseManaged(run)) {
      let stop: NextDecision | null;
      try { stop = await input.providerEvidence(run); } catch { stop = { kind: 'refusal', http: 503, error: 'PROVIDER_EVIDENCE_UNAVAILABLE' }; }
      if (stop) return stop;
    }
    const ask = pageReservationRequest({
      pageIndex, listTotal: run.list_total, readSoFar: run.leads_read,
      lastHasNextPage: run.last_has_next_page, totalUnreliable: run.total_unreliable,
    });
    // D-1 (F-1): THE CHARGE - the page's READ budget, reserved BEFORE anything is read (screened or not, every record
    // read counts). Package G: the reservation key is THIS page of THIS run, so a lost response / a retried /next / a
    // re-issued page replays the original grant in the database instead of charging the allowance again
    const reservationKey = salesNavReservationKey(run.id, pageIndex);
    const quota = reservationKey
      ? await reserveSalesNavQuota(ctx, { linkedinMemberId: run.member_id, transport: run.transport, requested: Math.max(1, ask.requested), reservationKey }, store)
      : { granted: 0, remaining: 0 } as Awaited<ReturnType<typeof reserveSalesNavQuota>>;
    if (quota.granted <= 0 && quota.unavailable === 'quota_function_unavailable') {
      // G review I-1: the quota function does not exist (20270316000050 not applied) - NOT today's limit, so never
      // paused_daily_cap (which promises a resume tomorrow). 073/020's CHECK fixes the pause codes, so the honest
      // EXISTING code is refused/quota_unreadable. Nothing was reserved.
      await closeSalesNavRun(ctx, { runId: run.id, status: 'refused', code: 'quota_unreadable', fence: lease }, store);
      return { kind: 'stop', status: 'refused', code: 'quota_unreadable', reason: 'quota_function_unavailable' };
    }
    if (quota.granted <= 0 && quota.refusal && quota.refusal !== 'exhausted') {
      // Package G: the account is not eligible (unverified / free), suspended, or not the company's - NOT today's limit,
      // so never paused_daily_cap (which promises a resume tomorrow). 073/020's CHECK fixes the codes: the honest
      // EXISTING one is refused/gate_closed; the reason says which allowance rule refused. Nothing was charged.
      await closeSalesNavRun(ctx, { runId: run.id, status: 'refused', code: 'gate_closed', fence: lease }, store);
      return { kind: 'stop', status: 'refused', code: 'gate_closed', reason: `allowance_${quota.refusal}` };
    }
    if (quota.granted <= 0) {
      // ONLY the quota granting 0 pauses for the cap (never a computed 0)
      await pauseSalesNavRun(ctx, { runId: run.id, status: 'paused_daily_cap', code: 'daily_cap', fence: lease }, store);
      return { kind: 'paused', status: 'paused_daily_cap', code: 'daily_cap', resumesAt: nextUtcMidnight(now) };
    }
    granted = Math.min(MAX_SALESNAV_PAGE, quota.granted);
    const marked = await markPendingReservation(ctx, { runId: run.id, pageIndex, granted, totalUnreliable: ask.totalUnreliable, fence: lease }, store);
    // the allowance is SPENT (once): a retry of this page carries the SAME reservation key and the database replays the
    // original grant without charging again (Package G) - say so, never "nothing happened"
    if (marked !== 'ok') return { kind: 'refusal', http: 503, error: 'RESERVATION_NOT_RECORDED', extra: { capConsumed: granted } };
  }
  return { kind: 'read', runId: run.id, memberId: run.member_id, pageIndex, pageUrl: commanded.pageUrl, position: commanded.position, maxLeads: granted };
}

export interface SubmitPageInput {
  readonly route: BrowserRoute;
  readonly pageIndex: unknown;
  readonly finalUrl: unknown;
  readonly outcome: unknown;
  readonly unknownCode?: unknown;
  readonly hasNextPage: unknown;
  readonly listTotal: unknown;
  readonly leads: unknown;
  readonly readerVersion: unknown;
  readonly attestedMemberId: unknown;
  /** The engine's run lease (owner + fencing generation): verified before anything is read, screened or ingested. */
  readonly lease?: unknown;
}

export type SubmitResult =
  | { readonly kind: 'ok'; readonly http: number; readonly body: Record<string, unknown> }
  | LoopRefusal;

/** Submit one page the route READ: validate, cap at the reservation, dedupe, screen, ingest, record - or refuse. */
export async function submitPage(
  ctx: SalesNavCallerContext, runId: string | undefined, input: SubmitPageInput, deps: SalesNavLoopDeps = {},
): Promise<SubmitResult> {
  // Round 30 / P0-1: the legal switch FIRST, for every browser route (the extension handler checks it too; the
  // in-process RPA route reaches here directly). Before any read, so a stopped transport ingests nothing and reveals
  // nothing; fail closed on any value but the exact 'true'. The next decideNextPage closes the run (gate_closed).
  let cleared = false;
  try { cleared = (deps.legalCleared ?? salesNavLegalCleared)(input.route) === true; } catch { cleared = false; }
  if (!cleared) {
    return { kind: 'refusal', http: 403, error: SALESNAV_LEGAL_STOP_BODY.error, extra: { reason: SALESNAV_LEGAL_STOP_BODY.reason } };
  }
  const store = deps.store ?? {};
  const now = (deps.now ?? (() => new Date()))();
  const loaded = await runOrRefusal(ctx.organizationId, runId, store);
  if (isRefusal(loaded)) return loaded;
  const run = loaded;
  if (run.active_route !== input.route) return { kind: 'refusal', http: 409, error: 'RUN_NOT_HELD_BY_ROUTE', extra: { heldBy: run.active_route } };
  if (run.status !== 'running') return { kind: 'refusal', http: 409, error: 'RUN_NOT_RUNNING', extra: { status: run.status } };
  // Workstream 4: a fenced engine's page is neither ingested nor allowed to end the run. The renew also extends
  // the lease for the screen + ingest below; every write after it carries the same fence. A LEGACY run (S4-1) keeps
  // the pre-lease behaviour; its writes carry LEGACY_UNLEASED (they apply only while no lease was ever taken).
  let lease: SalesNavEngineFence = LEGACY_UNLEASED;
  if (isLeaseManaged(run)) {
    const held = await leaseOrRefusal(ctx, run, input.lease, store);
    if (isRefusal(held)) return held;
    lease = held;
  }
  const view = async () => {
    const after = await loadRun(ctx.organizationId, run.id, store);
    return after && after !== 'unreadable' ? toRunStatusView(after, now) : null;
  };
  // 89 (R4): a refusal that ENDS the run says so EXPLICITLY - extra.closed is whether the close actually APPLIED (a
  // failed close write leaves the run running, and an inferred "it has a code, so it closed" would then be wrong).
  const closeWith = async (status: 'refused' | 'unknown', code: string, http: number, error: string, reason?: string): Promise<SubmitResult> => {
    let closed: boolean;
    if (status === 'unknown') {
      const r = await recordSalesNavPage(ctx, { runId: run.id, pageIndex: run.next_page_index, outcome: 'unknown', hasNextPage: null,
        listTotal: null, leadKeys: [], unknownCode: code, fence: lease }, store);
      // `in`, not a boolean test: tsconfig.json:11 is "strict": false (repo-wide), so a boolean-literal discriminant does NOT narrow a union here - do not 'simplify' back
      closed = !('reason' in r);
    } else {
      closed = (await closeSalesNavRun(ctx, { runId: run.id, status, code, fence: lease }, store)) === 'ok';
    }
    return { kind: 'refusal', http, error, extra: { closed, code, ...(reason ? { reason } : {}), run: await view() } };
  };

  if (canonicalMemberId(input.attestedMemberId) !== run.member_id) return closeWith('refused', 'member_mismatch', 409, 'MEMBER_MISMATCH');
  // a9 / 7c: an outdated reader CLOSES the run at once, so the user is told to update, not that it stalled
  if (!ACCEPTED_READER_VERSIONS.includes(String(input.readerVersion))) {
    return closeWith('refused', 'reader_version_unsupported', 422, 'READER_VERSION_UNSUPPORTED');
  }
  if (input.outcome === 'unknown') {
    const code = isAllowedClose('unknown', input.unknownCode) ? String(input.unknownCode) : 'page_unconfirmed';
    return closeWith('unknown', code, 200, 'PAGE_UNKNOWN');
  }
  const pageIndex = Number(input.pageIndex);
  // R3-2 (W2): a resubmission of a page that was recorded meanwhile ingests nothing and says so (not a refusal: the
  // outcome the client holds IS on the run)
  if (Number.isInteger(pageIndex) && pageIndex >= 0 && pageIndex < run.next_page_index) {
    return { kind: 'ok', http: 200, body: { recorded: false, reason: 'page_already_recorded', pageIndex, run: await view() } };
  }
  // no reservation for this page -> nothing is ingested (a page without a decideNextPage, or a replay of a spent page)
  if (run.pending_page_index !== pageIndex || typeof run.pending_granted !== 'number') {
    return { kind: 'refusal', http: 409, error: 'NO_RESERVATION' };
  }
  // Agent E / register E-Q2: ONE envelope rule for both engines (browserSecurity/pageReadResult). A failure is never
  // trusted: the page is recorded unknown/page_unconfirmed and nothing is ingested (per-lead problems stay fromWire's).
  // Behaviour changes (reported): an outcome other than 'ok'/'unknown' is no longer ingested as a read; a page with
  // more leads than its reservation is unknown/page_unconfirmed instead of being sliced to the grant.
  const envelope = validatePageEnvelope(
    { outcome: input.outcome, leads: input.leads, hasNextPage: input.hasNextPage, listTotal: input.listTotal },
    { maxLeads: run.pending_granted },
  );
  if (envelope.ok === false) return closeWith('unknown', 'page_unconfirmed', 200, 'PAGE_UNCONFIRMED');
  const commanded = pageUrlFor(run.canonical_url, pageIndex);
  if (!commanded || !isCommandedPage(input.finalUrl, commanded.pageUrl, commanded.position)) {
    return closeWith('unknown', 'page_position_mismatch', 200, 'PAGE_POSITION_MISMATCH');
  }

  // Fifth review finding 1 (B): the route gate AND TPIG before anything read is screened or ingested. A DECIDED
  // refusal closes the run refused/gate_closed under the fence and ingests NOTHING; an UNREADABLE read refuses and
  // writes nothing (the engine re-POSTs the same page; the single-flight claim below has not been taken).
  // G C-1: the account gate evaluates the RUN's member, through the run's own store
  const gov = await evaluateExecutionGovernance({ ...ctx, runMemberId: run.member_id } as SalesNavCallerContext, input.route, {
    gate: deps.gate, governance: deps.governance, store,
  });
  if (gov.decision === 'unreadable') {
    return { kind: 'refusal', http: 503, error: 'GOVERNANCE_UNREADABLE', extra: { reason: gov.reason } };
  }
  if (gov.decision !== 'open') return closeWith('refused', 'gate_closed', 403, 'GATE_CLOSED');

  // G condition C-1 (review of d4d22612e): the page's read was reserved (and charged) at /next; a suspension, a revoked
  // company entitlement or a revoked / expired seat that landed since must stop the IMPORT. ONE read of 050
  // salesnav_allowance_status (read only), after governance and before anything is screened or ingested:
  //   a refusal word -> close refused/gate_closed (reason allowance_<word>), import NOTHING;
  //   unreadable     -> 503, import nothing, write nothing; the re-post is uncharged (/pages never reserves - the
  //                     page's key was spent at /next);
  //   no remaining   -> NOT a refusal (the status has no 'exhausted' word: that is the reserve's): this page was already
  //                     reserved and read within the allowance, so it is imported.
  const allowanceNow = await allowanceStatusToday(ctx.organizationId, run.member_id, store);
  if (allowanceNow === 'unreadable') return { kind: 'refusal', http: 503, error: 'ALLOWANCE_UNREADABLE' };
  if (allowanceNow.refusal && allowanceNow.refusal !== 'exhausted') {
    return closeWith('refused', 'gate_closed', 403, 'GATE_CLOSED', `allowance_${allowanceNow.refusal}`);
  }

  // validate every lead (the landed original fromWire: never store a /sales/ URL or credentials)
  const capturedAt = now.toISOString();
  const raw = Array.isArray(input.leads) ? input.leads : [];
  const valid = raw.map((w) => fromWire(w, capturedAt));
  const leads = valid.flatMap((v) => ('lead' in v ? [v.lead] : []));
  const rejected = valid.length - leads.length;
  const keys = [...new Set(leads.map((l) => l.lead_key))];
  // the repeat backstop BEFORE anything is ingested
  if (isRepeatedPage(run.seen_lead_keys, keys)) return closeWith('unknown', 'page_repeated', 200, 'PAGE_REPEATED');

  const seen = new Set(run.seen_lead_keys);
  const fresh: typeof leads = [];
  let skippedInRun = 0;
  for (const l of leads) { if (seen.has(l.lead_key)) skippedInRun += 1; else { seen.add(l.lead_key); fresh.push(l); } }
  const withinCap = fresh.slice(0, run.pending_granted);
  const quotaRefused = fresh.length - withinCap.length;

  // Review 4 F-4: single flight - claim the reservation for THIS submission before anything is screened or ingested.
  const claim = await claimPageSubmission(ctx, { runId: run.id, pageIndex, fence: lease }, store);
  if (claim === 'unreadable') return { kind: 'refusal', http: 503, error: 'PAGE_NOT_RECORDED', extra: { reason: 'store_unreadable' } };
  if (claim === 'not_claimed') {
    // another submission of this reservation is in flight (or the run moved on): nothing is ingested; unconfirmed (5xx)
    return { kind: 'refusal', http: 503, error: 'PAGE_SUBMIT_IN_PROGRESS', extra: { pageIndex } };
  }
  let recordedOk = false;
  try {
    registerSalesNavLeadSource();
    const records = withinCap.map((l) => toBatchRecord(l, input.route));
    const screened = records.length
      ? await (deps.screen ?? screenDiscoveredRecords)({ organizationId: ctx.organizationId, source: SALESNAV_SOURCE, records, now: capturedAt })
      : { toIngest: [], skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 };
    // D-1 (F-1): nothing is charged here - the page's read budget was reserved at /next and every record imported is
    // one of the records read (at most pending_granted, the envelope above), so import <= read <= the allowance
    let created = 0; let updated = 0; let unchanged = 0; let failed = 0;
    if (screened.toIngest.length) {
      const batch = await (deps.ingest ?? ingestLeadBatch)({
        organizationId: ctx.organizationId, source: SALESNAV_SOURCE, records: screened.toIngest,
        ingestionRunId: run.id, now: capturedAt,
      });
      // Round 30 / P0-2: "created" counts canonical PROSPECTS the resolver created (prospectOutcome), once each - not
      // new EVIDENCE rows (provenanceOutcome), which counted a new source record for an existing prospect as a new
      // lead. Every outcome lands in exactly one bucket, so accepted = created + updated + skipped + held + ... holds.
      const t = tallyProspectOutcomes(batch.outcomes);
      created = t.newProspects;
      updated = t.updated + t.withoutProspect + t.unclassified;
      unchanged = t.unchanged;
      failed = t.rejected;
    }
    const skippedDuplicates = skippedInRun + screened.skippedDuplicates + unchanged;
    const recorded = await recordSalesNavPage(ctx, {
      runId: run.id, pageIndex, outcome: 'ok', hasNextPage: typeof input.hasNextPage === 'boolean' ? input.hasNextPage : null,
      listTotal: input.listTotal, leadKeys: keys, fence: lease,
      counts: {
        leads_read: raw.length, accepted: withinCap.length, rejected: rejected + failed, created_count: created,
        updated_count: updated, held_for_review: screened.heldForReview, skipped_duplicates: skippedDuplicates,
        // the R3 screen could not check these against the company's leads (a probe read did not answer): NOT imported
        // (fail closed) and COUNTED - never silently lost from the page's totals (found by the end-to-end test)
        dropped: screened.probeUnknown,
        quota_refused: quotaRefused,
      },
    }, store);
    // `in`, not a boolean test: tsconfig.json:11 is "strict": false (repo-wide), so a boolean-literal discriminant does NOT narrow a union here - do not 'simplify' back
    if ('reason' in recorded) {
      return { kind: 'refusal', http: recorded.reason === 'store_unreadable' ? 503 : 409, error: 'PAGE_NOT_RECORDED', extra: { reason: recorded.reason } };
    }
    recordedOk = true;      // the record cleared the claim in the same update
    return {
      kind: 'ok', http: 200,
      body: {
        accepted: withinCap.length, rejected: rejected + failed, created, updated, heldForReview: screened.heldForReview,
        skippedDuplicates, probeUnknown: screened.probeUnknown, dropped: screened.probeUnknown, quotaRefused, run: await view(),
      },
    };
  } finally {
    // not recorded (refused, or a throw in screen / ingest / record): give the claim back so a resubmission can proceed
    if (!recordedOk) await releasePageSubmission(ctx, { runId: run.id, claimed: claim.claimed }, store);
  }
}

// -- route-reported pauses and closes (ONE allowlist for every browser route) ----------------------------------------

/**
 * Terminal pairs a ROUTE may report (a9 v0.2 + 89 R4): a rate notice, an off-allowlist redirect, a member mismatch,
 * our own malformed command, and a transport failure before any read. Every other terminal is the server's to decide
 * (completed / unknown come from submitPage; refused gate_closed / reader_version_unsupported from the loop).
 */
export const ROUTE_REPORTABLE_CLOSES = [
  ['rate_limited', 'site_rate_limit'], ['refused', 'url_not_allowed'], ['refused', 'member_mismatch'],
  ['failed', 'internal_error'], ['failed', 'transport_error'],
] as const;

export type ReportResult =
  /** pageDisposition: 'not_attempted' when the outstanding reservation was released as never attempted (W3). */
  | { readonly kind: 'ok'; readonly pageDisposition?: 'not_attempted' }
  | { readonly kind: 'already_closed' } | LoopRefusal;

/** Review 3 R3-3 (wire contract W3): what the engine says about its outstanding reservation when it stops. */
export type PageDisposition = 'not_attempted' | 'attempted';

/**
 * W3: a stop from the LIVE fenced holder that says its reserved page was NOT attempted releases that reservation
 * without recording it as uncertain (salesnav_run_lease_stop_not_attempted: one locked update, the SQL re-checks the
 * holder, its generation, its expiry and the page). 'attempted', an absent / unknown disposition, a legacy run, no
 * reservation, or ANY other answer from the function -> null: the caller does today's stop (uncertain - fail safe).
 */
async function stopNotAttemptedOrNull(
  ctx: SalesNavCallerContext, run: SalesNavRunRow, fence: SalesNavEngineFence, disposition: unknown,
  stop: { status: NotAttemptedStopStatus; code: string; retryAfterAt?: string | null }, store: SalesNavStoreDeps,
): Promise<ReportResult | null> {
  if (disposition !== 'not_attempted' || 'legacy' in fence) return null;
  if (run.pending_page_index === null || run.pending_page_index === undefined) return null;
  const r = await stopRunNotAttempted(ctx, run.id, { lease: fence, pageIndex: run.pending_page_index, ...stop }, store);
  if (r.outcome !== 'released_not_attempted') return null;
  // G-FLOW D1: the not-attempted path goes through the SQL function, not pauseSalesNavRun / closeSalesNavRun - record the
  // member cool-down signal here too (a checkpoint / site rate limit), so a later cancel or resume cannot erase it
  await recordStopSignal(ctx, run.id, stop.code, stop.retryAfterAt ?? null, store);
  return { kind: 'ok', pageDisposition: 'not_attempted' };
}

/**
 * Review 2 S4-6: a ROUTE's stop report (pause / close) on a lease-managed run is accepted only from the holder of the
 * presented lease - checked against the loaded row (no renew: stopping needs no more time) and then carried as the
 * write's fence, so the database re-checks it atomically. A legacy run (S4-1) keeps the pre-lease behaviour; its
 * write carries LEGACY_UNLEASED. A USER's Cancel (uiRoutes / the extension cancel) is not a route report: unfenced.
 */
function reportFence(run: SalesNavRunRow, lease: unknown, now: Date): SalesNavEngineFence | LoopRefusal {
  if (!isLeaseManaged(run)) return LEGACY_UNLEASED;
  if (!isRunLease(lease)) return { kind: 'refusal', http: 409, error: 'LEASE_REQUIRED' };
  const exp = Date.parse(String(run.lease_expires_at ?? ''));
  const held = run.lease_owner === lease.owner && Number(run.lease_generation) === lease.generation
    && Number.isFinite(exp) && exp > now.getTime();
  return held ? lease : { kind: 'refusal', http: 409, error: 'LEASE_FENCED', extra: { reason: 'lease_lost' } };
}

/**
 * A route reports LinkedIn logged out / checkpoint (auth_expired), or - Workstream D - that ITS ENGINE stopped before
 * opening the reserved page (paused_engine_unavailable: lease_unconfirmed | engine_offline). Either way the run
 * PAUSES (resumable) and the user is told; with pageDisposition 'not_attempted' the reservation is released without
 * an uncertain page (W3), otherwise the page is recorded uncertain and resume waits for reconciliation.
 */
export async function reportPause(
  ctx: SalesNavCallerContext, runId: string | undefined,
  input: { route: BrowserRoute; status: unknown; code: unknown; lease?: unknown; pageDisposition?: unknown },
  deps: SalesNavLoopDeps = {},
): Promise<ReportResult> {
  const store = deps.store ?? {};
  const loaded = await runOrRefusal(ctx.organizationId, runId, store);
  if (isRefusal(loaded)) return loaded;
  if (loaded.active_route !== input.route) return { kind: 'refusal', http: 409, error: 'RUN_NOT_HELD_BY_ROUTE' };
  // a route reports ONLY its own pauses; the daily-cap pause is the server's (decideNextPage)
  const status = SALESNAV_ROUTE_REPORTABLE_PAUSES.find((s) => s === input.status);
  if (!status) return { kind: 'refusal', http: 422, error: 'CODE_NOT_ALLOWED' };
  const fence = reportFence(loaded, input.lease, (deps.now ?? (() => new Date()))());
  if (isRefusal(fence)) return fence;
  if (!isAllowedPause(status, input.code)) return { kind: 'refusal', http: 422, error: 'CODE_NOT_ALLOWED' };
  const released = await stopNotAttemptedOrNull(ctx, loaded, fence, input.pageDisposition, { status, code: String(input.code) }, store);
  if (released) return released;
  const r = await pauseSalesNavRun(ctx, { runId: loaded.id, status, code: String(input.code), fence }, store);
  if (r === 'ok') return { kind: 'ok' };
  if (r === 'code_not_allowed') return { kind: 'refusal', http: 422, error: 'CODE_NOT_ALLOWED' };
  if (r === 'unreadable') return { kind: 'refusal', http: 503, error: 'STORE_UNREADABLE' };
  return { kind: 'already_closed' };
}

/** A route reports a terminal outcome from the allowlist; the status comes from the matched pair, never a cast. */
export async function reportClose(
  ctx: SalesNavCallerContext, runId: string | undefined,
  input: { route: BrowserRoute; status: unknown; code: unknown; retryAfterAt?: unknown; lease?: unknown; pageDisposition?: unknown },
  deps: SalesNavLoopDeps = {},
): Promise<ReportResult> {
  const store = deps.store ?? {};
  const loaded = await runOrRefusal(ctx.organizationId, runId, store);
  if (isRefusal(loaded)) return loaded;
  if (loaded.active_route !== input.route) return { kind: 'refusal', http: 409, error: 'RUN_NOT_HELD_BY_ROUTE' };
  const pair = ROUTE_REPORTABLE_CLOSES.find(([s, c]) => s === input.status && c === input.code);
  if (!pair) return { kind: 'refusal', http: 422, error: 'CODE_NOT_ALLOWED' };
  const fence = reportFence(loaded, input.lease, (deps.now ?? (() => new Date()))());
  if (isRefusal(fence)) return fence;
  const retryAfterAt = typeof input.retryAfterAt === 'string' ? input.retryAfterAt : null;
  const released = await stopNotAttemptedOrNull(ctx, loaded, fence, input.pageDisposition, { status: pair[0], code: pair[1], retryAfterAt }, store);
  if (released) return released;
  const r = await closeSalesNavRun(ctx, {
    runId: loaded.id, status: pair[0], code: pair[1],
    retryAfterAt: typeof input.retryAfterAt === 'string' ? input.retryAfterAt : null, fence,
  }, store);
  if (r === 'ok') return { kind: 'ok' };
  if (r === 'unreadable') return { kind: 'refusal', http: 503, error: 'STORE_UNREADABLE' };
  return { kind: 'already_closed' };
}

// -- the in-process engine driver (Workstream 4): ONE lease, the SAME loop ------------------------------------------

/** What the server commands an in-process engine to read (the 'read' decision, minus the member). */
export interface EnginePageCommand {
  readonly runId: string; readonly pageIndex: number; readonly pageUrl: string;
  readonly position: SalesNavPagePosition; readonly maxLeads: number;
}

/** A page an in-process engine read: submitted to submitPage exactly as the extension's /pages body. */
export type EnginePageRead = Omit<SubmitPageInput, 'route' | 'lease' | 'pageIndex' | 'attestedMemberId'>;

/**
 * Agent E (2026-11-28): the engine's own STOP for the commanded page - the same pause / close the extension sends on
 * /pause and /close (li15Worker.js snOutcomeCall), through the SAME reportPause / reportClose allowlists, fenced by the
 * drive's lease:
 *   pause auth_expired (logged_out | checkpoint)          LinkedIn signed out / asked for a check
 *   pause paused_engine_unavailable (engine_offline | lease_unconfirmed) + pageDisposition 'not_attempted'
 *                                                         the ENGINE stopped before it navigated to the page
 *   close rate_limited/site_rate_limit, refused/member_mismatch | url_not_allowed, failed/internal_error
 * pageDisposition (W3) is 'not_attempted' ONLY when the engine never started loading the page; anything else (absent /
 * 'attempted') records the reserved page as uncertain for an operator - the fail-safe default.
 */
export interface EngineStopReport {
  readonly engineStop: 'pause' | 'close';
  readonly status: string;
  readonly code: string;
  readonly retryAfterAt?: string | null;
  readonly pageDisposition?: PageDisposition;
}

export const isEngineStop = (v: unknown): v is EngineStopReport =>
  !!v && typeof v === 'object' && ((v as EngineStopReport).engineStop === 'pause' || (v as EngineStopReport).engineStop === 'close');

/**
 * Thrown by an engine's page read BEFORE it navigated (its browser / page is gone or shutting down): the driver pauses
 * the run paused_engine_unavailable/<code> with pageDisposition 'not_attempted' - resumable, no uncertain page.
 * A read that fails AFTER navigation started must throw anything else (the page may have been read).
 */
export class EngineNotAttemptedError extends Error {
  constructor(readonly code: 'engine_offline' | 'lease_unconfirmed' = 'engine_offline') {
    super(`engine stopped before navigating (${code})`);
    this.name = 'EngineNotAttemptedError';
  }
}

/** The page an in-process engine read, or its stop. Synthetic in tests; the Playwright reader in production. */
export type EngineReadPage = (cmd: EnginePageCommand) => Promise<EnginePageRead | EngineStopReport>;

export interface DriveResult {
  /**
   * Why the driver stopped: 'lease:<outcome>' | 'refusal:<ERROR>' | 'paused:<status>' | 'stop:<status>' | 'read_failed'
   * | 'max_pages' | 'yield' (WORKER-DISPATCH 2.9) | 'governance:<closed|unreadable>' (no lease was taken)
   * | 'release:<reason>' (the engine's preparation released the lease, nothing attempted).
   */
  readonly stoppedBy: string;
  /** Agent E: the engine's own stop, as the server APPLIED it (absent when the drive did not stop through one). */
  readonly engineStop?: { readonly kind: 'pause' | 'close'; readonly status: string; readonly code: string;
    readonly applied: boolean; readonly pageDisposition: 'not_attempted' | null };
  readonly pagesSubmitted: number;
  /** Whether the driver gave its lease back (never after losing it: the lease is then not its to give). */
  readonly released: boolean;
  /** WORKER-DISPATCH 2.4: why the engine's preparation stopped the drive before the first page (release / stop). */
  readonly preparation?: string;
}

/**
 * WORKER-DISPATCH 2.4: B's execution governance (route gate + TPIG), asked BEFORE the claim (register B #4). Anything
 * but 'open' (closed, unreadable, a throw) takes NO lease: the run is left exactly as it was.
 */
export type DriveGovernance = () => Promise<{ readonly decision: 'open' } | { readonly decision: 'closed' | 'unreadable'; readonly reason: string }>;

/**
 * WORKER-DISPATCH 2.4: what the engine's preparation (entitlement, session eligibility, the browser session) decided,
 * AFTER the claim and BEFORE the first reservation - so nothing it refuses ever spends a reservation or the cap.
 *   proceed  drive the run with this reader and the member the engine OBSERVED on the page (never the row's own);
 *   release  give the lease back, nothing attempted: the run stays dispatchable;
 *   stop     an engine stop under the lease (reportPause / reportClose), e.g. auth_expired at claim.
 */
export type DrivePreparation =
  | { readonly kind: 'proceed'; readonly readPage?: EngineReadPage; readonly attestedMemberId?: unknown; readonly readerVersion?: string }
  | { readonly kind: 'release'; readonly reason: string }
  | { readonly kind: 'stop'; readonly reason: string; readonly stop: EngineStopReport };

/** Thrown into the read path when the page read overran its deadline: the page may have been read -> unknown. */
export class ReadDeadlineExceededError extends Error {
  constructor(readonly ms: number) { super(`page read exceeded ${ms} ms`); this.name = 'ReadDeadlineExceededError'; }
}

const realSleep = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); if (typeof t.unref === 'function') t.unref(); });

/** A read raced against its deadline. The read itself is not cancelled here: the engine closes its page (finally). */
function withReadDeadline<T>(read: Promise<T>, ms: number | undefined): Promise<T> {
  if (!ms || ms <= 0) return read;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReadDeadlineExceededError(ms)), ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([read, deadline]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * Drive a run in-process (the Playwright worker's side; the extension drives the same decideNextPage / submitPage
 * over HTTP). Claim the lease, then per page: decideNextPage -> readPage -> submitPage, every step under the lease.
 * It STOPS on the first refusal - above all a LEASE_* refusal (lost, lapsed or superseded lease): it never re-claims
 * on its own and never continues a run it no longer holds. A read that throws (or overruns readDeadlineMs) is
 * submitted as unknown (page_unconfirmed): the page may have been read, so it is never retried.
 *
 * WORKER-DISPATCH (Agent A, 2026-11-29), every addition optional and inert when absent:
 *   governance   asked before the claim; not 'open' -> no lease at all;
 *   afterClaim   the engine's preparation under the lease, before the first reservation (proceed | release | stop);
 *   shouldYield  asked before every decideNextPage: true -> stop between pages, lease released, run dispatchable;
 *   paceMs       waited after the 'read' decision, before the page is opened (extension parity: EXTRACT.paceMs 20 s),
 *                then the lease is renewed: anything but 'renewed' -> pause paused_engine_unavailable/lease_unconfirmed,
 *                not attempted (resumable, nothing uncertain);
 *   readDeadlineMs  a read still running at the deadline is unknown/page_unconfirmed (never re-read).
 */
export async function driveRunUnderLease(
  ctx: SalesNavCallerContext, runId: string,
  input: {
    /** The engine PROCESS identity (workerLeaseOwner). The drive claims as `<owner>.<instance>` (review 2 S4-5). */
    engine: BrowserRoute; owner: string; attestedMemberId?: unknown; readPage?: EngineReadPage; maxPages?: number;
    /** The engine's own page-reader version (sent with a read that failed; a page states its own). */
    readerVersion: string;
    /** This drive's instance id (default: a fresh random one per call), so two drives are two holders. */
    instanceId?: string;
    /**
     * Agent E: is the engine still able to open a page? Asked after each 'read' decision, BEFORE the page is opened.
     * false (or a throw) -> pause paused_engine_unavailable/engine_offline, pageDisposition 'not_attempted'.
     */
    engineAvailable?: () => boolean | Promise<boolean>;
    governance?: DriveGovernance;
    afterClaim?: (claim: { readonly lease: RunLease }) => Promise<DrivePreparation>;
    shouldYield?: () => boolean;
    paceMs?: number;
    readDeadlineMs?: number;
    /** Tests only: the pacing wait. */
    sleep?: (ms: number) => Promise<void>;
  },
  deps: SalesNavLoopDeps = {},
): Promise<DriveResult> {
  const store = deps.store ?? {};
  // S4-5: the holder is THIS drive, not the process - a second drive of the same run in the same process (same
  // worker id + boot nonce) is a different owner and is refused while this one's lease is live
  const owner = instanceLeaseOwner(input.owner, input.instanceId);
  if (!owner) return { stoppedBy: 'lease:owner_invalid', pagesSubmitted: 0, released: false };
  if (input.governance) {
    let g: Awaited<ReturnType<DriveGovernance>>;
    try { g = await input.governance(); } catch { g = { decision: 'unreadable', reason: 'governance_threw' }; }
    if (!g || g.decision !== 'open') {
      return { stoppedBy: `governance:${g?.decision === 'closed' ? 'closed' : 'unreadable'}`, pagesSubmitted: 0, released: false };
    }
  }
  const claimed = await claimRunLease(ctx, runId, { engine: input.engine, owner }, store);
  if ((claimed.outcome !== 'claimed' && claimed.outcome !== 'already_held') || typeof claimed.generation !== 'number') {
    return { stoppedBy: `lease:${claimed.outcome}`, pagesSubmitted: 0, released: false };
  }
  const lease: RunLease = { owner, generation: claimed.generation };
  let pagesSubmitted = 0;
  let stoppedBy = 'max_pages';
  let preparation: string | undefined;
  type StopOutcome = { stoppedBy: string; kind: 'pause' | 'close'; status: string; code: string; applied: boolean; pageDisposition: 'not_attempted' | null };
  let engineStop: StopOutcome | null = null;
  /** The extension's /pause and /close, in-process: the same allowlists, fenced by this drive's lease. */
  const stopForEngine = async (stop: EngineStopReport): Promise<StopOutcome> => {
    const r = stop.engineStop === 'pause'
      ? await reportPause(ctx, runId, { route: input.engine, status: stop.status, code: stop.code, lease, pageDisposition: stop.pageDisposition }, deps)
      : await reportClose(ctx, runId, { route: input.engine, status: stop.status, code: stop.code, retryAfterAt: stop.retryAfterAt ?? null, lease, pageDisposition: stop.pageDisposition }, deps);
    const applied = r.kind === 'ok';
    const disposition = applied && (r as { pageDisposition?: string }).pageDisposition === 'not_attempted' ? 'not_attempted' : null;
    return {
      stoppedBy: r.kind === 'refusal' ? `refusal:${(r as LoopRefusal).error}` : r.kind === 'already_closed' ? 'stop:already_closed' : `${stop.engineStop}:${stop.status}`,
      kind: stop.engineStop, status: stop.status, code: stop.code, applied, pageDisposition: disposition,
    };
  };
  const view = (o: StopOutcome | null) => (o ? { kind: o.kind, status: o.status, code: o.code, applied: o.applied, pageDisposition: o.pageDisposition } : undefined);
  const done = (released: boolean): DriveResult => ({
    stoppedBy, pagesSubmitted, released, engineStop: view(engineStop),
    ...(preparation ? { preparation } : {}),
  });

  // WORKER-DISPATCH 2.4: the engine's preparation, under the lease, before anything is reserved
  let readPage = input.readPage;
  let attestedMemberId = input.attestedMemberId;
  let readerVersion = input.readerVersion;
  let prepared = true;
  if (input.afterClaim) {
    let p: DrivePreparation;
    try { p = await input.afterClaim({ lease }); } catch { p = { kind: 'release', reason: 'prepare_failed' }; }
    if (p?.kind === 'proceed') {
      if (p.readPage) readPage = p.readPage;
      if (p.attestedMemberId !== undefined) attestedMemberId = p.attestedMemberId;
      if (typeof p.readerVersion === 'string' && p.readerVersion) readerVersion = p.readerVersion;
    } else if (p?.kind === 'stop' && isEngineStop(p.stop)) {
      preparation = p.reason;
      engineStop = await stopForEngine(p.stop);
      stoppedBy = engineStop.stoppedBy;
      prepared = false;
    } else {
      preparation = p?.kind === 'release' ? p.reason : 'prepare_invalid';
      stoppedBy = `release:${preparation}`;
      prepared = false;
    }
  }
  if (prepared && !readPage) { preparation = 'reader_missing'; stoppedBy = 'release:reader_missing'; prepared = false; }

  for (let i = 0; prepared && i < (input.maxPages ?? 40); i += 1) {
    // WORKER-DISPATCH 2.9: between pages (nothing reserved yet) the engine may yield - the run stays dispatchable
    let yieldNow = false;
    try { yieldNow = input.shouldYield?.() === true; } catch { yieldNow = true; }
    if (yieldNow) { stoppedBy = 'yield'; break; }
    const d = await decideNextPage(ctx, runId, { route: input.engine, attestedMemberId, lease }, deps);
    if (d.kind === 'refusal') { stoppedBy = `refusal:${(d as LoopRefusal).error}`; break; }
    // R3-2: this driver submits every page it read before asking again, so a resubmit means it lost the outcome: stop
    // (the reservation stays outstanding; it is never re-read)
    if (d.kind === 'resubmit') { stoppedBy = `resubmit:${(d as { pageIndex: number }).pageIndex}`; break; }
    if (d.kind !== 'read') { stoppedBy = `${d.kind}:${(d as { status: string }).status}`; break; }
    const cmd = d as Extract<NextDecision, { kind: 'read' }>;
    // WORKER-DISPATCH 2.6: the pacing floor, then the lease must still be ours BEFORE the page is opened
    if (input.paceMs && input.paceMs > 0) {
      await (input.sleep ?? realSleep)(input.paceMs);
      const renewed = await renewRunLease(ctx, runId, lease, store);
      if (renewed.outcome !== 'renewed') {
        engineStop = await stopForEngine({ engineStop: 'pause', status: 'paused_engine_unavailable', code: 'lease_unconfirmed', pageDisposition: 'not_attempted' });
        stoppedBy = engineStop.stoppedBy;
        break;
      }
    }
    // Agent E: the engine itself stopping BEFORE the page is opened is an engine stop, not a page outcome
    let available = true;
    if (input.engineAvailable) { try { available = (await input.engineAvailable()) === true; } catch { available = false; } }
    if (!available) {
      engineStop = await stopForEngine({ engineStop: 'pause', status: 'paused_engine_unavailable', code: 'engine_offline', pageDisposition: 'not_attempted' });
      stoppedBy = engineStop.stoppedBy;
      break;
    }
    let page: Awaited<ReturnType<EngineReadPage>>;
    try {
      page = await withReadDeadline(
        (readPage as EngineReadPage)({ runId: cmd.runId, pageIndex: cmd.pageIndex, pageUrl: cmd.pageUrl, position: cmd.position, maxLeads: cmd.maxLeads }),
        input.readDeadlineMs,
      );
    } catch (e) {
      if (e instanceof EngineNotAttemptedError) {
        engineStop = await stopForEngine({ engineStop: 'pause', status: 'paused_engine_unavailable', code: e.code, pageDisposition: 'not_attempted' });
        stoppedBy = engineStop.stoppedBy;
        break;
      }
      await submitPage(ctx, runId, {
        route: input.engine, pageIndex: cmd.pageIndex, finalUrl: null, outcome: 'unknown', unknownCode: 'page_unconfirmed',
        hasNextPage: null, listTotal: null, leads: [], readerVersion, attestedMemberId, lease,
      }, deps);
      stoppedBy = e instanceof ReadDeadlineExceededError ? 'read_deadline' : 'read_failed';
      break;
    }
    if (isEngineStop(page)) {
      engineStop = await stopForEngine(page);
      stoppedBy = engineStop.stoppedBy;
      break;
    }
    const s = await submitPage(ctx, runId, { ...page, route: input.engine, pageIndex: cmd.pageIndex, attestedMemberId, lease }, deps);
    if (s.kind === 'refusal') { stoppedBy = `refusal:${(s as LoopRefusal).error}`; break; }
    pagesSubmitted += 1;
    const after = (s as Extract<SubmitResult, { kind: 'ok' }>).body.run as { status?: string } | null;
    if (after && after.status !== 'running') { stoppedBy = `stop:${after.status}`; break; }
  }
  if (stoppedBy.startsWith('refusal:LEASE_')) return done(false);
  // a not-attempted stop already gave the lease back (the SQL released it with the reservation: generation + 1)
  if (engineStop?.pageDisposition === 'not_attempted') return done(true);
  const rel = await releaseRunLease(ctx, runId, lease, store);
  return done(rel.outcome === 'released');
}
