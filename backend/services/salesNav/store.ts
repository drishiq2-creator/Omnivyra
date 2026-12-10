/**
 * Sales Navigator SHARED CONTRACT - the server-side store (c6). Implements the contract's member binding, run
 * lifecycle and quota reservation against migrations 073 (salesnav_member_owner / salesnav_member_bindings /
 * salesnav_extraction_runs), 074 (salesnav_daily_quota) and 20270316000050 (salesnav_allowance_reserve / _status:
 * the account allowance AND the company aggregate, consumed atomically and idempotently per reservation key). Route owners (a9 extension, 89 RPA, c6 API
 * vendors) CALL these; they never write the tables.
 *
 * Rules held here, for every transport:
 *  - ONE company per LinkedIn member (b3 ruling A): a member another company owns is refused, never shared.
 *  - Every read of a table is checked as an ANSWER: an error, a non-2xx status or a non-array is a failure, never
 *    "no row" (a null error is not an answer).
 *  - Quota fails CLOSED: any error grants 0. The cap is consumed on reserve and never refunded.
 *  - A run moves only along the contract's closed (status, code) sets; every update is guarded on the state it
 *    expects (status + next_page_index), and a guard that matches no row is reported, never assumed.
 *  - vendor_cursor (an opaque vendor paging token that may encode the search) is never logged and never returned in
 *    a status payload (toRunStatusView omits it).
 */
import { ownedDbRpc, ownedDbTable } from '../../db/writeOwner';
// Round 4 (Agent B): the internal run-transition event (emit lines only; a no-op while the workflow runtime is off)
import { emitRunTransition } from '../orchestration/distributed/domain/browserExtractionRunEvents';
import {
  cooldownEndOf, MEMBER_COOLDOWN_READ_TIMEOUT_MS, readCooldownSignals, recordMemberCooldownSignal, resolveAuditCompany, signalEndOf,
} from './memberCooldown';
import {
  canonicalMemberId, effectiveRunStatus, isAllowedClose, isAllowedPause, isRepeatedPage, parseListTotal,
  parseSalesNavUrl, SALESNAV_ACCOUNT_DAILY_CEILING, SALESNAV_ALLOWANCE_UNIT, SALESNAV_OPEN_STATUSES, SALESNAV_RESUMABLE_STATUSES, SALESNAV_RUN_STALE_SECONDS,
  type SalesNavCallerContext, type SalesNavResumableStatus, type SalesNavRunStatus, type SalesNavTerminalStatus,
  type SalesNavTransport, type SalesNavUrlKind, type SalesNavUrlRefusal,
} from './contract';

const OWNER = 'salesnav_member_owner';
const BINDINGS = 'salesnav_member_bindings';
const RUNS = 'salesnav_extraction_runs';
/**
 * 20270316000050 (round32 Package G, the revised allowance; supersedes the never-applied 040): consumes the 074
 * per-account count AND the company count in ONE transaction, idempotently per reservation key. The member-only 074
 * function is NOT a fallback: it sees neither eligibility nor the company allowance, so a missing function (migration
 * not applied) grants 0 like any other error.
 */
const RESERVE = 'salesnav_allowance_reserve';
const STATUS = 'salesnav_allowance_status';
/** The database's reservation-key shape (salesnav_allowance_reservations_key_shape). */
const RESERVATION_KEY = /^[a-z][a-z_]{2,39}:[A-Za-z0-9._:-]{1,200}$/;
/** 073's bound on seen_lead_keys. */
export const MAX_SEEN_LEAD_KEYS = 10_000;

type DbResult = { data?: unknown; error?: unknown; status?: number; count?: number | null };

export interface SalesNavStoreDeps {
  readonly table?: (name: string) => any;
  /**
   * Which member a user has bound for a transport. Default: this store's bindings. The routes pass the EXTENSION
   * binding port (memberBinding.ts) so the path-1 / path-2 switch is one line, never a per-route choice.
   */
  readonly memberFor?: (org: string, userId: string, transport: SalesNavTransport) => Promise<string | null | 'unreadable'>;
  /** Is the member bound for the transport by ANY user of the company (resume, quota). Same port as memberFor. */
  readonly boundInCompany?: (org: string, transport: SalesNavTransport, member: string) => Promise<boolean | 'unreadable'>;
  readonly rpc?: (fn: string, args: Record<string, unknown>) => PromiseLike<DbResult>;
  readonly now?: () => Date;
  /** The delay before re-checking a missing quota function (G delta1 N-3). Default: a real timer. Tests inject. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** The bound of the cancel's cool-down-signal check (default MEMBER_COOLDOWN_READ_TIMEOUT_MS). Tests inject. */
  readonly cooldownTimeoutMs?: number;
}

/** G delta1 N-3: how long to wait before confirming a "function not found" (PostgREST reloads its schema cache). */
export const QUOTA_FUNCTION_RECHECK_MS = 750;

const errCode = (r: DbResult): string | null =>
  (r.error && typeof r.error === 'object' ? String((r.error as { code?: unknown }).code ?? '') : '') || null;

/** Rows, or null when the result is not an answer. */
function rowsOf(r: DbResult): Array<Record<string, unknown>> | null {
  if (r.error || (r.status !== 200 && r.status !== 201 && r.status !== 206) || !Array.isArray(r.data)) return null;
  return r.data as Array<Record<string, unknown>>;
}

/** PostgREST "function not found" (PGRST202) or PostgreSQL undefined_function (42883): the RPC does not exist. */
function functionMissing(r: DbResult | null | undefined): boolean {
  const code = (r?.error as { code?: unknown } | null | undefined)?.code;
  return code === 'PGRST202' || code === '42883';
}

export class SalesNavStoreError extends Error {
  constructor(readonly code: string) { super(`salesnav_store:${code}`); }
}

const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

// -- member binding ---------------------------------------------------------------------------------------------

export type BindOutcome =
  | { readonly bound: true }
  | { readonly bound: false; readonly reason: 'no_user' | 'member_unresolved' | 'member_owned_by_another_company'
      | 'account_binding_conflict' | 'store_unreadable' };

/**
 * Bind the CALLING USER's LinkedIn member for a transport (a9's model: one active member per (company, user,
 * transport)). Claims company ownership of the member first (refused when another company owns it - b3 ruling A),
 * then records the binding. A DIFFERENT member for an existing (company, user, transport) binding is refused
 * (account_binding_conflict, 409) - never silently replaced; an admin revokes first. Re-binding the same member is a
 * no-op success. An ownership claimed by THIS call for a conflicting member is released again.
 */
export async function bindSalesNavMember(
  ctx: SalesNavCallerContext, transport: SalesNavTransport, rawMemberId: unknown, deps: SalesNavStoreDeps = {},
): Promise<BindOutcome> {
  const table = deps.table ?? ownedDbTable;
  if (!ctx.initiatedBy) return { bound: false, reason: 'no_user' };
  const member = canonicalMemberId(rawMemberId);
  if (!member) return { bound: false, reason: 'member_unresolved' };

  const existing = rowsOf(await table(BINDINGS).select('member_id')
    .eq('organization_id', ctx.organizationId).eq('user_id', ctx.initiatedBy).eq('transport', transport).limit(1));
  if (!existing) return { bound: false, reason: 'store_unreadable' };
  const current = existing[0]?.member_id;
  if (typeof current === 'string') {
    return current === member ? { bound: true } : { bound: false, reason: 'account_binding_conflict' };
  }

  let claimedNow = false;
  const claim = await table(OWNER).insert({ member_id: member, organization_id: ctx.organizationId });
  if (claim.error) {
    if (errCode(claim) !== '23505') return { bound: false, reason: 'store_unreadable' };
    const owner = rowsOf(await table(OWNER).select('organization_id').eq('member_id', member).limit(1));
    if (!owner || owner.length !== 1) return { bound: false, reason: 'store_unreadable' };
    if (owner[0].organization_id !== ctx.organizationId) return { bound: false, reason: 'member_owned_by_another_company' };
  } else {
    claimedNow = true;
  }

  const ins = await table(BINDINGS).insert({
    organization_id: ctx.organizationId, user_id: ctx.initiatedBy, transport, member_id: member,
    bound_at: new Date().toISOString(),
  });
  if (ins.error) {
    // a concurrent bind for the same (company, user, transport) won: report it as the conflict it is, and give back
    // an ownership this call created - ONLY through the 090 release (lock, check, delete in the database). Never a raw
    // DELETE: bindings FK to the owner ON DELETE CASCADE, so a delete here could take another user's binding of the
    // member written meanwhile. Unavailable -> the claim is kept (fail closed; the member stays this company's).
    if (claimedNow) {
      const given = await releaseMemberOwner(ctx.organizationId, member, deps);
      // G N-1: never silent - an unanswered release may have committed; a refused one kept the claim (both logged, ids only)
      if (given === 'unknown' || given === 'unavailable') {
        console.warn('[salesnav] bind give-back release not confirmed', { outcome: given, organization_id: ctx.organizationId, member_id: member });
      }
      // G NB-5: an UNKNOWN give-back (it may have committed) is AUDITED, not only logged - ids only. Fail-safe: an audit
      // failure is logged and never changes the bind's answer.
      if (given === 'unknown') await auditGiveBackUnknown(ctx.organizationId, member, table);
    }
    return { bound: false, reason: errCode(ins) === '23505' ? 'account_binding_conflict' : 'store_unreadable' };
  }
  return { bound: true };
}

/**
 * G NB-5: audit salesnav_member.owner_release_unknown for the bind give-back, through the store's own table (the same
 * audit_events row shape as auditEventService.recordAuditEvent). company_id is resolved like the routes do
 * (resolveAuditCompany; unreadable / not a company -> null, the ids stay in the metadata). Never throws.
 */
async function auditGiveBackUnknown(organizationId: string, member: string, table: (name: string) => any): Promise<void> {
  try {
    const company = await resolveAuditCompany(organizationId, table);
    const r = await table('audit_events').insert({
      company_id: company === 'unreadable' ? null : company, actor_user_id: null, actor_type: 'system',
      action: 'salesnav_member.owner_release_unknown', resource_type: 'salesnav_member', resource_id: member, severity: 'warning',
      metadata: { organization_id: organizationId, member_id: member, source: 'bind_give_back' },
    });
    if (!r || r.error) console.warn('[salesnav] give-back audit not recorded', { organization_id: organizationId, member_id: member });
  } catch {
    console.warn('[salesnav] give-back audit not recorded', { organization_id: organizationId, member_id: member });
  }
}

/**
 * 20270316000090: release the company's ownership of a member ONLY when no binding of it remains in the company. The
 * database function locks the owner row (FOR UPDATE: it waits for an in-flight binding insert), checks, and deletes in one
 * transaction; it never touches another company's row ('other_company').
 * G N-1 (lost-response rule): 'unavailable' = the database ANSWERED with an error (a coded error with an HTTP status:
 * the function is missing, not permitted, or failed) - nothing was committed, the owner row is kept. 'unknown' = no answer
 * (a throw, no response, an uncoded / status-0 error, or an answer outside the closed set): the release MAY have committed.
 * The caller must say so and audit it, never report it as "kept" or "released".
 */
export type OwnerReleaseOutcome = 'released' | 'in_use' | 'absent' | 'other_company' | 'unavailable' | 'unknown';
const OWNER_RELEASE_ANSWERS: readonly OwnerReleaseOutcome[] = ['released', 'in_use', 'absent', 'other_company'];

/**
 * G N-1: did a PostgREST call get an ANSWER? 'refused' = a coded error that came back with an HTTP status (the database or
 * PostgREST answered: nothing committed); 'lost' = no usable answer (thrown, missing, uncoded or status 0) - the write may
 * or may not have happened; 'answered' = no error.
 */
export function answerKind(r: unknown): 'answered' | 'refused' | 'lost' {
  if (!r || typeof r !== 'object') return 'lost';
  const res = r as { error?: unknown; status?: unknown };
  if (!res.error) return 'answered';
  const code = typeof (res.error as { code?: unknown })?.code === 'string' ? String((res.error as { code: string }).code) : '';
  const status = typeof res.status === 'number' ? res.status : 0;
  return code && status > 0 ? 'refused' : 'lost';
}

/** 080 NB-3: the database answered "no such function" (PGRST202 / 42883) - e.g. 080 not applied yet. */
export function rpcFunctionMissing(r: unknown): boolean {
  return functionMissing(r as DbResult);
}

/** The default delay before re-checking a "function not found" (G delta1 N-3 / G NB-3). */
export const realSleep = (ms: number): Promise<void> => new Promise<void>((res) => setTimeout(res, ms));

export async function releaseMemberOwner(organizationId: string, member: string, deps: SalesNavStoreDeps = {}): Promise<OwnerReleaseOutcome> {
  const call = async (): Promise<{ r: unknown } | null> => {
    try { return { r: await (deps.rpc ?? ownedDbRpc)('salesnav_release_member_owner', { p_member: member, p_org: organizationId }) }; } catch { return null; }
  };
  let got = await call();
  // G NB-3 (round 2): a "function not found" may be a STALE schema cache while 090 IS applied - re-checked once after
  // QUOTA_FUNCTION_RECHECK_MS (the same rule as the quota reserve). Still missing -> 'unavailable' (the owner row is kept;
  // never 'released'); the retry's own answer decides otherwise.
  if (got && answerKind(got.r) === 'refused' && functionMissing(got.r as DbResult)) {
    await (deps.sleep ?? realSleep)(QUOTA_FUNCTION_RECHECK_MS);
    got = await call();
  }
  if (!got) return 'unknown';
  const r = got.r;
  const kind = answerKind(r);
  if (kind === 'lost') return 'unknown';
  if (kind === 'refused') return 'unavailable';
  const v = (r as { data?: unknown }).data;
  return typeof v === 'string' && (OWNER_RELEASE_ANSWERS as readonly string[]).includes(v) ? (v as OwnerReleaseOutcome) : 'unknown';
}

/** The member a USER of the company has bound for a transport: the id, null when none, or 'unreadable'. */
export async function boundMember(
  org: string, userId: string, transport: SalesNavTransport, deps: SalesNavStoreDeps = {},
): Promise<string | null | 'unreadable'> {
  const table = deps.table ?? ownedDbTable;
  const rows = rowsOf(await table(BINDINGS).select('member_id')
    .eq('organization_id', org).eq('user_id', userId).eq('transport', transport).limit(1));
  if (!rows) return 'unreadable';
  const id = rows[0]?.member_id;
  return typeof id === 'string' ? id : null;
}

/** Is the member bound for the transport by ANY user of the company? (resume, quota, the handoff continuation) */
export async function memberBoundInCompany(
  org: string, transport: SalesNavTransport, member: string, deps: SalesNavStoreDeps = {},
): Promise<boolean | 'unreadable'> {
  const table = deps.table ?? ownedDbTable;
  const rows = rowsOf(await table(BINDINGS).select('user_id')
    .eq('organization_id', org).eq('transport', transport).eq('member_id', member).limit(1));
  if (!rows) return 'unreadable';
  return rows.length === 1;
}

// -- runs -------------------------------------------------------------------------------------------------------

export type StartRunOutcome =
  | { readonly runId: string; readonly kind: SalesNavUrlKind; readonly canonicalUrl: string; readonly memberId: string }
  | { readonly refused: SalesNavUrlRefusal | 'gate_closed' | 'member_unresolved' | 'run_already_open' | 'store_unreadable'
      // 20270315000080 (Control Tower): a KEYED submission whose key already names a run (a concurrent retry won), or
      // a keyed submission before 080 is applied (no idempotency possible: nothing is created)
      | 'submission_key_exists' | 'idempotency_unavailable' };

/**
 * 20270315000080: who submitted a run, as recorded on it (all optional; NULL on rows created before 080). The key is
 * the Control Tower's hash (salesNavEngineSelection.submissionKeyFor) - never a user, member or URL.
 */
export interface RunSubmissionColumns {
  readonly submission_key: string | null;
  readonly submission_source: 'manual' | 'workflow' | null;
  readonly execution_mode: 'interactive' | 'unattended' | null;
  readonly workflow_execution_id: string | null;
  readonly workflow_step_id: string | null;
}
const SUBMISSION_COLUMNS = 'submission_key, submission_source, execution_mode, workflow_execution_id, workflow_step_id';
const SUBMISSION_KEY_INDEX = 'salesnav_extraction_runs_submission_key_uq';
/** PostgREST / Postgres "that column does not exist" (080 not applied). */
const missingColumnErr = (r: DbResult): boolean => { const c = errCode(r); return c === 'PGRST204' || c === '42703'; };
/** A 23505 on the 080 submission-key index (not the 073 one-open-run index): the message/details name the index. */
const onSubmissionKeyIndex = (r: DbResult): boolean => {
  const e = r.error as { message?: unknown; details?: unknown } | null;
  return [e?.message, e?.details].some((v) => typeof v === 'string' && v.includes(SUBMISSION_KEY_INDEX));
};

/**
 * Start a run for the STARTING USER's bound member. The caller has ALREADY passed the route gate (salesNavRouteGate).
 * A stale 'running' run for the member is closed unknown/run_stale first (lazy, no cron), which frees the member's
 * one-open-run slot; any other open run (queued, running and fresh, or paused) refuses with run_already_open.
 */
export async function startSalesNavRun(
  ctx: SalesNavCallerContext,
  input: {
    transport: SalesNavTransport; url: unknown;
    /**
     * Control Plane (20270315000020): start the run 'queued' - nothing may execute it until
     * salesnav_run_select_engine records an engine (queued -> running). Default: 'running' (unchanged).
     */
    queued?: boolean;
    /** Control Tower: the run id chosen before the insert (the entitlement request key names it). Default: the DB's. */
    id?: string;
    /** Control Tower (20270315000080): the submission identity recorded on the run. */
    submission?: RunSubmissionColumns;
  },
  deps: SalesNavStoreDeps = {},
): Promise<StartRunOutcome> {
  const table = deps.table ?? ownedDbTable;
  const now = (deps.now ?? (() => new Date()))();
  const parsed = parseSalesNavUrl(input.url);
  // `'refused' in`, not `!parsed.ok`: tsconfig.json:11 is "strict": false (repo-wide), so a boolean-literal
  // discriminant does NOT narrow a union here - do not 'simplify' back to `!parsed.ok`.
  if ('refused' in parsed) return { refused: parsed.refused };
  if (!ctx.initiatedBy) return { refused: 'member_unresolved' };
  const member = deps.memberFor
    ? await deps.memberFor(ctx.organizationId, ctx.initiatedBy, input.transport)
    : await boundMember(ctx.organizationId, ctx.initiatedBy, input.transport, deps);
  if (member === 'unreadable') return { refused: 'store_unreadable' };
  if (!member) return { refused: 'member_unresolved' };

  // lazy stale close (contract v1.2): a 'running' row idle for SALESNAV_RUN_STALE_SECONDS - and (review 2 S4-9) a
  // 'queued' one: a Control Plane run left waiting for customer intervention executes nothing, but it holds the
  // member's one-open-run slot; once it has waited the same window, a new start for the member closes it the same
  // way (unknown/run_stale - "no page result within the window"; no status added). A live lease is never stale: claim
  // and renew are activity and the lease TTL is shorter than the window (runLease.ts, S4-4). A lease-managed run with
  // a page reserved becomes unknown/response_lost with the page recorded (20270315000020 trigger, S4-2).
  const staleBefore = new Date(now.getTime() - SALESNAV_RUN_STALE_SECONDS * 1000).toISOString();
  const stale = await table(RUNS).update({
    status: 'unknown', status_code: 'run_stale', closed_at: now.toISOString(), updated_at: now.toISOString(),
    pending_page_index: null, pending_granted: null, 
  }).eq('member_id', member).in('status', STALE_CLOSABLE).lt('last_activity_at', staleBefore);
  if (stale.error) return { refused: 'store_unreadable' };

  const base = {
    ...(input.id ? { id: input.id } : {}),
    organization_id: ctx.organizationId, transport: input.transport, member_id: member,
    url_kind: parsed.kind, canonical_url: parsed.canonicalUrl, status: input.queued ? 'queued' : 'running',
    initiated_by: ctx.initiatedBy,
    last_activity_at: now.toISOString(),
    // the handoff holder: a browser-route run starts held by its own route; API routes have none (073 CHECK)
    active_route: input.transport === 'extension' || input.transport === 'rpa' ? input.transport : null,
  };
  let ins = await table(RUNS).insert(input.submission ? { ...base, ...input.submission } : base).select('id');
  // 20270315000080 not applied: a KEYED submission cannot be made idempotent - refuse, nothing created (retryable);
  // a key-less one is today's run and is created without the submission columns
  if (ins.error && input.submission && missingColumnErr(ins)) {
    if (input.submission.submission_key) return { refused: 'idempotency_unavailable' };
    ins = await table(RUNS).insert(base).select('id');
  }
  if (ins.error) {
    if (errCode(ins) !== '23505') return { refused: 'store_unreadable' };
    return { refused: input.submission?.submission_key && onSubmissionKeyIndex(ins) ? 'submission_key_exists' : 'run_already_open' };
  }
  const rows = rowsOf(ins);
  const id = rows?.[0]?.id;
  if (typeof id !== 'string') return { refused: 'store_unreadable' };
  return { runId: id, kind: parsed.kind, canonicalUrl: parsed.canonicalUrl, memberId: member };
}

/** The open statuses the lazy stale close may end (review 2 S4-9: queued too). Paused runs wait for the user. */
const STALE_CLOSABLE = ['running', 'queued'];

/**
 * Would startSalesNavRun's lazy stale close end this open run? (review 2 S4-9) - so a caller that FOUND the run first
 * (the Control Plane's findOpenRun) treats it the same way instead of refusing run_already_open forever.
 */
export function isStaleOpenRun(run: Pick<SalesNavRunRow, 'status' | 'last_activity_at'>, now: Date): boolean {
  if (!STALE_CLOSABLE.includes(run.status)) return false;
  const last = Date.parse(String(run.last_activity_at ?? ''));
  return !Number.isFinite(last) || now.getTime() - last > SALESNAV_RUN_STALE_SECONDS * 1000;
}

/** The columns a run READ uses. vendor_cursor is read only by the transport that pages with it (runCursor). */
const RUN_COLUMNS = 'id, organization_id, transport, member_id, url_kind, canonical_url, status, status_code, '
  + 'next_page_index, list_total, total_unreliable, last_has_next_page, pages_read, leads_read, accepted, rejected, '
  + 'created_count, updated_count, held_for_review, skipped_duplicates, dropped, quota_refused, seen_lead_keys, '
  + 'retry_after_at, created_at, last_activity_at, closed_at, active_route, pending_page_index, pending_granted, '
  // 20270315000020: the run lease (fencing) and the Control Plane's recorded engine choice
  + 'lease_owner, lease_generation, lease_expires_at, uncertain_page_index, engine_selection_reason, '
  + 'engine_selection_detail, engine_selected_at, '
  // P0-5: the run's user (073; written by startSalesNavRun) - the lease and legacy driving are bound to it
  + 'initiated_by';

export interface SalesNavRunRow {
  readonly id: string;
  readonly organization_id: string;
  /** The Omnivyra user who owns the run (073 initiated_by; null on a run created without a user). P0-5. */
  readonly initiated_by?: string | null;
  readonly transport: SalesNavTransport;
  readonly member_id: string;
  readonly url_kind: SalesNavUrlKind;
  readonly canonical_url: string;
  readonly status: SalesNavRunStatus;
  readonly status_code: string | null;
  readonly next_page_index: number;
  readonly list_total: number | null;
  readonly total_unreliable: boolean;
  readonly last_has_next_page: boolean | null;
  readonly pages_read: number;
  readonly leads_read: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly created_count: number;
  readonly updated_count: number;
  readonly held_for_review: number;
  readonly skipped_duplicates: number;
  readonly dropped: number;
  readonly quota_refused: number;
  readonly seen_lead_keys: readonly string[];
  readonly retry_after_at: string | null;
  readonly created_at: string;
  readonly last_activity_at: string;
  readonly closed_at: string | null;
  /** The browser route currently holding the run (extension | rpa); null for API transports. */
  readonly active_route: 'extension' | 'rpa' | null;
  /** The /next reservation outstanding for the page about to be read (both or neither). */
  readonly pending_page_index: number | null;
  readonly pending_granted: number | null;
  /** 20270315000020: the engine INSTANCE holding the run lease ('ext:...' | 'wkr:...'), null when none. */
  readonly lease_owner: string | null;
  /** The fencing generation (+1 on every change of holder). bigint: a JSON number from PostgREST. */
  readonly lease_generation: number;
  readonly lease_expires_at: string | null;
  /** The page whose reservation outlived its lease (unknown/response_lost only); cleared only by reconciliation. */
  readonly uncertain_page_index: number | null;
  readonly engine_selection_reason: string | null;
  readonly engine_selection_detail: string | null;
  readonly engine_selected_at: string | null;
}

/**
 * The (owner, generation) a browser engine presents. Every guarded write that carries one ALSO matches
 * lease_owner + lease_generation + an unexpired lease, so a holder that lost the lease (a handoff, a release, an
 * uncertain close, a reconciliation - each bumps the generation in SQL) changes NO row: it is fenced.
 */
export interface SalesNavLeaseFence { readonly owner: string; readonly generation: number }

/**
 * Review 2 S4-1 (rollout): the guard an engine write carries on a LEGACY run - a run no lease was ever taken on
 * (lease_generation = 0; see loop.ts isLeaseManaged). Today's extension builds speak no lease protocol, so their runs
 * keep exactly the pre-lease behaviour, but the write still names generation 0: once anyone claims the run (generation
 * >= 1, and the trigger never lets it decrease) a legacy writer that loaded it before the claim changes NO row. A
 * lease-managed run therefore never falls back to legacy, even across that race.
 */
export const LEGACY_UNLEASED = Object.freeze({ legacy: true as const });
export type SalesNavEngineFence = SalesNavLeaseFence | typeof LEGACY_UNLEASED;

/**
 * Review 2 S4-11: the expiry predicate compares the DATABASE's lease_expires_at with the APP clock. That is the safe
 * direction only: a skewed app clock can make a live holder look lapsed (its write changes no row and it must stop),
 * never a superseded holder look current - superseding is the generation compare, which involves no clock at all.
 */
function fenced(q: any, fence: SalesNavEngineFence | undefined, nowIso: string): any {
  if (!fence) return q;
  if ('legacy' in fence) return q.eq('lease_generation', 0);
  return q.eq('lease_owner', fence.owner).eq('lease_generation', fence.generation).gt('lease_expires_at', nowIso);
}

/** A write that THROWS (the client, the network) is not an answer: it is 'unreadable', never a success. */
async function answerOf(q: PromiseLike<DbResult>): Promise<DbResult | null> {
  try { return await q; } catch { return null; }
}

/** One run of THIS company: the row, null when there is none (for this company), or 'unreadable'. */
export async function loadRun(
  org: string, runId: string, deps: SalesNavStoreDeps = {},
): Promise<SalesNavRunRow | null | 'unreadable'> {
  const table = deps.table ?? ownedDbTable;
  const rows = rowsOf(await table(RUNS).select(RUN_COLUMNS).eq('id', runId).eq('organization_id', org).limit(1));
  if (!rows) return 'unreadable';
  return (rows[0] as unknown as SalesNavRunRow | undefined) ?? null;
}

/** The vendor cursor of a run (API transports). Never logged, never part of a status payload. */
export async function runCursor(org: string, runId: string, deps: SalesNavStoreDeps = {}): Promise<string | null | 'unreadable'> {
  const table = deps.table ?? ownedDbTable;
  const rows = rowsOf(await table(RUNS).select('vendor_cursor').eq('id', runId).eq('organization_id', org).limit(1));
  if (!rows) return 'unreadable';
  const c = rows[0]?.vendor_cursor;
  return typeof c === 'string' ? c : null;
}

/** What a progress view may show. Never the member id, the seen keys or the vendor cursor. */
export function toRunStatusView(run: SalesNavRunRow, now: Date) {
  const shown = effectiveRunStatus({ status: run.status, code: run.status_code, lastActivityAt: run.last_activity_at }, now);
  return {
    runId: run.id,
    transport: run.transport,
    urlKind: run.url_kind,
    status: shown.status,
    code: shown.code,
    pagesRead: run.pages_read,
    leadsRead: run.leads_read,
    listTotal: run.list_total,
    added: run.created_count,
    updated: run.updated_count,
    heldForReview: run.held_for_review,
    skippedAlreadyHave: run.skipped_duplicates,
    dropped: run.dropped,
    notReadOverCap: run.quota_refused,
    retryAfterAt: run.retry_after_at,
    startedAt: run.created_at,
    closedAt: run.closed_at,
    // review 2 follow-up (extension doc/code mismatch 1): a page that may have been read is waiting for an operator
    // reconcile (S4-2 / salesnav_run_lease_reconcile). The view says so without exposing the page index; resume is
    // refused until then (reconciliation_required). Open runs, and an unknown/response_lost close, can carry it.
    reconciliationRequired:
      run.uncertain_page_index !== null && run.uncertain_page_index !== undefined
      && (run.closed_at == null || (run.status === 'unknown' && run.status_code === 'response_lost')),
    // review 3 R3-9: the S4-9 stale close ends a never-started 'queued' run as unknown/run_stale (the status vocabulary
    // cannot grow), which read as "stalled while reading". The view says the run NEVER STARTED when that is provable.
    neverStarted: isNeverStartedRun(run),
  };
}

/**
 * Review 3 R3-9: provably never started - nothing was read and no page was ever reserved. Only from facts the schema
 * guarantees: the run is still 'queued' (a reservation requires 'running'), or it was left waiting for customer
 * intervention (20270315000020 CHECK intervention_not_running: such a run is never 'running', and the only way out of
 * 'queued' is an engine selection, which replaces that reason). A legacy run that started 'running' and went stale
 * is NOT claimed as never started (a reservation leaves no trace there): fail toward "it may have run".
 *
 * Review 4 F-8 (checked, left as is): a 'queued' run whose engine selection never ran (engine_selection_reason NULL)
 * and that the S4-9 stale close ended (unknown/run_stale) is NOT claimed as never started either, because its row
 * cannot prove it. Every column it could be told apart by is identical to a LEGACY run that was started 'running',
 * reserved page 0 on /next (no lease claim, lease_generation 0) and went stale with that page possibly read:
 *   status/status_code unknown/run_stale (the close overwrites the status; no column keeps the earlier one),
 *   lease_generation 0, pages_read 0, next_page_index 0, pending_page_index/pending_granted NULL (the stale close
 *   clears them), uncertain_page_index NULL (the fence trigger records it only when lease_generation > 0),
 *   engine_selection_reason/engine_selected_at NULL, active_route = the transport (set at insert for both).
 * Only last_activity_at differs (the reservation bumps it), compared with created_at - but those come from two clocks
 * (the app's and the database's), so the comparison is not a proof. Proving it needs a recorded "started queued" fact
 * (a column or status history), which this review does not add (no new table / status); fail toward "it may have run".
 */
export function isNeverStartedRun(run: Pick<SalesNavRunRow, 'status' | 'pages_read' | 'pending_page_index' | 'uncertain_page_index'
  | 'engine_selection_reason'>): boolean {
  if (Number(run.pages_read ?? 0) !== 0) return false;
  if (run.pending_page_index !== null && run.pending_page_index !== undefined) return false;
  if (run.uncertain_page_index !== null && run.uncertain_page_index !== undefined) return false;
  return run.status === 'queued' || run.engine_selection_reason === 'customer_intervention_required';
}

/** A guarded update: applies only when the run is still in `expect`; reports whether exactly one row changed. */
async function guardedUpdate(
  org: string, runId: string,
  expect: { status: SalesNavRunStatus | readonly SalesNavRunStatus[]; nextPageIndex?: number; fence?: SalesNavEngineFence },
  patch: Record<string, unknown>, table: (n: string) => any,
): Promise<'ok' | 'not_in_expected_state' | 'unreadable'> {
  let r: DbResult | null;
  try {
    let q = table(RUNS).update(patch, { count: 'exact' }).eq('id', runId).eq('organization_id', org);
    q = Array.isArray(expect.status) ? q.in('status', expect.status as string[]) : q.eq('status', expect.status);
    if (typeof expect.nextPageIndex === 'number') q = q.eq('next_page_index', expect.nextPageIndex);
    q = fenced(q, expect.fence, String(patch.updated_at ?? new Date().toISOString()));
    r = await answerOf(q);
  } catch { r = null; }
  if (!r || r.error || typeof r.count !== 'number') return 'unreadable';
  return r.count === 1 ? 'ok' : 'not_in_expected_state';
}

export type RecordPageOutcome =
  | { readonly recorded: true; readonly closed: null | { status: SalesNavTerminalStatus; code: string } }
  | { readonly recorded: false; readonly reason: 'run_not_found' | 'run_not_running' | 'store_unreadable' | 'not_in_expected_state'
      | 'page_already_recorded' };

/**
 * Record one page result. An 'unknown' page, a page at the wrong position, or a page that is (mostly) already seen
 * ENDS the run 'unknown'. Otherwise the keys join the run's seen set, the position advances, and a page that states
 * no next page closes the run 'completed'. Keys only, never person data.
 */
export async function recordSalesNavPage(
  ctx: SalesNavCallerContext,
  input: {
    runId: string; pageIndex: number; outcome: 'ok' | 'unknown'; hasNextPage: boolean | null; listTotal: unknown;
    leadKeys: readonly string[]; unknownCode?: string; vendorCursor?: string | null;
    /** A browser engine's lease (the record applies only while it still holds the run at this generation), or
     *  LEGACY_UNLEASED for a run no lease was ever taken on (the record applies only while that is still so). */
    fence?: SalesNavEngineFence;
    /** The page's ingestion counts, ADDED to the run's totals in the same update. */
    counts?: Partial<Record<'leads_read' | 'accepted' | 'rejected' | 'created_count' | 'updated_count'
      | 'held_for_review' | 'skipped_duplicates' | 'dropped' | 'quota_refused', number>>;
  },
  deps: SalesNavStoreDeps = {},
): Promise<RecordPageOutcome> {
  const table = deps.table ?? ownedDbTable;
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const run = await loadRun(ctx.organizationId, input.runId, deps);
  if (run === 'unreadable') return { recorded: false, reason: 'store_unreadable' };
  if (!run) return { recorded: false, reason: 'run_not_found' };
  if (run.status !== 'running') return { recorded: false, reason: 'run_not_running' };

  const close = async (status: SalesNavTerminalStatus, code: string): Promise<RecordPageOutcome> => {
    const r = await guardedUpdate(ctx.organizationId, run.id, { status: 'running', nextPageIndex: run.next_page_index, fence: input.fence }, {
      status, status_code: code, closed_at: now, updated_at: now, last_activity_at: now, pending_page_index: null, pending_granted: null, 
    }, table);
    if (r === 'ok') emitRunTransition(ctx.organizationId, run.id, status, code);
    return r === 'ok' ? { recorded: true, closed: { status, code } } : { recorded: false, reason: r === 'unreadable' ? 'store_unreadable' : r };
  };

  if (input.outcome === 'unknown') {
    const code = isAllowedClose('unknown', input.unknownCode) ? String(input.unknownCode) : 'page_unconfirmed';
    return close('unknown', code);
  }
  // Workstream 4: a page BEHIND the run's position was recorded meanwhile (the same batch submitted twice at once):
  // a duplicate is a no-op, never a reason to end the run. Only a page AHEAD of the position is a mismatch.
  if (Number.isInteger(input.pageIndex) && input.pageIndex < run.next_page_index) return { recorded: false, reason: 'page_already_recorded' };
  if (input.pageIndex !== run.next_page_index) return close('unknown', 'page_position_mismatch');
  const keys = [...new Set(input.leadKeys.filter((k) => typeof k === 'string' && k.length > 0))];
  if (isRepeatedPage(run.seen_lead_keys, keys)) return close('unknown', 'page_repeated');

  const seen = [...new Set([...run.seen_lead_keys, ...keys])];
  if (seen.length > MAX_SEEN_LEAD_KEYS) return close('failed', 'internal_error');
  const total = parseListTotal(input.listTotal);
  const patch: Record<string, unknown> = {
    seen_lead_keys: seen,
    next_page_index: run.next_page_index + 1,
    pages_read: run.pages_read + 1,
    last_has_next_page: input.hasNextPage,
    list_total: total ?? run.list_total,
    updated_at: now,
    last_activity_at: now,
    // the reservation for THIS page is spent: cleared in the update that advances the position (073's CHECK
    // pending_page_index = next_page_index would refuse any other order)
    pending_page_index: null,
    pending_granted: null,
    // review 4 F-4: the single-flight submission claim ends with the record
    page_submit_claimed_at: null,
  };
  for (const [k, v] of Object.entries(input.counts ?? {})) {
    const n = Math.max(0, Math.floor(Number(v) || 0));
    patch[k] = Number((run as unknown as Record<string, number>)[k] ?? 0) + n;
  }
  if (run.transport === 'unipile' || run.transport === 'vayne') patch.vendor_cursor = input.vendorCursor ?? null;
  if (input.hasNextPage === false) {
    patch.status = 'completed';
    patch.status_code = run.pages_read === 0 && keys.length === 0 ? 'empty_first_page' : 'no_next_page';
    patch.closed_at = now;
  }
  const r = await guardedUpdate(ctx.organizationId, run.id, { status: 'running', nextPageIndex: run.next_page_index, fence: input.fence }, patch, table);
  if (r !== 'ok') return { recorded: false, reason: r === 'unreadable' ? 'store_unreadable' : r };
  if (input.hasNextPage === false) emitRunTransition(ctx.organizationId, run.id, 'completed', String(patch.status_code));
  return {
    recorded: true,
    closed: input.hasNextPage === false ? { status: 'completed', code: String(patch.status_code) } : null,
  };
}

/** Park a running run in a resumable state. */
export async function pauseSalesNavRun(
  ctx: SalesNavCallerContext,
  input: {
    runId: string; status: SalesNavResumableStatus; code: string; retryAfterAt?: string | null;
    /** An engine's pause (the loop's cap pause, a route's reported auth_expired) applies only under its lease, or -
     *  on a legacy run - only while the run is still unleased (LEGACY_UNLEASED). */
    fence?: SalesNavEngineFence;
  },
  deps: SalesNavStoreDeps = {},
): Promise<'ok' | 'not_in_expected_state' | 'unreadable' | 'code_not_allowed'> {
  if (!isAllowedPause(input.status, input.code)) return 'code_not_allowed';
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const r = await guardedUpdate(ctx.organizationId, input.runId, { status: 'running', fence: input.fence }, {
    status: input.status, status_code: input.code, retry_after_at: input.retryAfterAt ?? null,
    updated_at: now, last_activity_at: now, pending_page_index: null, pending_granted: null, 
  }, deps.table ?? ownedDbTable);
  if (r === 'ok') emitRunTransition(ctx.organizationId, input.runId, input.status, input.code);
  if (r === 'ok') await recordStopSignal(ctx, input.runId, input.code, input.retryAfterAt ?? null, deps);
  return r;
}

/**
 * G-FLOW B-1: a checkpoint pause or a site rate-limit close is recorded DURABLY (memberCooldown.recordMemberCooldownSignal)
 * - a later resume (status_code null) or cancel (status_code overwritten) must not lift the member's cool-down. A failed
 * signal write is logged loudly; the transition itself stands.
 */
export async function recordStopSignal(
  ctx: SalesNavCallerContext, runId: string, code: string, retryAfterAt: string | null, deps: SalesNavStoreDeps,
): Promise<void> {
  if (code !== 'checkpoint' && code !== 'site_rate_limit') return;
  try {
    const run = await loadRun(ctx.organizationId, runId, deps);
    const member = run && run !== 'unreadable' ? run.member_id : null;
    const ok = member
      ? await recordMemberCooldownSignal({ organizationId: ctx.organizationId, memberId: member, cause: code, retryAfterAt, runId },
        { table: deps.table, now: deps.now })
      : false;
    if (!ok) console.error('[salesnav-store] member cool-down signal NOT recorded', { organizationId: ctx.organizationId, runId, code });
  } catch {
    console.error('[salesnav-store] member cool-down signal NOT recorded', { organizationId: ctx.organizationId, runId, code });
  }
}

/** G-FLOW D2: before a cancel, make sure a live stop's cool-down signal exists. 'ok' also when there is nothing to keep. */
async function ensureStopSignalBeforeCancel(
  ctx: SalesNavCallerContext, runId: string, deps: SalesNavStoreDeps,
): Promise<'ok' | 'unrecorded'> {
  const run = await loadRun(ctx.organizationId, runId, deps);
  if (!run || run === 'unreadable') return 'ok';                       // the close itself reports the read problem
  const code = run.status_code;
  if (code !== 'checkpoint' && code !== 'site_rate_limit') return 'ok';
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  const end = cooldownEndOf(run as unknown as Parameters<typeof cooldownEndOf>[0]);
  if (!end || end.endMs <= nowMs) return 'ok';
  const existing = await readCooldownSignals(ctx.organizationId, run.member_id, { table: deps.table, now: deps.now });
  if (existing !== 'unreadable' && existing.some((s) => { const e = signalEndOf(s); return !!e && e.endMs >= end.endMs; })) return 'ok';
  const ok = await recordMemberCooldownSignal(
    { organizationId: ctx.organizationId, memberId: run.member_id, cause: code, retryAfterAt: run.retry_after_at ?? null, runId: run.id },
    { table: deps.table, now: () => new Date(Date.parse(String(run.last_activity_at ?? '')) || nowMs) },
  );
  return ok ? 'ok' : 'unrecorded';
}

/**
 * Continue a paused run. auth_expired and paused_engine_unavailable need the member to still be bound for the run's
 * transport (every pause is checked the same way, so this holds for all three; else it stays
 * paused - the user reconnects first). paused_daily_cap may be resumed any time: the quota decides, and a capped
 * member pauses again at its first reservation.
 */
export async function resumeSalesNavRun(
  ctx: SalesNavCallerContext, input: { runId: string }, deps: SalesNavStoreDeps = {},
): Promise<{ resumed: true; nextPageIndex: number } | { resumed: false; reason: string }> {
  const run = await loadRun(ctx.organizationId, input.runId, deps);
  if (run === 'unreadable') return { resumed: false, reason: 'store_unreadable' };
  if (!run) return { resumed: false, reason: 'run_not_found' };
  if (!(SALESNAV_RESUMABLE_STATUSES as readonly string[]).includes(run.status)) return { resumed: false, reason: 'run_not_paused' };
  // review 2 S4-2: the run was paused with a page reserved (it may have been read): resuming would reserve - and
  // read - that page again. It waits for salesnav_run_lease_reconcile (the 20270315000020 CHECK refuses it too).
  if (run.uncertain_page_index !== null && run.uncertain_page_index !== undefined) {
    return { resumed: false, reason: 'reconciliation_required' };
  }
  const bound = deps.boundInCompany
    ? await deps.boundInCompany(ctx.organizationId, run.transport, run.member_id)
    : await memberBoundInCompany(ctx.organizationId, run.transport, run.member_id, deps);
  if (bound === 'unreadable') return { resumed: false, reason: 'store_unreadable' };
  if (!bound) return { resumed: false, reason: 'member_not_bound' };
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const r = await guardedUpdate(ctx.organizationId, run.id, { status: run.status, nextPageIndex: run.next_page_index }, {
    status: 'running', status_code: null, retry_after_at: null, updated_at: now, last_activity_at: now,
  }, deps.table ?? ownedDbTable);
  return r === 'ok' ? { resumed: true, nextPageIndex: run.next_page_index } : { resumed: false, reason: r };
}

/** End a run (running or paused) with a contract-allowed (status, code). */
export async function closeSalesNavRun(
  ctx: SalesNavCallerContext,
  input: {
    runId: string; status: SalesNavTerminalStatus; code: string; retryAfterAt?: string | null;
    /** An ENGINE's close (the loop's refusals, a route's reported close) applies only under its lease, or - on a
     *  legacy run - only while the run is still unleased (LEGACY_UNLEASED). A user's Cancel carries none. */
    fence?: SalesNavEngineFence;
  },
  deps: SalesNavStoreDeps = {},
): Promise<'ok' | 'not_in_expected_state' | 'unreadable' | 'code_not_allowed' | 'signal_unrecorded'> {
  if (!isAllowedClose(input.status, input.code)) return 'code_not_allowed';
  // G-FLOW D2: a user's CANCEL overwrites status_code - if the run is still carrying a checkpoint / site rate-limit stop
  // inside its cool-down, the durable signal must exist FIRST (read; write when absent). If it cannot be recorded the
  // cancel is refused (503) - never the pause or close itself.
  if (input.status === 'cancelled') {
    // G-FLOW (review of fe68a5f8b): bounded like the cool-down read - a slow read / write refuses the cancel (fail closed)
    const ensured = await new Promise<'ok' | 'unrecorded'>((resolve) => {
      const t = setTimeout(() => resolve('unrecorded'), deps.cooldownTimeoutMs ?? MEMBER_COOLDOWN_READ_TIMEOUT_MS);
      if (typeof (t as { unref?: () => void }).unref === 'function') (t as { unref: () => void }).unref();
      ensureStopSignalBeforeCancel(ctx, input.runId, deps).then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve('unrecorded'); });
    });
    if (ensured === 'unrecorded') return 'signal_unrecorded';
  }
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const r = await guardedUpdate(ctx.organizationId, input.runId, { status: [...SALESNAV_OPEN_STATUSES], fence: input.fence }, {
    status: input.status, status_code: input.code, retry_after_at: input.retryAfterAt ?? null,
    closed_at: now, updated_at: now, last_activity_at: now, pending_page_index: null, pending_granted: null, 
  }, deps.table ?? ownedDbTable);
  if (r === 'ok') emitRunTransition(ctx.organizationId, input.runId, input.status, input.code);
  if (r === 'ok') await recordStopSignal(ctx, input.runId, input.code, input.retryAfterAt ?? null, deps);
  return r;
}

// -- quota ------------------------------------------------------------------------------------------------------

/**
 * Reserve up to `requested` leads of the account's daily allowance AND the company's aggregate allowance - owner D-1
 * (2026-12-04): leads READ, reserved by /next before the page is read (050's CHECKed p_unit is still 'imported_lead':
 * the only unit the applied schema accepts; the label predates D-1, the count is records read)
 * (round32 Package G, 20270316000050 salesnav_allowance_reserve), in ONE atomic, IDEMPOTENT database call. The member
 * must be bound for the transport by a user of the company; the database additionally requires the company to OWN it
 * (074) and resolves every limit itself (eligibility, the policy, the allocation, the entitlement, suspension) - Node
 * passes no cap. The reservation KEY (salesNavReservationKey) makes a lost response or a retry harmless: the same key
 * returns the ORIGINAL grant (replayed) and charges nothing. All-or-nothing per call, so an 'exhausted' refusal with
 * some remaining is retried ONCE with exactly that, under the SAME key (a refusal recorded nothing). Any other refusal
 * (not eligible, free, suspended, not the owner) is returned as it is, never retried. ANY error grants 0.
 */
export async function reserveSalesNavQuota(
  ctx: SalesNavCallerContext,
  input: { linkedinMemberId: string; transport: SalesNavTransport; requested: number; reservationKey: string },
  deps: SalesNavStoreDeps = {},
): Promise<{ granted: number; remaining: number; replayed?: true; refusal?: string; unavailable?: 'quota_function_unavailable' }> {
  const none = { granted: 0, remaining: 0 };
  const rpc = deps.rpc ?? ownedDbRpc;
  const member = canonicalMemberId(input.linkedinMemberId);
  const n = Math.floor(Number(input.requested));
  const key = typeof input.reservationKey === 'string' && RESERVATION_KEY.test(input.reservationKey) ? input.reservationKey : null;
  if (!member || !key || !Number.isFinite(n) || n < 1) return none;
  const bound = deps.boundInCompany
    ? await deps.boundInCompany(ctx.organizationId, input.transport, member)
    : await memberBoundInCompany(ctx.organizationId, input.transport, member, deps);
  if (bound !== true) return none;
  const day = utcDay((deps.now ?? (() => new Date()))());

  // G review I-1 (kept): the function MISSING (20270316000050 not applied) is told apart from "the limit is reached",
  // so the loop does not pause the run for today's limit. Still granted 0 (fail-closed), never a fallback.
  let unavailable = false;
  type Answer = { granted: number; remaining: number; replayed: boolean; refusal: string | null };
  const call = async (count: number): Promise<Answer | null> => {
    const args = {
      p_organization_id: ctx.organizationId, p_member_id: member, p_usage_day: day, p_count: count,
      p_reservation_key: key, p_unit: SALESNAV_ALLOWANCE_UNIT,
    };
    let answer = await rpc(RESERVE, args) as DbResult;
    if (functionMissing(answer)) {
      // G delta1 N-3 (kept): a single miss may be a STALE schema cache right after the apply. Confirm it once, after a
      // short delay; only a CONFIRMED absence is "unavailable". The key makes this second call safe in any case.
      const sleep = deps.sleep ?? realSleep;
      await sleep(QUOTA_FUNCTION_RECHECK_MS);
      answer = await rpc(RESERVE, args) as DbResult;
      if (functionMissing(answer)) { unavailable = true; return null; }
    }
    const row = rowsOf(answer)?.[0];
    if (!row || !Number.isInteger(row.granted) || !Number.isInteger(row.remaining)) return null;
    const granted = row.granted as number;
    // a grant above what was asked is not an answer this function can give: refuse it (a replay returns the ORIGINAL
    // grant, which was itself <= the page maximum the loop asks for)
    if (granted < 0 || (granted > count && row.replayed !== true)) return null;
    const refusal = typeof row.refusal === 'string' && row.refusal ? row.refusal : null;
    return { granted, remaining: row.remaining as number, replayed: row.replayed === true, refusal };
  };
  const shape = (a: Answer) => ({
    granted: a.granted, remaining: a.remaining,
    ...(a.replayed ? { replayed: true as const } : {}),
    ...(a.granted <= 0 && a.refusal ? { refusal: a.refusal } : {}),
  });
  const first = await call(Math.min(n, SALESNAV_ACCOUNT_DAILY_CEILING));
  if (!first) return unavailable ? { ...none, unavailable: 'quota_function_unavailable' } : none;
  if (first.granted > 0) return shape(first);
  // ONLY today's limit, with something left, is retried - once, with exactly that, under the same key
  if (first.refusal !== 'exhausted' || first.remaining <= 0) return { ...shape(first), granted: 0 };
  const second = await call(first.remaining);
  return second ? shape(second) : none;
}

/**
 * Today's (UTC) allowance for /status, from the database's own computation (salesnav_allowance_status: the same
 * limits the reservation applies). Read only. Any failure or a non-integer value -> 'unreadable', never a default.
 */
export async function allowanceStatusToday(org: string, member: string, deps: SalesNavStoreDeps = {}): Promise<{
  memberAllowance: number; memberConsumed: number; companyAllowance: number; companyConsumed: number; refusal: string | null;
} | 'unreadable'> {
  const rpc = deps.rpc ?? ownedDbRpc;
  const day = utcDay((deps.now ?? (() => new Date()))());
  let row: Record<string, unknown> | undefined;
  try {
    row = rowsOf(await rpc(STATUS, { p_organization_id: org, p_member_id: member, p_usage_day: day }) as DbResult)?.[0];
  } catch { return 'unreadable'; }
  if (!row) return 'unreadable';
  const ints = ['member_allowance', 'member_consumed', 'company_allowance', 'company_consumed'] as const;
  if (ints.some((k) => !Number.isInteger(row![k]) || (row![k] as number) < 0)) return 'unreadable';
  return {
    memberAllowance: row.member_allowance as number, memberConsumed: row.member_consumed as number,
    companyAllowance: row.company_allowance as number, companyConsumed: row.company_consumed as number,
    refusal: typeof row.refusal === 'string' && row.refusal ? row.refusal : null,
  };
}

// -- Control Tower submission identity (20270315000080) ------------------------------------------------------------

/**
 * The run a submission key names in THIS company - in ANY status, terminal included (a retried workflow step gets the
 * same run after it ended). null when none; 'unavailable' when 080 is not applied (the column does not exist); else
 * 'unreadable'. Never "none" on a failed read.
 */
export async function findRunBySubmissionKey(
  org: string, key: string, deps: SalesNavStoreDeps = {},
): Promise<(SalesNavRunRow & RunSubmissionColumns) | null | 'unreadable' | 'unavailable'> {
  const table = deps.table ?? ownedDbTable;
  let r: DbResult | null;
  try {
    r = await answerOf(table(RUNS).select(RUN_COLUMNS + ', ' + SUBMISSION_COLUMNS).eq('organization_id', org).eq('submission_key', key).limit(1));
  } catch { r = null; }
  if (!r) return 'unreadable';
  if (r.error && missingColumnErr(r)) return 'unavailable';
  const rows = rowsOf(r);
  if (!rows) return 'unreadable';
  return (rows[0] as unknown as (SalesNavRunRow & RunSubmissionColumns) | undefined) ?? null;
}

/** The submission identity of one run (all null on a pre-080 row or before 080 is applied), or 'unreadable'. */
export async function loadRunSubmission(
  org: string, runId: string, deps: SalesNavStoreDeps = {},
): Promise<RunSubmissionColumns | 'unreadable'> {
  const none: RunSubmissionColumns = { submission_key: null, submission_source: null, execution_mode: null, workflow_execution_id: null, workflow_step_id: null };
  const table = deps.table ?? ownedDbTable;
  let r: DbResult | null;
  try { r = await answerOf(table(RUNS).select(SUBMISSION_COLUMNS).eq('id', runId).eq('organization_id', org).limit(1)); } catch { r = null; }
  if (!r) return 'unreadable';
  if (r.error && missingColumnErr(r)) return none;
  const rows = rowsOf(r);
  if (!rows) return 'unreadable';
  const row = rows[0] as Record<string, unknown> | undefined;
  if (!row) return none;
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const src = str(row.submission_source); const mode = str(row.execution_mode);
  return {
    submission_key: str(row.submission_key),
    submission_source: src === 'manual' || src === 'workflow' ? src : null,
    execution_mode: mode === 'interactive' || mode === 'unattended' ? mode : null,
    workflow_execution_id: str(row.workflow_execution_id),
    workflow_step_id: str(row.workflow_step_id),
  };
}

// -- route group B helpers ----------------------------------------------------------------------------------------

/** The member's OPEN run in this company (queued / running / a resumable pause), null when none, or 'unreadable'. */
export async function findOpenRun(org: string, member: string, deps: SalesNavStoreDeps = {}): Promise<SalesNavRunRow | null | 'unreadable'> {
  const table = deps.table ?? ownedDbTable;
  const rows = rowsOf(await table(RUNS).select(RUN_COLUMNS).eq('organization_id', org).eq('member_id', member)
    .in('status', [...SALESNAV_OPEN_STATUSES]).limit(1));
  if (!rows) return 'unreadable';
  return (rows[0] as unknown as SalesNavRunRow | undefined) ?? null;
}

/** Today's (UTC) consumed count for a member the CALLER has bound: a number (0 when no row), or 'unreadable'. */
export async function consumedToday(member: string, deps: SalesNavStoreDeps = {}): Promise<number | 'unreadable'> {
  const table = deps.table ?? ownedDbTable;
  const day = utcDay((deps.now ?? (() => new Date()))());
  const rows = rowsOf(await table('salesnav_daily_quota').select('consumed').eq('member_id', member).eq('usage_day', day).limit(1));
  if (!rows) return 'unreadable';
  const c = rows[0]?.consumed;
  return typeof c === 'number' ? c : 0;
}

/** Gap (b): how many of a member's recent runs the page lists after a reload. */
export const RECENT_RUNS_LIMIT = 20;

/**
 * Gap (b), CT 2026-12-04: the runs THIS USER STARTED in THIS company, newest first (created_at), at most
 * RECENT_RUNS_LIMIT - from the canonical run registry (salesnav_extraction_runs). G review Q3: by the run's starter
 * (073 initiated_by, written by startSalesNavRun), NOT by the bound member - two users of one company can bind the same
 * member (bindings are keyed (organization_id, user_id, transport)), so a member filter would show a colleague's runs.
 * A run without a starter is never listed. Read only. The newest are picked HERE (a bounded over-read, then sorted),
 * so the answer never depends on the store honouring the order. No user -> []. 'unreadable' on any failure.
 */
export async function listUserRuns(org: string, userId: string, deps: SalesNavStoreDeps = {}): Promise<SalesNavRunRow[] | 'unreadable'> {
  if (typeof userId !== 'string' || !userId) return [];
  const table = deps.table ?? ownedDbTable;
  let rows: Array<Record<string, unknown>> | null;
  try {
    rows = rowsOf(await table(RUNS).select(RUN_COLUMNS).eq('organization_id', org).eq('initiated_by', userId)
      .order('created_at', { ascending: false }).limit(RECENT_RUNS_LIMIT * 5));
  } catch { rows = null; }
  if (!rows) return 'unreadable';
  const at = (r: Record<string, unknown>) => (typeof r.created_at === 'string' ? Date.parse(r.created_at) : Number.NEGATIVE_INFINITY);
  return rows
    .filter((r) => r.organization_id === org && r.initiated_by === userId)   // never trust the filter alone
    .sort((a, b) => at(b) - at(a))
    .slice(0, RECENT_RUNS_LIMIT) as unknown as SalesNavRunRow[];
}

/** How far back /status looks for a CLOSED run to show when none is open (G delta2). */
export const RECENTLY_CLOSED_WINDOW_MS = 24 * 3600 * 1000;

/**
 * The member's most recent run in this company that CLOSED within the last 24 h (by closed_at), null when none, or
 * 'unreadable'. For /status only, when no run is open: a run the server closed (e.g. refused/quota_unreadable) is then
 * shown instead of vanishing. A few rows are read and the newest picked here, so the answer never depends on the
 * store honouring the order.
 */
export async function findRecentlyClosedRun(org: string, member: string, deps: SalesNavStoreDeps = {}): Promise<SalesNavRunRow | null | 'unreadable'> {
  const table = deps.table ?? ownedDbTable;
  const now = (deps.now ?? (() => new Date()))();
  const since = new Date(now.getTime() - RECENTLY_CLOSED_WINDOW_MS).toISOString();
  let rows: Array<Record<string, unknown>> | null;
  try {
    rows = rowsOf(await table(RUNS).select(RUN_COLUMNS).eq('organization_id', org).eq('member_id', member)
      .gte('closed_at', since).order('closed_at', { ascending: false }).limit(5));
  } catch { rows = null; }
  if (!rows) return 'unreadable';
  const at = (r: Record<string, unknown>) => (typeof r.closed_at === 'string' ? Date.parse(r.closed_at) : Number.NaN);
  let best: Record<string, unknown> | null = null;
  for (const r of rows) {
    const t = at(r);
    if (!Number.isFinite(t) || t < now.getTime() - RECENTLY_CLOSED_WINDOW_MS) continue;   // never trust the filter alone
    if (!best || t > at(best)) best = r;
  }
  return (best as unknown as SalesNavRunRow | null) ?? null;
}

/**
 * Record the /next reservation on the run: only while it is running AT that page with NO reservation outstanding.
 * The cap was ALREADY consumed (074) before this write; if this write fails, the cap stays spent (consume-on-reserve,
 * never refunded) and a retried /next consumes again - the owner-ruled direction (less reading, never more).
 */
export async function markPendingReservation(
  ctx: SalesNavCallerContext,
  input: {
    runId: string; pageIndex: number; granted: number; totalUnreliable: boolean;
    /**
     * 20270315000020: the reserving engine's lease, or LEGACY_UNLEASED on a run no lease was ever taken on (review 2
     * S4-1: today's extension builds) - REQUIRED: a reservation is never made without one of the two guards.
     */
    fence: SalesNavEngineFence;
  },
  deps: SalesNavStoreDeps = {},
): Promise<'ok' | 'not_in_expected_state' | 'unreadable'> {
  const table = deps.table ?? ownedDbTable;
  const now = (deps.now ?? (() => new Date()))().toISOString();
  if (!input.fence) return 'not_in_expected_state';
  let r: DbResult | null;
  try {
    r = await answerOf(fenced(table(RUNS).update({
      pending_page_index: input.pageIndex, pending_granted: input.granted, total_unreliable: input.totalUnreliable,
      updated_at: now, last_activity_at: now,
      // review 4 F-4: a new reservation starts with no submission claim (a void one left by a crash is dropped)
      page_submit_claimed_at: null,
    }, { count: 'exact' }).eq('id', input.runId).eq('organization_id', ctx.organizationId).eq('status', 'running')
      .eq('next_page_index', input.pageIndex).is('pending_page_index', null), input.fence, now));
  } catch { r = null; }
  if (!r || r.error || typeof r.count !== 'number') return 'unreadable';
  return r.count === 1 ? 'ok' : 'not_in_expected_state';
}

/**
 * Review 4 F-4: a claimed /pages submission is void after this long (the submitter crashed or never finished). The
 * screen + ingest of one page (at most MAX_SALESNAV_PAGE leads) is expected to finish well within it; a submission
 * that outlives it can race a resubmission (both ingest - idempotent at the PI layer, as before this guard).
 */
export const SALESNAV_PAGE_SUBMIT_CLAIM_SECONDS = 110;

/**
 * Review 4 F-4: SINGLE-FLIGHT /pages submission. Atomically claims the run's outstanding reservation for THIS page
 * (page_submit_claimed_at, 20270315000020) before anything is screened or ingested: a compare-and-set that applies only
 * while the run is running at that page with that page reserved, the engine still holds it (fence), and no live claim
 * exists (NULL, then - a second CAS - one older than SALESNAV_PAGE_SUBMIT_CLAIM_SECONDS). Exactly one of two concurrent
 * submissions wins; the other gets 'not_claimed' and must ingest nothing. 'claimed' carries the claim's own stamp, the
 * token releasePageSubmission needs.
 */
export async function claimPageSubmission(
  ctx: SalesNavCallerContext,
  input: { runId: string; pageIndex: number; fence: SalesNavEngineFence },
  deps: SalesNavStoreDeps = {},
): Promise<{ claimed: string } | 'not_claimed' | 'unreadable'> {
  const table = deps.table ?? ownedDbTable;
  const nowDate = (deps.now ?? (() => new Date()))();
  const now = nowDate.toISOString();
  const voidBefore = new Date(nowDate.getTime() - SALESNAV_PAGE_SUBMIT_CLAIM_SECONDS * 1000).toISOString();
  if (!input.fence) return 'not_claimed';
  const attempt = async (free: (q: any) => any): Promise<'ok' | 'none' | 'unreadable'> => {
    let r: DbResult | null;
    try {
      r = await answerOf(free(fenced(table(RUNS).update({ page_submit_claimed_at: now }, { count: 'exact' })
        .eq('id', input.runId).eq('organization_id', ctx.organizationId).eq('status', 'running')
        .eq('next_page_index', input.pageIndex).eq('pending_page_index', input.pageIndex), input.fence, now)));
    } catch { r = null; }
    if (!r || r.error || typeof r.count !== 'number') return 'unreadable';
    return r.count === 1 ? 'ok' : 'none';
  };
  const first = await attempt((q) => q.is('page_submit_claimed_at', null));
  if (first === 'ok') return { claimed: now };
  if (first === 'unreadable') return 'unreadable';
  const second = await attempt((q) => q.lt('page_submit_claimed_at', voidBefore));
  if (second === 'ok') return { claimed: now };
  return second === 'unreadable' ? 'unreadable' : 'not_claimed';
}

/** Review 4 F-4: give back THIS submission's claim (its own stamp only) when the page was not recorded. Best effort. */
export async function releasePageSubmission(
  ctx: SalesNavCallerContext, input: { runId: string; claimed: string }, deps: SalesNavStoreDeps = {},
): Promise<void> {
  const table = deps.table ?? ownedDbTable;
  try {
    await answerOf(table(RUNS).update({ page_submit_claimed_at: null })
      .eq('id', input.runId).eq('organization_id', ctx.organizationId).eq('page_submit_claimed_at', input.claimed));
  } catch { /* the claim voids itself after SALESNAV_PAGE_SUBMIT_CLAIM_SECONDS */ }
}
