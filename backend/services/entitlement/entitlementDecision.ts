/**
 * ENTITLEMENT - the ONE plan-entitlement decision for new quota-controlled execution (Runtime Control Tower, Agent C,
 * 2026-11-29). Contract: docs/automation-control-plane/contracts/ENTITLEMENT.md.
 *
 *   decideEntitlement  -> allowed | quota_exceeded | unavailable   (never throws)
 *   settleEntitlement  -> consume | release | hold_unknown          (never throws)
 *
 * - FAIL-CLOSED: any read/RPC error, non-200 status, blank or wrongly shaped answer, throw or timeout is
 *   'unavailable', and the caller does NOT start the work. A SUCCESSFUL read with no plan / enforcement off / overage
 *   allowed / no limit keeps today's meaning (allowed, limit null) - the claim is still recorded so metering stays
 *   exactly-once.
 * - ONE canonical request key per piece of work (`community_ai_action:<uuid>`, `salesnav_run:<uuid>`): the same key
 *   never reserves twice and never meters twice (usage_meter_claims UNIQUE, 20270315000040).
 * - Concurrency: usage_claim_reserve locks the org-month meter row, so concurrent requests cannot exceed the limit.
 * - Settlement is derived from the WORK ROW (classifyPersistedCertainty), never from a reporter: consume (sent /
 *   sent unconfirmed) runs the EXISTING increment_usage_meter exactly once; release (proven not sent); hold_unknown
 *   (lost response: keeps counting, not metered). A consumed claim is final - completed work is never un-charged.
 *   A consume of a RELEASED claim still meters (the work happened) and raises an operator-visible anomaly (F40-3).
 * - usage_meter_monthly is the record of a consumed unit. No usage_events row is written for it: that ledger refuses
 *   a cost-less automation_execution row with a critical pricing_missing anomaly (usageLedgerService hard mode), so
 *   the call the executor made before this contract never wrote a row either - it only raised that anomaly.
 * - No pricing, no credit amount, no credit-ledger write (pricing HOLD).
 */
import { ownedDbRpc, ownedDbTable } from '../../db/writeOwner';
import { resolveOrganizationPlanLimitsStrict, type StrictPlanResolution } from '../planResolutionService';
import { classifyPersistedCertainty, classifyResultCertainty, type SendCertainty } from '../communityAiPersistedStatus';

export const ENTITLEMENT_RESOURCE = 'automation_executions' as const;
export type EntitlementResource = typeof ENTITLEMENT_RESOURCE;
export type EntitlementRequestKey = `community_ai_action:${string}` | `salesnav_run:${string}`;
export type EntitlementUnavailableReason =
  | 'invalid_request'
  | 'plan_unreadable'
  | 'claim_store_unreadable'
  | 'unexpected_answer'
  | 'timeout'
  | 'threw';

export type EntitlementDecision =
  | {
      decision: 'allowed'; requestKey: string; claim: 'reserved' | 'held' | 'consumed' | null; newlyReserved: boolean;
      limit: number | null; used: number; outstanding: number; periodEnd: string;
    }
  | {
      decision: 'quota_exceeded'; requestKey: string; code: 'PLAN_LIMIT_EXCEEDED'; message: string;
      limit: number | null; allowedUntil: number; used: number; outstanding: number; periodEnd: string;
    }
  | {
      decision: 'unavailable'; requestKey: string; code: 'ENTITLEMENT_UNAVAILABLE'; reason: EntitlementUnavailableReason;
      message: string;
    };

export type SettlementOutcome = 'consume' | 'release' | 'hold_unknown';
export type SettlementResult =
  | { status: 'settled' | 'already' | 'none'; transitioned: boolean; claim: string | null; prior: string | null }
  | { status: 'unavailable'; transitioned: false; claim: null; prior: null; reason: EntitlementUnavailableReason };

export type EntitlementDeps = {
  rpc?: (fn: string, args: Record<string, unknown>) => PromiseLike<unknown>;
  table?: (name: string) => any;
  plan?: (organizationId: string) => Promise<StrictPlanResolution>;
  now?: () => Date;
  timeoutMs?: number;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEY = /^(community_ai_action|salesnav_run):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const ENTITLEMENT_TIMEOUT_MS = 8_000;

const uuidOf = (id: unknown): string | null => {
  const s = typeof id === 'string' ? id.trim().toLowerCase() : '';
  return UUID.test(s) ? s : null;
};
/** The canonical key of a community_ai_actions row (every mode, chain step, poll and retry of it). null = not a uuid. */
export function communityActionRequestKey(actionId: unknown): EntitlementRequestKey | null {
  const id = uuidOf(actionId);
  return id ? `community_ai_action:${id}` : null;
}
/** The canonical key of a Control Tower run (salesnav_extraction_runs.id). null = not a uuid. */
export function salesNavRunRequestKey(runId: unknown): EntitlementRequestKey | null {
  const id = uuidOf(runId);
  return id ? `salesnav_run:${id}` : null;
}

/** First instant of the next UTC month (the meter resets there). */
export function periodEndIso(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

export function quotaExceededMessage(used: number, limit: number | null, periodEnd: string): string {
  const of = limit == null ? `${used}` : `${used} of ${limit}`;
  return `Your plan's monthly automation allowance is used up (${of}). Nothing was sent. `
    + `Upgrade your plan or wait until ${periodEnd.slice(0, 10)} when it resets.`;
}
export const UNAVAILABLE_MESSAGE = "We couldn't confirm your plan's usage allowance just now, so nothing was started and "
  + 'nothing was charged. Please try again in a few minutes. If this keeps happening, contact support (reference '
  + 'ENTITLEMENT_UNAVAILABLE).';

/**
 * 'unavailable' BEFORE the send boundary is not a decision about the work - nothing was sent and nothing was claimed.
 * The work must stay re-executable in its current status (coordinator 2026-11-29, defect on 7dd28f01c):
 *  - a caller that handles pre-send throws (it passes `send_boundary`: the manual execute route, the scheduler) gets
 *    this error and RELEASES its claim - 503 retryable / the scheduler's bounded pre-send counter;
 *  - any other caller gets a non-terminal 'blocked' result that executeAction does NOT persist as terminal; it records
 *    the attempt on the row and, after ENTITLEMENT_UNAVAILABLE_MAX_ATTEMPTS consecutive refusals, surfaces it
 *    (terminal 'failed' ENTITLEMENT_UNAVAILABLE_EXHAUSTED + a notification; 'failed' stays user-retryable).
 * quota_exceeded is a decision and stays terminal, like every plan-limit refusal before it.
 */
export class EntitlementUnavailableError extends Error {
  readonly code = 'ENTITLEMENT_UNAVAILABLE' as const;
  constructor(readonly reason: EntitlementUnavailableReason, message: string = UNAVAILABLE_MESSAGE) {
    super(`ENTITLEMENT_UNAVAILABLE (${reason}): ${message}`);
    this.name = 'EntitlementUnavailableError';
  }
}
export const ENTITLEMENT_UNAVAILABLE_MAX_ATTEMPTS = 5;

const unavailable = (requestKey: string, reason: EntitlementUnavailableReason): EntitlementDecision => ({
  decision: 'unavailable', requestKey, code: 'ENTITLEMENT_UNAVAILABLE', reason, message: UNAVAILABLE_MESSAGE,
});

const TIMED_OUT = Symbol('timeout');
async function withTimeout<T>(p: PromiseLike<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([Promise.resolve(p), t]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Exactly one row from an RPC answer, or undefined (a null error is not an answer). */
function oneRow(answer: unknown): Record<string, unknown> | undefined {
  const a = answer as { data?: unknown; error?: unknown; status?: unknown } | null | undefined;
  if (!a || a.error != null || a.status !== 200 || !Array.isArray(a.data) || a.data.length !== 1) return undefined;
  const row = a.data[0];
  return row && typeof row === 'object' ? (row as Record<string, unknown>) : undefined;
}
const intOf = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
};

/** allowed_until for the RPC: null = unlimited (no plan, no limit, enforcement off, overage allowed). */
export function allowedUntilFor(plan: Extract<StrictPlanResolution, { ok: true }>, resource: EntitlementResource): {
  limit: number | null; allowedUntil: number | null;
} {
  const limit = plan.limits[resource];
  if (plan.plan_key == null || limit == null || !plan.enforcement) return { limit, allowedUntil: null };
  if (!plan.enforcement.enforcement_enabled || plan.enforcement.allow_overage) return { limit, allowedUntil: null };
  // the existing formula (usageEnforcementService.ts): limit * (1 + grace/100)
  return { limit, allowedUntil: limit * (1 + plan.enforcement.grace_percent / 100) };
}

/**
 * Decide whether NEW quota-controlled work for `requestKey` may start. units 1 reserves one unit (idempotent per
 * key); units 0 is check-only (Sales Navigator runs while the pricing HOLD stands): records nothing, meters nothing,
 * refuses when the org is already over, and still fails closed. Never throws.
 */
export async function decideEntitlement(
  input: { organizationId: string; resource: EntitlementResource; requestKey: string; units: 0 | 1 },
  deps: EntitlementDeps = {},
): Promise<EntitlementDecision> {
  const requestKey = typeof input?.requestKey === 'string' ? input.requestKey : '';
  try {
    const org = uuidOf(input?.organizationId);
    if (!org || input.resource !== ENTITLEMENT_RESOURCE || !KEY.test(requestKey) || (input.units !== 0 && input.units !== 1)) {
      return unavailable(requestKey, 'invalid_request');
    }
    const ms = deps.timeoutMs ?? ENTITLEMENT_TIMEOUT_MS;
    const plan = await withTimeout((deps.plan ?? resolveOrganizationPlanLimitsStrict)(org), ms);
    if (plan === TIMED_OUT) return unavailable(requestKey, 'timeout');
    if (!plan || plan.ok !== true) return unavailable(requestKey, 'plan_unreadable');
    const { limit, allowedUntil } = allowedUntilFor(plan, input.resource);

    const rpc = deps.rpc ?? ownedDbRpc;
    const answer = await withTimeout(rpc('usage_claim_reserve', {
      p_organization_id: org,
      p_resource_key: input.resource,
      p_request_key: requestKey,
      p_units: input.units,
      p_allowed_until: allowedUntil,
    }), ms);
    if (answer === TIMED_OUT) return unavailable(requestKey, 'timeout');
    const a = answer as { error?: unknown } | null;
    if (a && a.error != null) return unavailable(requestKey, 'claim_store_unreadable');
    const row = oneRow(answer);
    if (!row) return unavailable(requestKey, 'unexpected_answer');
    const used = intOf(row.used);
    const outstanding = intOf(row.outstanding);
    const claim = row.claim_state;
    const claimOk = claim === null || claim === 'reserved' || claim === 'held' || claim === 'consumed' || claim === 'released';
    if (used === undefined || outstanding === undefined || !claimOk || typeof row.newly_reserved !== 'boolean') {
      return unavailable(requestKey, 'unexpected_answer');
    }
    const periodEnd = periodEndIso((deps.now ?? (() => new Date()))());
    if (row.decision === 'allowed') {
      // an allowed units-1 answer must name a live claim; a units-0 answer names none
      if (input.units === 1 && (claim === null || claim === 'released')) return unavailable(requestKey, 'unexpected_answer');
      if (input.units === 0 && claim !== null) return unavailable(requestKey, 'unexpected_answer');
      return {
        decision: 'allowed', requestKey, claim: claim as 'reserved' | 'held' | 'consumed' | null,
        newlyReserved: row.newly_reserved, limit, used, outstanding, periodEnd,
      };
    }
    if (row.decision === 'quota_exceeded' && allowedUntil != null) {
      return {
        decision: 'quota_exceeded', requestKey, code: 'PLAN_LIMIT_EXCEEDED', message: quotaExceededMessage(used, limit, periodEnd),
        limit, allowedUntil, used, outstanding, periodEnd,
      };
    }
    return unavailable(requestKey, 'unexpected_answer');
  } catch {
    return unavailable(requestKey, 'threw');
  }
}

/** Settle a canonical request. Idempotent; never throws. 'unavailable' leaves the claim as it was (still counted). */
export async function settleEntitlement(
  input: { organizationId: string; resource: EntitlementResource; requestKey: string; outcome: SettlementOutcome },
  deps: EntitlementDeps = {},
): Promise<SettlementResult> {
  const fail = (reason: EntitlementUnavailableReason): SettlementResult => ({ status: 'unavailable', transitioned: false, claim: null, prior: null, reason });
  try {
    const org = uuidOf(input?.organizationId);
    const key = typeof input?.requestKey === 'string' ? input.requestKey : '';
    if (!org || input.resource !== ENTITLEMENT_RESOURCE || !KEY.test(key)
        || !['consume', 'release', 'hold_unknown'].includes(input.outcome)) return fail('invalid_request');
    const answer = await withTimeout((deps.rpc ?? ownedDbRpc)('usage_claim_settle', {
      p_organization_id: org, p_resource_key: input.resource, p_request_key: key, p_outcome: input.outcome,
    }), deps.timeoutMs ?? ENTITLEMENT_TIMEOUT_MS);
    if (answer === TIMED_OUT) return fail('timeout');
    if ((answer as { error?: unknown } | null)?.error != null) return fail('claim_store_unreadable');
    const row = oneRow(answer);
    if (!row || !['settled', 'already', 'none'].includes(String(row.status)) || typeof row.transitioned !== 'boolean') {
      return fail('unexpected_answer');
    }
    const claim = row.claim_state == null ? null : String(row.claim_state);
    const prior = row.prior_state == null ? null : String(row.prior_state);
    return { status: row.status as 'settled' | 'already' | 'none', transitioned: row.transitioned, claim, prior };
  } catch {
    return fail('threw');
  }
}

/**
 * Register decision C-O1: a Sales Navigator (Control Tower) run claims with units 0 while the pricing HOLD stands -
 * check only (nothing recorded, nothing metered), still FAIL-CLOSED; its daily quota (reserveSalesNavQuota) remains
 * the extraction limit. B calls this at submission / resume, A after claiming the run lease. A run id that is not a
 * uuid is 'unavailable' (invalid_request). Never throws.
 */
export async function decideSalesNavRunEntitlement(
  input: { organizationId: string; runId: string },
  deps: EntitlementDeps = {},
): Promise<EntitlementDecision> {
  const requestKey = salesNavRunRequestKey(input?.runId);
  if (!requestKey) return unavailable(String(input?.runId ?? ''), 'invalid_request');
  return decideEntitlement({ organizationId: input.organizationId, resource: ENTITLEMENT_RESOURCE, requestKey, units: 0 }, deps);
}

// ── community_ai_actions settlement (the work row is the source of truth) ──────────────────────────────────────

const TERMINAL_ROW = new Set(['executed', 'failed', 'skipped']);

/** consume | release | hold_unknown for a certainty; null = nothing to settle (in flight). */
function outcomeForCertainty(c: SendCertainty): SettlementOutcome | null {
  if (c === 'confirmed_sent' || c === 'sent_unconfirmed') return 'consume';
  if (c === 'outcome_unknown') return 'hold_unknown';
  if (c === 'confirmed_not_sent') return 'release';
  return null;
}

/**
 * The settlement a STORED row calls for. Only a terminal row (executed / failed / skipped) is settled: a pending /
 * approved / scheduled row is still work that may be handed out, so its reservation keeps counting.
 */
export function settlementForCommunityActionRow(row: {
  status?: unknown; skip_reason?: unknown; execution_result?: unknown; dispatch_lease_id?: unknown; dispatch_lease_expires_at?: unknown;
} | null | undefined, nowMs: number = Date.now()): SettlementOutcome | null {
  if (!row || !TERMINAL_ROW.has(String(row.status ?? ''))) return null;
  return outcomeForCertainty(classifyPersistedCertainty(row, nowMs));
}

/** The settlement an in-memory executor result calls for ('dispatched' = in flight = none). */
export function settlementForExecutionResult(result: { status?: unknown; reason?: unknown; error?: unknown } | null | undefined): SettlementOutcome | null {
  if (!result || result.status === 'dispatched') return null;
  return outcomeForCertainty(classifyResultCertainty(result as any));
}

export type CommunityUsageContext = { platform?: string | null; action_type?: string | null };

/**
 * Review F40-3 (Control Tower decision): a consume of a RELEASED claim - the work was called "proven not done" and is
 * now reported done - is metered (honest: the work happened) AND raised as an operator-visible anomaly: one audit row
 * and one error log naming the canonical key (no payload, no secrets). Never throws.
 */
async function raiseConsumedAfterRelease(organizationId: string, actionId: string, requestKey: string): Promise<void> {
  try {
    console.error('ENTITLEMENT_CONSUMED_AFTER_RELEASE', { organization_id: organizationId, request_key: requestKey });
    const { logAuditEvent } = await import('../auditLoggingService');
    await logAuditEvent({
      operation: 'UPDATE',
      table: 'usage_meter_claims',
      companyId: organizationId,
      userId: 'system:entitlement',
      success: true,
      errorMessage: 'ENTITLEMENT ANOMALY: a claim released as "not done" was consumed (the work was reported done) - metered once; check how the release was decided',
      metadata: { anomaly: 'consumed_after_release', request_key: requestKey, action_id: actionId },
    });
  } catch {
    /* the anomaly report never decides anything */
  }
}

/**
 * Settle a community action from a computed outcome. Consume meters usage_meter_monthly exactly once (the claim
 * register); a consume of a released claim raises the F40-3 anomaly. Never throws.
 */
export async function settleCommunityAction(
  input: { organizationId: string; actionId: string; outcome: SettlementOutcome | null; usage?: CommunityUsageContext },
  deps: EntitlementDeps = {},
): Promise<SettlementResult | { status: 'not_terminal' } | { status: 'invalid_key' }> {
  try {
    if (!input.outcome) return { status: 'not_terminal' };
    const requestKey = communityActionRequestKey(input.actionId);
    if (!requestKey) return { status: 'invalid_key' };
    const settled = await settleEntitlement(
      { organizationId: input.organizationId, resource: ENTITLEMENT_RESOURCE, requestKey, outcome: input.outcome }, deps);
    if (settled.status === 'unavailable') {
      console.warn('[entitlement] settle unavailable; the claim keeps counting until the sweep settles it', {
        action_id: input.actionId, outcome: input.outcome, reason: settled.reason,
      });
    }
    if (settled.status === 'settled' && settled.transitioned && input.outcome === 'consume' && settled.prior === 'released') {
      await raiseConsumedAfterRelease(input.organizationId, input.actionId, requestKey);
    }
    return settled;
  } catch {
    return { status: 'unavailable', transitioned: false, claim: null, prior: null, reason: 'threw' };
  }
}

const ROW_COLUMNS = 'id, organization_id, status, skip_reason, execution_result, dispatch_lease_id, dispatch_lease_expires_at, platform, action_type';

/** Re-read the stored row (org-scoped) and settle from it. Used by late / duplicate reports, resolution and the sweep. */
export async function settleCommunityActionFromStoredRow(
  input: { organizationId: string; actionId: string },
  deps: EntitlementDeps = {},
): Promise<SettlementResult | { status: 'not_terminal' } | { status: 'invalid_key' } | { status: 'row_unreadable' } | { status: 'row_absent' }> {
  try {
    const r = await withTimeout((deps.table ?? ownedDbTable)('community_ai_actions').select(ROW_COLUMNS)
      .eq('id', input.actionId).eq('organization_id', input.organizationId).maybeSingle(), deps.timeoutMs ?? ENTITLEMENT_TIMEOUT_MS);
    if (r === TIMED_OUT) return { status: 'row_unreadable' };
    const a = r as { data?: unknown; error?: unknown; status?: unknown };
    if (!a || a.error != null || a.status !== 200) return { status: 'row_unreadable' };
    if (a.data == null) return { status: 'row_absent' };
    const row = a.data as Record<string, unknown>;
    return settleCommunityAction({
      organizationId: input.organizationId,
      actionId: input.actionId,
      outcome: settlementForCommunityActionRow(row, (deps.now ?? (() => new Date()))().getTime()),
      usage: { platform: (row.platform as string | null) ?? null, action_type: (row.action_type as string | null) ?? null },
    }, deps);
  } catch {
    return { status: 'row_unreadable' };
  }
}

// ── settlement sweep (backstop; cron step in backend/scheduler/entitlementSettlementCronJob.ts) ──────────────────

export type SettlementSweepResult = {
  ok: boolean; scanned: number; consumed: number; released: number; held: number; open: number; errors: number; error?: string;
};

/**
 * Settle open claims (reserved / held) whose work row has become terminal. Inert until 20270315000040 is applied
 * (the read fails -> ok:false, nothing done). Only settles; never reserves, never re-sends. Never throws.
 */
export async function runEntitlementSettlementSweep(
  opts: { batchSize?: number; minAgeMs?: number } = {},
  deps: EntitlementDeps = {},
): Promise<SettlementSweepResult> {
  const out: SettlementSweepResult = { ok: false, scanned: 0, consumed: 0, released: 0, held: 0, open: 0, errors: 0 };
  try {
    const now = (deps.now ?? (() => new Date()))();
    const cutoff = new Date(now.getTime() - Math.max(0, opts.minAgeMs ?? 2 * 60_000)).toISOString();
    const batch = Math.min(500, Math.max(1, opts.batchSize ?? 200));
    const r = await withTimeout((deps.table ?? ownedDbTable)('usage_meter_claims')
      .select('organization_id, request_key, state, reserved_at')
      .in('state', ['reserved', 'held'])
      .lt('reserved_at', cutoff)
      .order('reserved_at', { ascending: true })
      .limit(batch), deps.timeoutMs ?? ENTITLEMENT_TIMEOUT_MS);
    if (r === TIMED_OUT) return { ...out, error: 'timeout' };
    const a = r as { data?: unknown; error?: unknown; status?: unknown };
    if (!a || a.error != null || a.status !== 200 || !Array.isArray(a.data)) {
      return { ...out, error: String((a?.error as { message?: string } | undefined)?.message ?? 'claims_unreadable') };
    }
    out.ok = true;
    for (const claim of a.data as Array<Record<string, unknown>>) {
      out.scanned += 1;
      const m = String(claim.request_key ?? '').match(/^community_ai_action:(.+)$/);
      if (!m) { out.open += 1; continue; } // salesnav runs never hold a claim (units 0)
      const s = await settleCommunityActionFromStoredRow({ organizationId: String(claim.organization_id), actionId: m[1] }, deps);
      if (s.status === 'settled' && 'transitioned' in s && s.transitioned) {
        if (s.claim === 'consumed') out.consumed += 1;
        else if (s.claim === 'released') out.released += 1;
        else if (s.claim === 'held') out.held += 1;
      } else if (s.status === 'unavailable' || s.status === 'row_unreadable') {
        out.errors += 1;
      } else {
        out.open += 1;
      }
    }
    return out;
  } catch (e: unknown) {
    return { ...out, ok: false, error: (e as Error)?.message || 'threw' };
  }
}
