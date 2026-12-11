/**
 * WORKER-DISPATCH (Agent A, 2026-11-29): the Sales Navigator Playwright worker CONSUMER. Contract:
 * docs/automation-control-plane/contracts/WORKER-DISPATCH.md (decisions A-Q1..A-Q7 in the ownership register).
 *
 * THE RUN ROW IS THE JOB. The Control Tower's engine selection (salesnav_run_select_engine) leaves a durable,
 * dispatchable row: status 'running', active_route 'rpa', engine_selection_reason 'playwright_eligible', no live lease.
 * This consumer polls for such rows and drives one with driveRunUnderLease, whose claim (salesnav_run_lease_claim) is
 * the atomic worker claim. No queue, no job table, no message: a scan is only a candidate list, the claim decides.
 *
 * Per drive, in order (each step short-circuits; nothing before the first reservation spends the cap):
 *   B governance (before the claim: no lease when not open)
 *   -> claim -> C entitlement (units 0, requestKey salesnav_run:<id>) -> session eligibility -> E reader session
 *   -> the shared page loop (paced, deadline-bounded, yields between pages when the worker drains).
 * Outcome mapping (A-Q3, existing vocabulary only):
 *   entitlement unavailable / a transient engine or session-store failure  -> release, not attempted, retried on a
 *       later poll (backoff); the 5th consecutive one for the same run -> paused_engine_unavailable/engine_offline;
 *   entitlement quota_exceeded -> release + backoff (no status: B defines it in EXECUTION-LIFECYCLE.md);
 *   session missing / invalid, login wall, identity mismatch -> auth_expired/logged_out (checkpoint -> checkpoint),
 *       pageDisposition not_attempted.
 *
 * THE WORKER NEVER creates a run, selects / re-selects an engine, hands off, resumes or reconciles (source-scan test:
 * workerDispatchNeverSelects.test.ts). It reads tenant + provider account ONLY from the claimed row.
 */
import type { SalesNavCallerContext } from '../salesNav/contract';
import {
  driveRunUnderLease, type DrivePreparation, type DriveResult, type EngineStopReport, type SalesNavLoopDeps,
} from '../salesNav/loop';
import type { TenantSessionEligibility } from '../automationControlPlane/salesNavEngineSelection';
import {
  AUTH_SESSION_FAILURES, ENTITLEMENT_NOT_WIRED, GOVERNANCE_NOT_WIRED, READER_SESSION_NOT_WIRED,
  type EntitlementDecisionLike, type EntitlementPort, type ExecutionGovernancePort, type ReaderSession,
  type ReaderSessionFailure, type ReaderSessionPort,
} from './salesNavDispatchPorts';
import { publishWorkerAvailability, SALESNAV_WORKER_HEARTBEAT_MS, type HeartbeatWriter, type WorkerAvailabilitySnapshot } from './workerRuntimeAvailability';
import type { WorkerIdentity } from './workerIdentity';
import { evaluatePlaywrightProviderEvidence } from '../sessionAvailability/providerAuthEvidence';
import { memberCooldown as readMemberCooldown, type MemberCooldown } from '../salesNav/memberCooldown';

// -- tunables (bounded; out-of-range env falls back to the default) ------------------------------------------------

export const DISPATCH_POLL_MS = 10_000;
export const DISPATCH_POLL_JITTER_MS = 2_000;
/** Extension parity: EXTRACT.paceMs (runLease.ts SALESNAV_READER_MAX_PAGE_SECONDS derivation). */
export const DISPATCH_PACE_MS = 20_000;
/** pace + read + submit stays inside the 110 s lease TTL. */
export const DISPATCH_READ_DEADLINE_MS = 60_000;
/** Pages per drive before the drive yields (released, re-dispatchable): bounds one tenant's hold on a slot. */
export const DISPATCH_MAX_PAGES_PER_DRIVE = 10;
/** A-Q3: the 5th consecutive not-attempted transient refusal for one run pauses it engine_offline (resumable). */
export const UNAVAILABLE_PAUSE_AFTER = 5;
export const BACKOFF_BASE_MS = 60_000;
export const BACKOFF_MAX_MS = 15 * 60_000;
export const QUOTA_BACKOFF_MS = 15 * 60_000;
const SCAN_LIMIT = 200;

const intEnv = (raw: string | undefined, min: number, max: number, dflt: number) => {
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : dflt;
};
/** A-Q2: the dedicated salesnav-drive pool - default 1 concurrent drive per worker, at most 3. */
export const resolveDriveCapacity = (env: Record<string, string | undefined> = process.env) => intEnv(env.CONCURRENCY_SALESNAV_DRIVE, 1, 3, 1);
/** A-Q2: at most this many concurrent drives of ONE organization per worker (default 1). */
export const resolveDrivesPerOrg = (env: Record<string, string | undefined> = process.env) => intEnv(env.SALESNAV_DRIVES_PER_ORG, 1, 3, 1);

// -- the candidate scan --------------------------------------------------------------------------------------------

export interface DispatchCandidate {
  readonly id: string;
  readonly organization_id: string;
  readonly member_id: string;
  readonly initiated_by: string | null;
  readonly url_kind: string;
  readonly engine_selected_at: string | null;
  readonly lease_owner: string | null;
  readonly lease_expires_at: string | null;
}

const SCAN_COLUMNS = 'id, organization_id, member_id, initiated_by, url_kind, status, active_route, engine_selection_reason, '
  + 'engine_selected_at, lease_owner, lease_expires_at';

/** PURE: no live lease (none, or lapsed - the claim SQL decides what a lapsed lease with a reservation means). */
export function hasNoLiveLease(r: Pick<DispatchCandidate, 'lease_owner' | 'lease_expires_at'>, nowMs: number): boolean {
  if (!r.lease_owner) return true;
  const exp = Date.parse(String(r.lease_expires_at ?? ''));
  return !Number.isFinite(exp) || exp <= nowMs;
}

/**
 * Rows the Control Tower assigned to the rpa engine and nobody holds. A read failure is 'unreadable' (never "no work").
 * The status / route / reason are filtered in the query AND re-checked on each returned row.
 */
export async function scanDispatchableRuns(
  table: (name: string) => any, now: Date,
): Promise<DispatchCandidate[] | 'unreadable'> {
  let r: { data?: unknown; error?: unknown };
  try {
    r = await table('salesnav_extraction_runs').select(SCAN_COLUMNS)
      .eq('status', 'running').eq('active_route', 'rpa').eq('engine_selection_reason', 'playwright_eligible')
      .order('engine_selected_at', { ascending: true }).limit(SCAN_LIMIT);
  } catch {
    return 'unreadable';
  }
  if (!r || r.error || !Array.isArray(r.data)) return 'unreadable';
  const nowMs = now.getTime();
  return (r.data as Array<Record<string, unknown>>)
    .filter((x) => x.status === 'running' && x.active_route === 'rpa' && x.engine_selection_reason === 'playwright_eligible'
      && typeof x.id === 'string' && typeof x.organization_id === 'string' && typeof x.member_id === 'string')
    .map((x) => ({
      id: x.id as string, organization_id: x.organization_id as string, member_id: x.member_id as string,
      initiated_by: typeof x.initiated_by === 'string' ? x.initiated_by : null,
      url_kind: typeof x.url_kind === 'string' ? x.url_kind : 'lead_list',
      engine_selected_at: typeof x.engine_selected_at === 'string' ? x.engine_selected_at : null,
      lease_owner: typeof x.lease_owner === 'string' ? x.lease_owner : null,
      lease_expires_at: typeof x.lease_expires_at === 'string' ? x.lease_expires_at : null,
    }))
    .filter((c) => hasNoLiveLease(c, nowMs))
    .sort((a, b) => String(a.engine_selected_at ?? '').localeCompare(String(b.engine_selected_at ?? '')) || a.id.localeCompare(b.id));
}

/**
 * PURE: the fair pick. Orgs are visited round-robin (one candidate per org per pass, in the order each org's oldest
 * assignment appears) so one tenant's backlog cannot take every slot; an org already at its per-org cap, a BLOCKED
 * org and a run in backoff or already driving are skipped.
 */
export function pickCandidates(
  candidates: readonly DispatchCandidate[],
  input: { free: number; perOrg: number; activeByOrg: ReadonlyMap<string, number>; activeRuns: ReadonlySet<string>;
    skipRun: (id: string) => boolean; skipOrg: (org: string) => boolean },
): DispatchCandidate[] {
  const byOrg = new Map<string, DispatchCandidate[]>();
  for (const c of candidates) {
    if (input.activeRuns.has(c.id) || input.skipRun(c.id) || input.skipOrg(c.organization_id)) continue;
    const l = byOrg.get(c.organization_id) ?? [];
    l.push(c);
    byOrg.set(c.organization_id, l);
  }
  const used = new Map(input.activeByOrg);
  const picked: DispatchCandidate[] = [];
  let progress = true;
  while (picked.length < input.free && progress) {
    progress = false;
    for (const [org, list] of byOrg) {
      if (picked.length >= input.free) break;
      if ((used.get(org) ?? 0) >= input.perOrg || !list.length) continue;
      picked.push(list.shift() as DispatchCandidate);
      used.set(org, (used.get(org) ?? 0) + 1);
      progress = true;
    }
  }
  return picked;
}

// -- the dispatcher ------------------------------------------------------------------------------------------------

/** One drive's report (ids and codes only: never page content, lead data or session material). */
export interface DriveReport {
  readonly runId: string;
  readonly organizationId: string;
  readonly owner: string;
  readonly generation: number | null;
  readonly stoppedBy: string;
  readonly preparation: string | null;
  readonly pagesSubmitted: number;
  readonly released: boolean;
  readonly engineStop: DriveResult['engineStop'] | null;
  readonly startedAt: string;
  readonly endedAt: string;
}

export interface SalesNavDispatcherDeps {
  readonly identity: WorkerIdentity;
  readonly governance?: ExecutionGovernancePort;
  readonly entitlement?: EntitlementPort;
  readonly sessions: TenantSessionEligibility;
  readonly readerSession?: ReaderSessionPort;
  /**
   * C3: the member-wide cool-down after a site rate limit / checkpoint (salesNav/memberCooldown). Default: read from
   * the run registry through `table`. Cooling -> released until it ends; unreadable -> a transient release.
   */
  readonly memberCooldown?: (memberId: string) => Promise<MemberCooldown | 'unreadable'>;
  /** Per-org brake (rpa_queue_state): BLOCKED orgs are skipped this tick. Default: no brake. */
  readonly orgBlocked?: (organizationId: string) => Promise<boolean>;
  readonly table: (name: string) => any;
  readonly loopDeps?: SalesNavLoopDeps;
  readonly drive?: typeof driveRunUnderLease;
  /** The process-wide heavy slot (bullmqClient.withHeavyJobSlot), taken BEFORE the claim so no lease waits on it. */
  readonly heavySlot?: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly chromiumReady?: () => Promise<boolean>;
  readonly heartbeatWrite?: HeartbeatWriter;
  readonly report?: (r: DriveReport) => void;
  readonly capacity?: number;
  readonly perOrg?: number;
  readonly paceMs?: number;
  readonly readDeadlineMs?: number;
  readonly maxPagesPerDrive?: number;
  readonly now?: () => Date;
  readonly log?: (level: 'info' | 'warn', msg: string, meta?: Record<string, unknown>) => void;
}

export interface TickResult {
  readonly skipped?: 'stopped' | 'no_capacity' | 'scan_unreadable';
  readonly candidates: number;
  readonly started: number;
}

const authStop = (code: 'logged_out' | 'checkpoint'): EngineStopReport =>
  ({ engineStop: 'pause', status: 'auth_expired', code, pageDisposition: 'not_attempted' });
const engineOfflineStop: EngineStopReport =
  { engineStop: 'pause', status: 'paused_engine_unavailable', code: 'engine_offline', pageDisposition: 'not_attempted' };

export function createSalesNavDispatcher(deps: SalesNavDispatcherDeps) {
  const governance = deps.governance ?? GOVERNANCE_NOT_WIRED;
  const entitlement = deps.entitlement ?? ENTITLEMENT_NOT_WIRED;
  const readerSession = deps.readerSession ?? READER_SESSION_NOT_WIRED;
  const drive = deps.drive ?? driveRunUnderLease;
  const heavySlot = deps.heavySlot ?? (<T>(fn: () => Promise<T>) => fn());
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((level, msg, meta) => (level === 'warn' ? console.warn : console.info)(`[salesnav-dispatch] ${msg}`, meta ?? {}));
  const capacity = Math.max(1, deps.capacity ?? resolveDriveCapacity());
  const perOrg = Math.max(1, deps.perOrg ?? resolveDrivesPerOrg());
  const bootAt = now().toISOString();

  const active = new Map<string, { org: string; promise: Promise<void> }>();
  /** Per run: consecutive not-attempted transient refusals, and when it may be tried again. Advisory (lost on restart). */
  const backoff = new Map<string, { streak: number; until: number }>();
  let stopped = false;
  let draining = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let beatTimer: ReturnType<typeof setInterval> | null = null;

  const streakOf = (runId: string) => backoff.get(runId)?.streak ?? 0;
  const setBackoff = (runId: string, streak: number, ms?: number) => {
    const wait = ms ?? Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, streak - 1));
    backoff.set(runId, { streak, until: now().getTime() + wait });
  };

  /** A transient, not-attempted refusal: release (or, on the 5th in a row, pause engine_offline). */
  const transient = (runId: string, reason: string): DrivePreparation => {
    const streak = streakOf(runId) + 1;
    if (streak >= UNAVAILABLE_PAUSE_AFTER) {
      backoff.delete(runId);
      return { kind: 'stop', reason: `${reason}:paused_after_${streak}`, stop: engineOfflineStop };
    }
    setBackoff(runId, streak);
    return { kind: 'release', reason };
  };

  /** WORKER-DISPATCH 2.4: under the lease, before the first reservation. */
  const prepare = async (c: DispatchCandidate, opened: { session: ReaderSession | null }): Promise<DrivePreparation> => {
    let ent: EntitlementDecisionLike;
    try {
      ent = await entitlement({ organizationId: c.organization_id, resource: 'automation_executions', requestKey: `salesnav_run:${c.id}`, units: 0 });
    } catch {
      ent = { decision: 'unavailable', reason: 'entitlement_threw' };
    }
    if (!ent || ent.decision === 'unavailable' || (ent.decision !== 'allowed' && ent.decision !== 'quota_exceeded')) {
      return transient(c.id, 'entitlement_unavailable');
    }
    if (ent.decision === 'quota_exceeded') {
      setBackoff(c.id, streakOf(c.id), QUOTA_BACKOFF_MS);
      return { kind: 'release', reason: 'entitlement_quota_exceeded' };
    }

    // C3: the LinkedIn member is cooling down after a rate limit / checkpoint (any company, any transport): released
    // until it ends - before any session read, browser launch or reservation. Unreadable fails closed (transient).
    let cool: MemberCooldown | 'unreadable';
    try {
      cool = await (deps.memberCooldown ?? ((m: string) => readMemberCooldown(m, { table: deps.table, now, organizationId: c.organization_id })))(c.member_id);
    } catch { cool = 'unreadable'; }
    if (!cool || cool === 'unreadable') return transient(c.id, 'member_cooldown_unreadable');
    if (cool.cooling === true) {
      const wait = Math.max(BACKOFF_BASE_MS, Date.parse(cool.until) - now().getTime());
      setBackoff(c.id, streakOf(c.id), Number.isFinite(wait) ? wait : BACKOFF_MAX_MS);
      return { kind: 'release', reason: `member_cooldown:${cool.cause}` };
    }

    let s: Awaited<ReturnType<TenantSessionEligibility['forMember']>>;
    // P0-5: the run's OWN user - another user's stored login for the same member is never used.
    try { s = await deps.sessions.forMember({ organizationId: c.organization_id, memberId: c.member_id, userId: c.initiated_by }); } catch { s = { eligible: false, reason: 'unreadable' }; }
    if (!s || s.eligible !== true) {
      const reason = s && 'reason' in s ? s.reason : 'unreadable';
      if (reason === 'no_session' || reason === 'session_invalid') {
        backoff.delete(c.id);
        return { kind: 'stop', reason: `session_${reason}`, stop: authStop('logged_out') };
      }
      return transient(c.id, `session_${reason}`);
    }

    let o: Awaited<ReturnType<ReaderSessionPort['open']>>;
    try { o = await readerSession.open({ organizationId: c.organization_id, memberId: c.member_id, urlKind: c.url_kind, userId: c.initiated_by ?? null }); } catch { o = { ok: false, code: 'launch_failed' }; }
    if (!o || o.ok !== true) {
      const code: ReaderSessionFailure = o && o.ok === false ? o.code : 'launch_failed';
      if (AUTH_SESSION_FAILURES.has(code)) {
        backoff.delete(c.id);
        return { kind: 'stop', reason: `reader_${code}`, stop: authStop(code === 'checkpoint' ? 'checkpoint' : 'logged_out') };
      }
      return transient(c.id, `reader_${code}`);
    }
    opened.session = o.session;            // closed by runOne's finally whatever is decided below
    backoff.delete(c.id);
    // Round 4 (owner rule; providerAuthEvidence.ts): the FIRST provider operation needs positive evidence of provider
    // authentication AND of the bound account. The session's observed member is E's server-bytes identity on the
    // neutral page (ok only on a match); it must be THIS run's member. Absent / unparseable / another account ->
    // auth_expired/logged_out, not attempted (nothing reserved, the run resumes after the customer signs in). Never
    // driven on, so a session is never used for a different provider account.
    const evidence = evaluatePlaywrightProviderEvidence(o.session.observedMemberId, c.member_id);
    if (evidence.ok !== true) {
      return { kind: 'stop', reason: `reader_${(evidence as Extract<typeof evidence, { ok: false }>).reason}`, stop: authStop('logged_out') };
    }
    return { kind: 'proceed', readPage: o.session.readPage, attestedMemberId: evidence.memberId, readerVersion: o.session.readerVersion };
  };

  const runOne = async (c: DispatchCandidate): Promise<void> => {
    const startedAt = now().toISOString();
    // G C-1: the RUN's member rides on the context, so the account gate evaluates THAT member (never a rebind's)
    const ctx: SalesNavCallerContext & { readonly runMemberId: string } = { organizationId: c.organization_id, initiatedBy: c.initiated_by, runMemberId: c.member_id };
    const opened: { session: ReaderSession | null } = { session: null };
    let generation: number | null = null;
    let result: DriveResult;
    try {
      result = await heavySlot(() => drive(ctx, c.id, {
        engine: 'rpa', owner: deps.identity.owner, readerVersion: 'unknown',
        governance: () => governance(ctx, 'rpa'),
        afterClaim: ({ lease }) => { generation = lease.generation; return prepare(c, opened); },
        // a draining worker never opens another page and yields between pages (WORKER-DISPATCH 2.9)
        engineAvailable: () => !draining && !stopped,
        shouldYield: () => draining || stopped,
        paceMs: deps.paceMs ?? DISPATCH_PACE_MS,
        readDeadlineMs: deps.readDeadlineMs ?? DISPATCH_READ_DEADLINE_MS,
        maxPages: deps.maxPagesPerDrive ?? DISPATCH_MAX_PAGES_PER_DRIVE,
      }, deps.loopDeps ?? {}));
    } catch (e) {
      // the driver itself threw (a store call outside its refusal paths): the lease lapses on its own; the SQL decides
      result = { stoppedBy: 'drive_threw', pagesSubmitted: 0, released: false };
      log('warn', 'drive threw', { runId: c.id, error: String((e as Error)?.message ?? e).split(/\r?\n/)[0].slice(0, 200) });
    } finally {
      if (opened.session) { try { await opened.session.close(); } catch { /* the launcher's registry force-kills on exit */ } }
    }
    if (result.stoppedBy.startsWith('governance:')) setBackoff(c.id, streakOf(c.id));
    if (result.stoppedBy.startsWith('lease:engine_not_selected') || result.stoppedBy.startsWith('lease:run_not_')) backoff.delete(c.id);
    const r: DriveReport = {
      runId: c.id, organizationId: c.organization_id, owner: deps.identity.owner, generation,
      stoppedBy: result.stoppedBy, preparation: result.preparation ?? null, pagesSubmitted: result.pagesSubmitted,
      released: result.released, engineStop: result.engineStop ?? null, startedAt, endedAt: now().toISOString(),
    };
    try { (deps.report ?? ((x) => log('info', 'drive finished', x as unknown as Record<string, unknown>)))(r); } catch { /* reporting never fails a drive */ }
  };

  const activeByOrg = () => {
    const m = new Map<string, number>();
    for (const { org } of active.values()) m.set(org, (m.get(org) ?? 0) + 1);
    return m;
  };

  async function tick(): Promise<TickResult> {
    if (stopped || draining) return { skipped: 'stopped', candidates: 0, started: 0 };
    const free = capacity - active.size;
    if (free <= 0) return { skipped: 'no_capacity', candidates: 0, started: 0 };
    const scanned = await scanDispatchableRuns(deps.table, now());
    if (scanned === 'unreadable') { log('warn', 'scan unreadable: nothing dispatched this tick'); return { skipped: 'scan_unreadable', candidates: 0, started: 0 }; }
    const nowMs = now().getTime();
    const blocked = new Set<string>();
    if (deps.orgBlocked) {
      for (const org of new Set(scanned.map((c) => c.organization_id))) {
        let b = true;                                     // an unreadable brake skips the org this tick (fail closed)
        try { b = (await deps.orgBlocked(org)) !== false; } catch { b = true; }
        if (b) blocked.add(org);
      }
    }
    const picked = pickCandidates(scanned, {
      free, perOrg, activeByOrg: activeByOrg(), activeRuns: new Set(active.keys()),
      skipRun: (id) => (backoff.get(id)?.until ?? 0) > nowMs, skipOrg: (org) => blocked.has(org),
    });
    for (const c of picked) {
      if (stopped || draining) break;
      const promise = runOne(c).finally(() => { active.delete(c.id); });
      active.set(c.id, { org: c.organization_id, promise });
    }
    return { candidates: scanned.length, started: picked.length };
  }

  function snapshot(readerReady: boolean, chromiumReady: boolean): WorkerAvailabilitySnapshot {
    return {
      dispatchEnabled: !stopped, draining: draining || stopped, chromiumReady, readerReady,
      capacityTotal: capacity, capacityFree: Math.max(0, capacity - active.size), activeDrives: active.size,
    };
  }

  async function heartbeat(): Promise<{ ok: boolean; error: string | null }> {
    let readerReady = false;
    let chromiumReady = false;
    try { readerReady = (await readerSession.ready()) === true; } catch { readerReady = false; }
    try { chromiumReady = deps.chromiumReady ? (await deps.chromiumReady()) === true : false; } catch { chromiumReady = false; }
    const r = await publishWorkerAvailability(deps.identity.owner, snapshot(readerReady, chromiumReady), { write: deps.heartbeatWrite, bootAt });
    if (!r.ok) log('warn', 'heartbeat not recorded', { error: r.error });
    return r;
  }

  /** Wait for the in-flight drives (each yields at its next page boundary once draining). */
  async function idle(): Promise<void> {
    while (active.size) await Promise.allSettled([...active.values()].map((a) => a.promise));
  }

  return {
    tick,
    heartbeat,
    idle,
    activeCount: () => active.size,
    backoffOf: (runId: string) => backoff.get(runId) ?? null,
    isDraining: () => draining,
    /** Start the poll and the heartbeat timers (main.ts). */
    start(pollMs = DISPATCH_POLL_MS) {
      if (stopped || pollTimer) return;
      const loop = () => {
        if (stopped) return;
        pollTimer = setTimeout(async () => {
          try { await tick(); } catch (e) { log('warn', 'tick failed', { error: String((e as Error)?.message ?? e).slice(0, 200) }); }
          loop();
        }, pollMs + Math.floor(Math.random() * DISPATCH_POLL_JITTER_MS));
        if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref();
      };
      loop();
      void heartbeat();
      beatTimer = setInterval(() => { void heartbeat(); }, SALESNAV_WORKER_HEARTBEAT_MS);
      if (beatTimer && typeof beatTimer.unref === 'function') beatTimer.unref();
    },
    /** SIGTERM, step 1 (runtimeStops): no new claim, and the published row says draining at once. */
    stop() {
      if (stopped) return;
      stopped = true;
      draining = true;
      if (pollTimer) clearTimeout(pollTimer);
      if (beatTimer) clearInterval(beatTimer);
      pollTimer = null; beatTimer = null;
      void heartbeat();
    },
    /** SIGTERM, step 2 (the bounded consumer drain): active drives finish their page and yield. */
    async drain(deadlineMs: number): Promise<'drained' | 'timeout'> {
      draining = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), Math.max(0, deadlineMs)); });
      const out = await Promise.race([idle().then(() => 'drained' as const), timeout]);
      if (timer) clearTimeout(timer);
      return out;
    },
  };
}

export type SalesNavDispatcher = ReturnType<typeof createSalesNavDispatcher>;
