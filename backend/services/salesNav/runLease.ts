/**
 * THE RUN LEASE (Workstream 4 Control Plane, owner 2026-11-28): one lease with fencing per canonical extraction run
 * (salesnav_extraction_runs, migration 20270315000020). Both browser engines - the Chrome extension and the
 * Playwright worker - hold a run ONLY through this lease; the engine itself is still 073's active_route.
 *
 *   claim     the engine selected for the run (active_route) takes the lease          -> generation + 1
 *   renew     the live holder at the presented generation extends it; a LAPSED lease is never renewed (stop)
 *   release   the holder gives it back (refused while its /next reservation is outstanding) -> generation + 1
 *   handoff   compare-and-set on the observed generation; moves the run to another engine -> generation + 1
 *   reconcile the explicit decision about a page whose outcome is unknown (the only way such a run reopens); a CAS
 *             on the generation the operator inspected (review 3 R3-3)
 *   stop not attempted  the live holder pauses / closes with its reservation NOT attempted (W3): released, never
 *             recorded as uncertain -> generation + 1
 *   select    the Control Plane records the chosen engine and why (salesNavEngineSelection.ts)
 *
 * Every function is a SECURITY DEFINER SQL function taking one row lock; this module only calls them and reads
 * their answer AS an answer (an error, a non-200 or a row that is not the closed shape is 'store_unreadable',
 * never a success). The fencing itself is in the database: every reserve and page record (store.ts) is an UPDATE
 * that names the presented (lease_owner, lease_generation), and a trigger refuses any holder change without a new
 * generation.
 *
 * Certainty: a run's outstanding page is classified with THE shared execution-safety vocabulary
 * (communityAiPersistedStatus.ts SendCertainty / mayAutoResend), read as "was the page read?" - there is no second
 * vocabulary for run pages.
 */
import { createHash, randomBytes } from 'crypto';
import { ownedDbRpc } from '../../db/writeOwner';
import { mayAutoResend, type SendCertainty } from '../communityAiPersistedStatus';
import type { SalesNavCallerContext } from './contract';

export type LeaseEngine = 'extension' | 'rpa';

/**
 * Review 2 S4-4: the reader's LONGEST window between two lease renewals of one page, from the extension's own
 * constants (C:/omnivyra-extension background/li15Worker.js @ ext/ws3-control-plane-20261128: TIMEOUTS, EXTRACT and
 * probeExtract). The server renews at /next and again at /pages; in between the extension:
 *   receives the /next answer           TIMEOUTS.fetchMs    15 s (its fetch timeout)
 *   waits the fixed pacing floor        EXTRACT.paceMs      20 s (waited AFTER /next, before navigating)
 *   renders + extracts (probeExtract)   TIMEOUTS.renderMs   20 s, plus one last attempt that started just before the
 *                                       deadline: TIMEOUTS.tabMs 10 s + TIMEOUTS.renderPollMs 1 s
 *   sends /pages                        TIMEOUTS.fetchMs    15 s
 *   = 81 s. Navigation (chrome.tabs.update/create) does not wait for the load, so it adds no budget of its own.
 */
export const SALESNAV_READER_MAX_PAGE_SECONDS = 81;

/**
 * Default lease length: 110 s.
 *   >= the reader's longest page (81 s) with a 29 s (~35%) margin, so a slow but healthy page never lapses the lease
 *      between /next and /pages (an explicit /lease renew every 30 s adds more - EXTENSION-LEASE-PROTOCOL.md);
 *   <  SALESNAV_RUN_STALE_SECONDS (120): claim and renew set last_activity_at, so while a lease is live the run's
 *      last activity is younger than the TTL, hence younger than the stale window - a live holder is never stale-closed
 *      nor shown stale;
 *   within the SQL bound (10..300 s, salesnav_run_lease_claim / renew).
 */
export const SALESNAV_RUN_LEASE_TTL_SECONDS = 110;

/** What an engine presents on every reserve and page submit. */
export interface RunLease { readonly owner: string; readonly generation: number }

export const LEASE_OUTCOMES = [
  'claimed', 'already_held', 'renewed', 'released', 'handed_off', 'reopened', 'kept_unknown', 'selected', 'recorded',
  // review 2 S4-2: a PAUSED run's uncertain page - cleared (resumable) or the run closed unknown/response_lost
  'cleared', 'closed_unknown',
  // review 3 R3-3 (W3): the live holder stopped with its reservation not attempted
  'released_not_attempted',
  'held_by_other', 'reconciliation_required', 'engine_not_selected', 'run_not_running', 'run_not_found',
  'not_browser_run', 'lease_lost', 'lease_expired', 'not_holder', 'reservation_outstanding', 'generation_mismatch',
  'not_reconcilable', 'page_mismatch', 'member_has_open_run', 'lease_held', 'run_not_open', 'run_not_queued',
  'engine_invalid', 'owner_invalid', 'ttl_invalid', 'actor_required', 'resolution_invalid', 'reason_invalid',
  'detail_invalid',
] as const;
export type LeaseOutcome = (typeof LEASE_OUTCOMES)[number];

export interface LeaseAnswer {
  readonly outcome: LeaseOutcome | 'store_unreadable';
  readonly generation: number | null;
  readonly expiresAt: string | null;
  readonly engine: LeaseEngine | null;
}

type DbResult = { data?: unknown; error?: unknown; status?: number };
export interface RunLeaseDeps {
  readonly rpc?: (fn: string, args: Record<string, unknown>) => PromiseLike<DbResult>;
}

const UNREADABLE: LeaseAnswer = { outcome: 'store_unreadable', generation: null, expiresAt: null, engine: null };
const OWNER_SHAPE = /^(ext|wkr):[A-Za-z0-9._-]{1,120}$/;

/** bigint arrives as a JSON number (PostgREST) or a decimal string (node-postgres): both, nothing else. */
function generationOf(v: unknown): number | null | undefined {
  if (v === null) return null;
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return v;
  if (typeof v === 'string' && /^\d{1,15}$/.test(v)) return Number(v);
  return undefined;
}

async function call(fn: string, args: Record<string, unknown>, deps: RunLeaseDeps): Promise<LeaseAnswer> {
  let r: DbResult;
  try { r = await (deps.rpc ?? ownedDbRpc)(fn, args); } catch { return UNREADABLE; }
  if (!r || r.error || r.status !== 200 || !Array.isArray(r.data) || r.data.length !== 1) return UNREADABLE;
  const row = r.data[0] as Record<string, unknown>;
  if (!(LEASE_OUTCOMES as readonly string[]).includes(String(row.outcome))) return UNREADABLE;
  const generation = generationOf(row.generation);
  if (generation === undefined) return UNREADABLE;
  const engine = row.engine === 'extension' || row.engine === 'rpa' ? row.engine : null;
  const expiresAt = typeof row.expires_at === 'string' ? row.expires_at
    : row.expires_at instanceof Date ? row.expires_at.toISOString() : null;
  return { outcome: row.outcome as LeaseOutcome, generation, expiresAt, engine };
}

/** A presented lease is well-formed (shape only - ownership is the database's answer). */
export function isRunLease(v: unknown): v is RunLease {
  if (!v || typeof v !== 'object') return false;
  const l = v as Record<string, unknown>;
  return typeof l.owner === 'string' && OWNER_SHAPE.test(l.owner)
    && typeof l.generation === 'number' && Number.isSafeInteger(l.generation) && l.generation >= 1;
}

/**
 * Review 2 S4-5: the per-CLAIMANT instance id. One verified session (or one worker process) may run more than one
 * loop - two extension tabs / service-worker revivals sharing a session, two drives in one worker. The owner therefore
 * names the CLAIMANT, not just the session: a second loop with the same session but another instance id is a
 * different holder and is refused (held_by_other) while the first one's lease is live. The extension sends its own
 * instance id (EXTENSION-LEASE-PROTOCOL.md: random per extraction loop); it is only an input to a one-way hash.
 */
export const LEASE_INSTANCE_SHAPE = /^[A-Za-z0-9_-]{8,64}$/;
export const isLeaseInstance = (v: unknown): v is string => typeof v === 'string' && LEASE_INSTANCE_SHAPE.test(v);

/**
 * The lease owner of an EXTENSION claimant: derived server-side from the VERIFIED session (never from a body) PLUS the
 * claimant's instance id (S4-5). A one-way hash - neither the session nonce nor the instance id is stored or logged.
 * Without an instance the value is the session-only owner (in-process callers and tests); the HTTP routes always
 * require one (extensionRoutes.leaseOf): a malformed instance yields null, which no lease function accepts.
 */
type ExtLeaseSession = { userId: string; orgId: string; expiresAt: number; hmacNonce?: string };
export function extensionLeaseOwner(s: ExtLeaseSession): string;
export function extensionLeaseOwner(s: ExtLeaseSession, instance: unknown): string | null;
export function extensionLeaseOwner(s: ExtLeaseSession, instance?: unknown): string | null {
  if (instance !== undefined && !isLeaseInstance(instance)) return null;
  const h = createHash('sha256')
    .update(`omnivyra.salesnav.lease.ext.v1\n${s.orgId}\n${s.userId}\n${s.expiresAt}\n${s.hmacNonce ?? ''}`
      + (instance === undefined ? '' : `\ninstance\n${instance}`))
    .digest('hex');
  return `ext:${h.slice(0, 40)}`;
}

/**
 * The lease owner of a WORKER process: the worker id plus a per-PROCESS boot nonce, so a restarted worker is a
 * different holder (its pre-crash self can never share its generation). Null when either part is malformed.
 * driveRunUnderLease appends a per-DRIVE instance (S4-5), so two drives in one process are two holders.
 */
export function workerLeaseOwner(workerId: string, bootNonce: string): string | null {
  const owner = `wkr:${workerId}.${bootNonce}`;
  return /^[A-Za-z0-9_-]{1,60}$/.test(workerId) && /^[A-Za-z0-9_-]{6,40}$/.test(bootNonce) && OWNER_SHAPE.test(owner)
    ? owner : null;
}

/** A claimant-scoped owner: `<owner>.<instance>` (S4-5); null when the result is not a valid owner. */
export function instanceLeaseOwner(owner: string, instance: string = randomBytes(6).toString('hex')): string | null {
  const o = `${owner}.${instance}`;
  return isLeaseInstance(instance) && OWNER_SHAPE.test(owner) && OWNER_SHAPE.test(o) ? o : null;
}

const ttl = (n?: number) => n ?? SALESNAV_RUN_LEASE_TTL_SECONDS;

export function claimRunLease(
  ctx: SalesNavCallerContext, runId: string, input: { engine: LeaseEngine; owner: string; ttlSeconds?: number },
  deps: RunLeaseDeps = {},
): Promise<LeaseAnswer> {
  return call('salesnav_run_lease_claim', {
    p_run_id: runId, p_organization_id: ctx.organizationId, p_engine: input.engine, p_owner: input.owner,
    p_ttl_seconds: ttl(input.ttlSeconds),
  }, deps);
}

export function renewRunLease(
  ctx: SalesNavCallerContext, runId: string, lease: RunLease, deps: RunLeaseDeps = {}, ttlSeconds?: number,
): Promise<LeaseAnswer> {
  return call('salesnav_run_lease_renew', {
    p_run_id: runId, p_organization_id: ctx.organizationId, p_owner: lease.owner, p_generation: lease.generation,
    p_ttl_seconds: ttl(ttlSeconds),
  }, deps);
}

export function releaseRunLease(
  ctx: SalesNavCallerContext, runId: string, lease: RunLease, deps: RunLeaseDeps = {},
): Promise<LeaseAnswer> {
  return call('salesnav_run_lease_release', {
    p_run_id: runId, p_organization_id: ctx.organizationId, p_owner: lease.owner, p_generation: lease.generation,
  }, deps);
}

export function handoffRunLease(
  ctx: SalesNavCallerContext, runId: string,
  input: { expectedGeneration: number; fromOwner: string | null; toEngine: LeaseEngine; toOwner: string | null; ttlSeconds?: number },
  deps: RunLeaseDeps = {},
): Promise<LeaseAnswer> {
  return call('salesnav_run_lease_handoff', {
    p_run_id: runId, p_organization_id: ctx.organizationId, p_expected_generation: input.expectedGeneration,
    p_from_owner: input.fromOwner, p_to_engine: input.toEngine, p_to_owner: input.toOwner,
    p_ttl_seconds: ttl(input.ttlSeconds),
  }, deps);
}

/**
 * Only these two resolutions exist; 'confirmed_not_sent' is the one that reopens a run (mayAutoResend's class). QA I-1
 * (owner rule D3): it reopens an unknown/response_lost run PAUSED (paused_engine_unavailable / lease_unconfirmed), never
 * 'running' - an operator resolution does not trigger a read; the customer's resume (resumeExtraction: governance +
 * entitlement) or a Control Tower re-selection does.
 */
export type PageResolution = Extract<SendCertainty, 'confirmed_not_sent' | 'outcome_unknown'>;

export function reconcileRunPage(
  ctx: SalesNavCallerContext, runId: string,
  input: {
    actor: string; pageIndex: number; resolution: PageResolution;
    /** Review 3 R3-3: the run's lease_generation the operator inspected - a run that changed since is refused. */
    expectedGeneration: number;
  },
  deps: RunLeaseDeps = {},
): Promise<LeaseAnswer> {
  return call('salesnav_run_lease_reconcile', {
    p_run_id: runId, p_organization_id: ctx.organizationId, p_actor: input.actor, p_page_index: input.pageIndex,
    p_resolution: input.resolution, p_expected_generation: input.expectedGeneration,
  }, deps);
}

/** The engine-reported stops a not-attempted release may carry (the pause, and the route-reportable closes). */
export type NotAttemptedStopStatus = 'auth_expired' | 'paused_engine_unavailable' | 'rate_limited' | 'refused' | 'failed';

/**
 * Review 3 R3-3 (wire contract W3): the LIVE holder stops the run - an auth_expired pause or a route-reportable close -
 * with its outstanding reservation NOT ATTEMPTED (it proves it never navigated to that page). The reservation and the
 * lease are released in one locked update (generation + 1), so the page is not recorded as uncertain. Anything but
 * 'released_not_attempted' changed nothing: the caller falls back to the ordinary stop (uncertain - fail safe).
 */
export function stopRunNotAttempted(
  ctx: SalesNavCallerContext, runId: string,
  input: { lease: RunLease; pageIndex: number; status: NotAttemptedStopStatus; code: string; retryAfterAt?: string | null },
  deps: RunLeaseDeps = {},
): Promise<LeaseAnswer> {
  return call('salesnav_run_lease_stop_not_attempted', {
    p_run_id: runId, p_organization_id: ctx.organizationId, p_owner: input.lease.owner, p_generation: input.lease.generation,
    p_page_index: input.pageIndex, p_status: input.status, p_code: input.code, p_retry_after_at: input.retryAfterAt ?? null,
  }, deps);
}

export type EngineSelectionReason = 'extension_eligible' | 'playwright_eligible' | 'customer_intervention_required';

export function selectRunEngine(
  ctx: SalesNavCallerContext, runId: string,
  input: { engine: LeaseEngine | null; reason: EngineSelectionReason; detail: string | null },
  deps: RunLeaseDeps = {},
): Promise<LeaseAnswer> {
  return call('salesnav_run_select_engine', {
    p_run_id: runId, p_organization_id: ctx.organizationId, p_engine: input.engine, p_reason: input.reason,
    p_detail: input.detail,
  }, deps);
}

/** The run fields the page-certainty classification reads. */
export interface RunLeaseView {
  readonly status: string;
  readonly pending_page_index: number | null;
  readonly lease_owner: string | null;
  readonly lease_expires_at: string | null;
  readonly uncertain_page_index: number | null;
}

/**
 * Was the run's current page READ? - in the shared vocabulary:
 *   in_flight           a page is reserved and its holder's lease is live (it may be reading right now);
 *   outcome_unknown     a page is reserved and the lease lapsed, or the run was closed unknown with a recorded
 *                       uncertain page, or closed 'unknown' at all: the page may have been read;
 *   confirmed_not_sent  no page is reserved: no engine has been issued a page, so none can be mid-read.
 * Only confirmed_not_sent may be handed to another engine without a human (mayAutoResend).
 */
export function classifyRunPageCertainty(run: RunLeaseView, nowMs: number): SendCertainty {
  if (run.uncertain_page_index !== null && run.uncertain_page_index !== undefined) return 'outcome_unknown';
  if (run.status === 'unknown') return 'outcome_unknown';
  if (run.pending_page_index !== null && run.pending_page_index !== undefined) {
    const exp = Date.parse(String(run.lease_expires_at ?? ''));
    return run.lease_owner && Number.isFinite(exp) && exp > nowMs ? 'in_flight' : 'outcome_unknown';
  }
  return 'confirmed_not_sent';
}

/** The single automatic-handoff rule: only a run whose page provably was not read. */
export function mayHandOffAutomatically(run: RunLeaseView, nowMs: number): boolean {
  return mayAutoResend(classifyRunPageCertainty(run, nowMs));
}
