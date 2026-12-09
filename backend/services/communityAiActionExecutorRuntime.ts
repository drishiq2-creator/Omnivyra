/** Community AI actions — execution runtime + dispatch — split from communityAiActionExecutor.ts (barrel preserved; importers unchanged). */
import { createHash, randomUUID } from 'crypto';
import { normalizePlatform } from '../constants/platforms';
import { notifyCommunityAi } from './communityAiNotificationService';
import { sendCommunityAiWebhooks } from './communityAiWebhookService';
import { supabase } from '../db/supabaseClient';

import { getPlaybookById } from './playbooks/playbookService';
import { validateActionAgainstPlaybook } from './playbooks/playbookValidator';
import {
  isKnownExecutionMode,
  normalizeExecutionModeInput,
  playbookExecutionModeDecision,
} from './communityAiExecutionModes';
import { getToken } from './platformTokenService';
import { executeRpaTask } from './rpaWorker/rpaWorkerService';
import { logCommunityAiActionEvent } from './communityAiActionLogService';
import {
  resolveCommunityAiPlatformPolicy,
  decideCommunityAiExecutionPolicy,
  type CommunityAiExecutionInitiator,
  type CommunityAiPolicyFlag,
} from './communityAiPlatformPolicyService';
import {
  decideEntitlement,
  communityActionRequestKey,
  ENTITLEMENT_RESOURCE,
  UNAVAILABLE_MESSAGE,
  settleCommunityAction,
  settlementForCommunityActionRow,
  settlementForExecutionResult,
  EntitlementUnavailableError,
  ENTITLEMENT_UNAVAILABLE_MAX_ATTEMPTS,
} from './entitlement/entitlementDecision';
import { ownedDbTable } from '../db/writeOwner';
import { toPersistedCommunityActionStatus, presentCommunityActionStatus, LOST_RESPONSE_SKIP_REASONS, classifyResultCertainty, mayAutoResend } from './communityAiPersistedStatus';
import { checkCommunityActionContactGovernance, contactGateAuditPayload } from './communityAiContactGovernanceGate';
import { checkOutreachSafeguard, outreachRefusalExecutionResult } from './outreachSafeguard/outreachSafeguard';

import { type CommunityAiAction, type ExecutionMode, type ResultStatus, type ExecutionResult, type MetricEventType, deriveAutoIdempotencyKey, recordExecutionMetric, TERMINAL_ROW_STATUSES, validateAction, requiresApproval, loadHistoryMetrics, resolveExecutionMode, recordManualSimulation, runApiExecution, runRpaExecution, prepareBrowserDispatch, buildDmCommandChain, CredentialsUnavailableError, isDmActionType } from './communityAiActionExecutorContracts';

export async function advanceCommandChain(input: {
  actionId: string;
  organizationId: string;
  correlationId: string;
}): Promise<{ advanced: boolean; next_index?: number; error?: string }> {
  try {
    const { data: row, error: readErr } = await ownedDbTable('community_ai_actions')
      .select('id, command_chain, command_chain_index, status')
      .eq('id', input.actionId)
      .maybeSingle();
    if (readErr || !row) return { advanced: false, error: 'ACTION_NOT_FOUND' };
    const chain = (row as any).command_chain as CommandChainStep[] | null;
    const index = ((row as any).command_chain_index as number | null) ?? 0;
    if (!Array.isArray(chain) || chain.length === 0) {
      return { advanced: false, error: 'NO_CHAIN' };
    }
    const nextIndex = index + 1;
    if (nextIndex >= chain.length) {
      return { advanced: false }; // caller should finalize terminal status
    }
    const { error: upErr } = await ownedDbTable('community_ai_actions')
      .update({
        status: 'pending',
        command_chain_index: nextIndex,
        dispatch_lease_id: null,
        dispatch_lease_expires_at: null,
        dispatch_lease_holder_id: null,
        dispatch_acknowledged_at: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', input.actionId);
    if (upErr) return { advanced: false, error: upErr.message };

    await recordExecutionMetric({
      organization_id: input.organizationId,
      action_id: input.actionId,
      correlation_id: input.correlationId,
      event_type: 'execution_started',
      metadata: { phase: 'chain_advance', next_index: nextIndex },
    });
    return { advanced: true, next_index: nextIndex };
  } catch (err: any) {
    return { advanced: false, error: err?.message || 'CHAIN_ADVANCE_FAILED' };
  }
}

const emitWebhook = async (
  action: CommunityAiAction,
  event: 'executed' | 'failed' | 'sent_unverified',
  enabled: boolean
) => {
  if (!enabled) return;
  try {
    const base = {
      tenant_id: action.tenant_id,
      organization_id: action.organization_id,
      action_id: action.id,
      message: `Action ${event} on ${action.platform}`,
    };
    const metadata = { platform: action.platform, action_type: action.action_type };
    // Webhook contract: an unconfirmed send is event 'executed' with confirmed: false (b3 ruling; see
    // communityAiWebhookService). The log records it as 'sent_unverified'; the webhook keeps 'executed' for compatibility.
    await sendCommunityAiWebhooks(
      event === 'failed'
        ? { ...base, event_type: 'failed', metadata }
        : { ...base, event_type: 'executed', metadata: { ...metadata, confirmed: event === 'executed' } },
    );
  } catch (error: any) {
    console.warn('COMMUNITY_AI_WEBHOOK_FAILED', error?.message || error);
  }
};

/**
 * ENTITLEMENT (Agent C, 2026-11-29): settle this action's canonical claim from the attempt's result - consume when
 * it was (or may have been, unconfirmed) sent, hold when the outcome is unknown, release when provably not sent;
 * 'dispatched' (in flight to the extension) settles nothing. Consume meters usage_meter_monthly exactly once
 * (settleCommunityAction). Replaces the unkeyed incrementUsageMeter and the cost-less logUsageEvent the ledger always
 * refused (critical pricing_missing anomaly, no row). Never throws.
 */
const recordUsage = async (action: CommunityAiAction, result: ExecutionResult) => {
  await settleCommunityAction({
    organizationId: action.organization_id,
    actionId: action.id,
    outcome: settlementForExecutionResult(result as any),
    usage: { platform: action.platform ?? null, action_type: action.action_type ?? null },
  });
};

/**
 * Central row-write for a finished execution. This is the ONLY code path
 * permitted to touch community_ai_actions.status / execution_mode /
 * execution_result / idempotency_key / execution_correlation_id / lease
 * fields. Every other caller must route through here.
 *
 * Contract:
 *  - 'dispatched' is an executor-internal hint meaning "queued for the
 *    browser extension". The row is written back as 'pending' so the
 *    extension's /commands route can claim it; the real 'dispatched' state
 *    is stamped there under a lease.
 *  - Any terminal status (executed / sent_unverified / failed / skipped /
 *    blocked) clears all lease fields defensively.
 *  - Idempotency-key: if absent on the row, stamped from the caller value
 *    or — if none supplied — from a deterministic hash over
 *    (organization_id, platform, action_type, target_id).
 *  - Accepts a leaseGuard so the /action-result route can require a CAS
 *    match on (dispatch_lease_id, dispatch_lease_holder_id) as part of the
 *    same atomic update.
 *  - Accepts expectedFromStatuses so state-machine transitions are enforced
 *    at write time (zero rows matched → returns { ok: false }).
 *
 * Returns { ok, current_status, error? }. Callers should treat ok=false
 * as "row was not in the expected state" and react accordingly.
 */
export type CommandChainStep = {
  action_type: string;
  payload?: Record<string, unknown>;
};

export async function persistExecutionResult(input: {
  actionId: string;
  organizationId: string;
  result: ExecutionResult;
  correlationId: string;
  idempotencyKey?: string | null;
  leaseGuard?: { expectedLeaseId: string; expectedHolderId: string };
  expectedFromStatuses?: string[];
  rowHint?: { platform?: string | null; action_type?: string | null; target_id?: string | null };
  final_text?: string | null;
  /**
   * Optional multi-step dispatch plan for the Chrome extension. When set,
   * /api/extension/commands emits command_chain[command_chain_index] as
   * the next step; /api/extension/action-result advances the index on
   * intermediate success and marks the row terminal on the last step.
   */
  command_chain?: CommandChainStep[];
}): Promise<{ ok: boolean; current_status?: string; error?: string; deduplicated?: boolean; prior_action_id?: string | null }> {
  const result = input.result;
  // Round 26 (integration review H-2): Production's community_ai_actions_status_check admits only
  // pending | approved | executed | failed | skipped — there is NO 'blocked'. A 'blocked' write is rejected, the row
  // stays 'pending' and is re-offered / re-gated forever. A terminal refusal is therefore stored as 'skipped' with its
  // reason in skip_reason (a column Production has). The in-memory result handed back to the caller is unchanged.
  // Round 28: every write goes through the one CHECK-faithful mapping
  // (communityAiPersistedStatus): sent_unverified -> skipped/SENT_UNVERIFIED,
  // an unknown RPA outcome -> skipped/OUTCOME_UNKNOWN, blocked -> skipped.
  const persisted = toPersistedCommunityActionStatus(result);
  const finalStatus: string = persisted.status;
  const skipReason = persisted.skip_reason;
  /** The send happened or may have happened (confirmed or not): stamp executed_at, count a send. */
  const sendIssued = result.status === 'executed' || result.status === 'sent_unverified';
  const effectiveMode = result.execution_mode || null;

  const update: Record<string, any> = {
    status: finalStatus,
    ...(skipReason ? { skip_reason: skipReason } : {}),
    execution_correlation_id: input.correlationId,
    execution_result: {
      ...result,
      execution_mode: effectiveMode,
      final_text: input.final_text ?? undefined,
      source: (result as any)?.response?.source || 'executor',
    },
    updated_at: new Date().toISOString(),
  };
  if (effectiveMode) update.execution_mode = effectiveMode;
  if (input.final_text != null) update.final_text = input.final_text;
  if (Array.isArray(input.command_chain) && input.command_chain.length > 0) {
    update.command_chain = input.command_chain;
    update.command_chain_index = 0;
  } else if (result.status === 'dispatched') {
    // Agent E (2026-11-28): a NEW browser dispatch without a chain re-pends the row. A chain (and its index) left on
    // the row by an earlier dispatch - a DM chain the user cancelled, or one that failed mid-way - must not survive:
    // the hand-out would emit that stale step (e.g. continue_thread) instead of this dispatch.
    update.command_chain = null;
    update.command_chain_index = 0;
  }

  if (TERMINAL_ROW_STATUSES.has(finalStatus)) {
    update.dispatch_lease_id = null;
    update.dispatch_lease_expires_at = null;
    update.dispatch_lease_holder_id = null;
    update.dispatch_acknowledged_at = null;
    if (sendIssued) {
      update.executed_at = new Date().toISOString();
    }
  }

  // Stamp idempotency key: prefer caller, then row-hint hash.
  if (input.idempotencyKey && input.idempotencyKey.trim().length > 0) {
    update.idempotency_key = input.idempotencyKey.trim();
  } else if (input.rowHint) {
    update.idempotency_key = deriveAutoIdempotencyKey({
      organization_id: input.organizationId,
      platform: input.rowHint.platform ?? null,
      action_type: input.rowHint.action_type ?? null,
      target_id: input.rowHint.target_id ?? null,
    });
  }

  let q = ownedDbTable('community_ai_actions').update(update).eq('id', input.actionId);
  if (input.expectedFromStatuses && input.expectedFromStatuses.length > 0) {
    q = q.in('status', input.expectedFromStatuses);
  }
  if (input.leaseGuard) {
    q = q.eq('dispatch_lease_id', input.leaseGuard.expectedLeaseId)
         .eq('dispatch_lease_holder_id', input.leaseGuard.expectedHolderId);
  }

  const { data: updated, error: updateError } = await q.select('id, status').maybeSingle();

  if (updateError) {
    // Unique-index collision (idempotency_key) surfaces here. Resolve by
    // returning the prior terminal row so the caller can reply idempotently.
    if (update.idempotency_key) {
      const { data: prior } = await ownedDbTable('community_ai_actions')
        .select('id, status, skip_reason')
        .eq('organization_id', input.organizationId)
        .eq('idempotency_key', update.idempotency_key)
        .maybeSingle();
      if (prior?.id) {
        return {
          ok: true,
          current_status: presentCommunityActionStatus(prior) || finalStatus,
          deduplicated: true,
          prior_action_id: prior.id,
        };
      }
    }
    return { ok: false, error: updateError.message };
  }
  if (!updated) {
    const { data: latest } = await ownedDbTable('community_ai_actions')
      .select('status')
      .eq('id', input.actionId)
      .maybeSingle();
    return { ok: false, current_status: latest?.status ?? undefined, error: 'STATE_MISMATCH' };
  }

  // Emit terminal-state metrics. 'dispatched' (stored as 'pending') is
  // in-flight, so no success/failure metric yet — /action-result will emit
  // on terminal transition.
  if (sendIssued) {
    await recordExecutionMetric({
      organization_id: input.organizationId,
      action_id: input.actionId,
      correlation_id: input.correlationId,
      event_type: 'execution_success',
      platform: input.rowHint?.platform ?? null,
      action_type: input.rowHint?.action_type ?? null,
      execution_mode: effectiveMode,
      metadata: {
        status: result.status,
        platform_id: result.platform_id ?? null,
      },
    });
  } else if (finalStatus === 'failed' || (finalStatus === 'skipped' && !LOST_RESPONSE_SKIP_REASONS.has(String(skipReason ?? '')))) {
    // A lost/unknown outcome is neither a success nor a failure: no metric claims either.
    await recordExecutionMetric({
      organization_id: input.organizationId,
      action_id: input.actionId,
      correlation_id: input.correlationId,
      event_type: 'execution_failed',
      platform: input.rowHint?.platform ?? null,
      action_type: input.rowHint?.action_type ?? null,
      execution_mode: effectiveMode,
      metadata: {
        status: finalStatus,
        error: typeof result.error === 'string' ? result.error : result.error ?? null,
        reason: result.reason ?? null,
      },
    });
  }

  // ENTITLEMENT (Agent C, 2026-11-29): settle the canonical claim from what THIS terminal write stored (a non-terminal
  // write - 'dispatched' re-pended - settles nothing). Idempotent; never throws; a failed settle leaves the claim
  // counted for the sweep.
  await settleCommunityAction({
    organizationId: input.organizationId,
    actionId: input.actionId,
    outcome: settlementForCommunityActionRow({ status: finalStatus, skip_reason: skipReason ?? null, execution_result: update.execution_result }),
    usage: { platform: input.rowHint?.platform ?? null, action_type: input.rowHint?.action_type ?? null },
  });

  return { ok: true, current_status: updated.status };
}

/**
 * PRE-SEND UNAVAILABLE (Agent C, 2026-11-29): a gate whose STORE could not be read before the send boundary (plan
 * entitlement, contact governance) has not decided anything about the work - nothing was sent and nothing claimed. The
 * work stays re-executable in its current status:
 *  - a caller with a pre-send path (it passes `send_boundary`: the manual execute route, the scheduler) gets a throw
 *    and releases its claim (503 retryable / the scheduler's bounded pre-send counter);
 *  - any other caller gets a non-terminal 'blocked' result (response.pre_send_unavailable = gate) that executeAction
 *    does NOT persist as terminal; it records the attempt and, after PRE_SEND_UNAVAILABLE_MAX_ATTEMPTS consecutive
 *    refusals of that gate, surfaces it: terminal 'failed' <CODE>_EXHAUSTED, sent:false (user-retryable), notified.
 * Decisions stay terminal: quota_exceeded, CONTACT_SUPPRESSED, CONTACT_IDENTITY_UNRESOLVED.
 */
export type PreSendGate = 'entitlement' | 'contact_governance' | 'credentials';
const PRE_SEND_GATE_CODE: Record<PreSendGate, string> = {
  entitlement: 'ENTITLEMENT_UNAVAILABLE',
  contact_governance: 'CONTACT_GOVERNANCE_UNAVAILABLE',
  // G pass (a) round 3 B-2: the platform token could not be checked (token store / OAuth config unreadable).
  credentials: 'CREDENTIALS_UNAVAILABLE',
};
const PRE_SEND_GATE_TEXT: Record<PreSendGate, string> = {
  entitlement: 'the plan allowance could not be confirmed',
  contact_governance: 'the contact-suppression check could not be completed',
  credentials: 'the platform connection could not be checked',
};
export const PRE_SEND_UNAVAILABLE_MAX_ATTEMPTS = ENTITLEMENT_UNAVAILABLE_MAX_ATTEMPTS;

/** Round 4 SAFETY: an X (Twitter) direct message: only the API connector's consent gate may send it. */
function isXDirectMessage(action: CommunityAiAction): boolean {
  // Round 5 item 1: the canonical platform normalisation (covers every X alias, e.g. 'tw', 'x', 'twitter').
  // Round 6 NB-8: the shared DM_ACTION_TYPES list (the same one buildDmCommandChain uses).
  return normalizePlatform(action.platform) === 'twitter' && isDmActionType(action.action_type);
}

/** Thrown before the send boundary for a caller with a pre-send path; carries the gate's code. */
export class PreSendUnavailableError extends Error {
  constructor(readonly gate: PreSendGate, readonly reason: string | null, message: string) {
    super(`${PRE_SEND_GATE_CODE[gate]}${reason ? ` (${reason})` : ''}: ${message}`);
    this.name = 'PreSendUnavailableError';
  }
  get code(): string { return PRE_SEND_GATE_CODE[this.gate]; }
}

/** The pre-send rule's answer at a gate: a throw (pre-send path) or the non-terminal result. */
function preSendUnavailable(
  gate: PreSendGate,
  action: CommunityAiAction,
  options: { source?: string; send_boundary?: { reached: boolean } } | undefined,
  reason: string | null,
  message: string,
): ExecutionResult {
  console.warn(`COMMUNITY_AI_${PRE_SEND_GATE_CODE[gate]}`, action.id, { reason, source: options?.source ?? null });
  if (options?.send_boundary) {
    if (gate === 'entitlement') throw new EntitlementUnavailableError((reason ?? 'invalid_request') as any, message);
    throw new PreSendUnavailableError(gate, reason, message);
  }
  return {
    ok: false,
    status: 'blocked',
    reason: PRE_SEND_GATE_CODE[gate],
    error: { code: PRE_SEND_GATE_CODE[gate], message, reason, retryable: true },
    response: { pre_send_unavailable: gate, ...(gate === 'entitlement' ? { entitlement_not_started: true } : {}) },
  };
}

/**
 * Record one pre-send 'unavailable' refusal of `gate` on the row (execution_result.<gate>_unavailable_attempts, the
 * last reason and time), guarded on the row's CURRENT status (and our lease, when we hold one) so it never moves the
 * row. At PRE_SEND_UNAVAILABLE_MAX_ATTEMPTS it is surfaced: terminal 'failed' <CODE>_EXHAUSTED (nothing sent - a user
 * may retry it) plus a notification. Never throws; a failed bookkeeping write leaves the row as it was.
 */
async function recordPreSendUnavailableAttempt(
  gate: PreSendGate,
  action: CommunityAiAction,
  runResult: ExecutionResult,
  correlationId: string,
  leaseGuard?: { expectedLeaseId: string; expectedHolderId: string },
): Promise<ExecutionResult> {
  const field = `${gate}_unavailable_attempts`;
  try {
    const { data: row, error } = await ownedDbTable('community_ai_actions')
      .select('id, status, execution_result')
      .eq('id', action.id)
      .eq('organization_id', action.organization_id)
      .maybeSingle();
    if (error || !row) return runResult;
    const prior = row.execution_result && typeof row.execution_result === 'object' ? (row.execution_result as Record<string, any>) : {};
    const attempts = (Number(prior[field]) || 0) + 1;
    const reason = (runResult.error as { reason?: string } | undefined)?.reason ?? null;
    if (attempts >= PRE_SEND_UNAVAILABLE_MAX_ATTEMPTS) {
      const exhausted: ExecutionResult = {
        ok: false,
        status: 'failed',
        error: `${PRE_SEND_GATE_CODE[gate]}_EXHAUSTED`,
        response: { source: gate, [field]: attempts, last_reason: reason, sent: false },
      };
      const written = await persistExecutionResult({
        actionId: action.id,
        organizationId: action.organization_id,
        result: exhausted,
        correlationId,
        leaseGuard,
        expectedFromStatuses: [String(row.status)],
        rowHint: { platform: action.platform, action_type: action.action_type, target_id: action.target_id },
      });
      if (!written.ok) return runResult;
      try {
        await notifyCommunityAi({
          tenant_id: action.tenant_id,
          organization_id: action.organization_id,
          action_id: action.id,
          event_type: 'failed',
          message: `Action on ${action.platform} not started: ${PRE_SEND_GATE_TEXT[gate]} ${attempts} times. Nothing was sent; retry it when the service is available.`,
        });
      } catch (e: any) {
        console.warn('COMMUNITY_AI_NOTIFY_FAILED', e?.message || e);
      }
      return { ...exhausted, correlation_id: correlationId };
    }
    let q = ownedDbTable('community_ai_actions')
      .update({
        execution_result: {
          ...prior,
          [field]: attempts,
          [`last_${gate}_unavailable_reason`]: reason,
          [`last_${gate}_unavailable_at`]: new Date().toISOString(),
        },
        updated_at: new Date().toISOString(),
      })
      .eq('id', action.id)
      .eq('organization_id', action.organization_id)
      .eq('status', String(row.status));
    if (leaseGuard) q = q.eq('dispatch_lease_id', leaseGuard.expectedLeaseId).eq('dispatch_lease_holder_id', leaseGuard.expectedHolderId);
    await q.select('id').maybeSingle();
    return { ...runResult, response: { ...(runResult.response as Record<string, unknown>), [field]: attempts } };
  } catch {
    return runResult;
  }
}

export const executeAction = async (
  action: CommunityAiAction,
  approved: boolean,
  options?: {
    notify?: boolean;
    webhook?: boolean;
    source?: 'manual' | 'auto' | 'scheduler' | 'bulk';
    /** If true, executeAction takes full responsibility for writing the
     *  terminal row state; callers must NOT write status/execution_mode/
     *  execution_result themselves. When false (default), the executor
     *  only returns the result and the caller persists (legacy behaviour,
     *  retained for ad-hoc engagement API paths that don't persist rows). */
    persist?: boolean;
    /** Caller-supplied correlation id. If omitted, the executor generates
     *  one and returns it on `result.correlation_id`. */
    correlation_id?: string;
    /** Caller-supplied idempotency key for the row write. */
    idempotency_key?: string;
    /** final_text to record on persist. */
    final_text?: string | null;
    /** The caller holds this dispatch lease: the persist lands only while it
     *  still does (STATE_MISMATCH otherwise). Used by the manual execute route. */
    lease_guard?: { expectedLeaseId: string; expectedHolderId: string };
    /** Set to reached=true immediately before the provider call (the per-mode
     *  switch in runExecution). A throw while it is false is provably pre-send. */
    send_boundary?: { reached: boolean };
    /** When true + persist:true, insert a minimal `pending` row for the
     *  given action id if none exists. Used by ad-hoc callers (engagement
     *  APIs, bulk engagement) that pass a synthetic action id rather than
     *  reading a pre-persisted row. */
    auto_insert?: boolean;
    /** Mark this invocation as automation-driven. Surfaced on the
     *  ExecutionResult as `auto_executed`, stamped into the row's
     *  execution_result for audit, and echoed back so UIs can badge
     *  the outcome (e.g. "Auto-replied"). The execution pipeline is
     *  otherwise unchanged — this is metadata only, NOT a behaviour
     *  toggle. The decision to call executeAction with auto:true is
     *  made by the automation service. */
    auto?: boolean;
    /** Audit join key: the automation_logs row id that decided this
     *  run. Threaded into execution_result.metadata for traceability. */
    automation_decision_log_id?: string;
  }
): Promise<ExecutionResult> => {
  const correlationId = options?.correlation_id || randomUUID();
  const metricBase = {
    organization_id: action.organization_id,
    action_id: action.id,
    correlation_id: correlationId,
    platform: action.platform,
    action_type: action.action_type,
  };

  await recordExecutionMetric({
    ...metricBase,
    event_type: 'execution_started',
    execution_mode: action.execution_mode ?? null,
    metadata: { source: options?.source || 'unknown' },
  });

  // auto_insert: for ad-hoc callers that synthesize an action id on the
  // fly (engagement APIs, bulk engagement). Inserts a minimal pending row
  // if none exists so the downstream persist path has something to update.
  if (options?.persist && options?.auto_insert) {
    const { data: existing } = await ownedDbTable('community_ai_actions')
      .select('id')
      .eq('id', action.id)
      .maybeSingle();
    if (!existing) {
      const { error: insertError } = await ownedDbTable('community_ai_actions')
        .insert({
          id: action.id,
          tenant_id: action.tenant_id,
          organization_id: action.organization_id,
          platform: action.platform,
          action_type: action.action_type,
          target_id: action.target_id,
          suggested_text: action.suggested_text,
          risk_level: action.risk_level ?? 'low',
          requires_human_approval: false,
          requires_approval: action.requires_approval ?? null,
          execution_mode: action.execution_mode ?? null,
          playbook_id: action.playbook_id ?? null,
          tone_used: action.tone_used ?? null,
          acting_user_id: action.acting_user_id ?? null,
          status: 'pending',
          execution_correlation_id: correlationId,
          // G D8 C-18: a CALLER idempotency key is stamped on the row it creates, so the (organization_id,
          // idempotency_key) unique index (20260522) is the claim - checked BEFORE runExecution, not only at persist.
          ...(options?.idempotency_key ? { idempotency_key: options.idempotency_key } : {}),
          // Round 28 (review K-1): approved_at is the approval of record the
          // scheduler, RPA retry and extension hand-out rely on. Only a human
          // initiated send (manual / bulk click in this request) may stamp it;
          // an automated insert (auto rules, automation) carries none.
          approved_at: HUMAN_INITIATED_SOURCES.has(resolveExecutionInitiator(options)) ? new Date().toISOString() : null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
      if (insertError && String(insertError.code || '') === '23505' && options?.idempotency_key) {
        // G D8 C-18: another request already holds this caller key - running would be a second provider call.
        return {
          ok: false,
          status: 'skipped',
          reason: 'IDEMPOTENCY_KEY_IN_USE',
          error: 'IDEMPOTENCY_KEY_IN_USE',
          correlation_id: correlationId,
          execution_mode: action.execution_mode ?? undefined,
        } as ExecutionResult;
      }
      if (insertError && !String(insertError.code || '').match(/^23505$/)) {
        // 23505 = unique_violation (row inserted concurrently) — safe to ignore.
        throw new Error(`community_ai_action_auto_insert_failed:${insertError.message}`);
      }
    }
  }

  const runResult = await runExecution(action, approved, options);
  runResult.correlation_id = correlationId;
  // PRE-SEND UNAVAILABLE (Agent C, 2026-11-29): an unreadable gate store (plan entitlement, contact governance) before
  // the send boundary leaves the row as it is (re-executable, nothing claimed). The attempt is recorded on the row;
  // after PRE_SEND_UNAVAILABLE_MAX_ATTEMPTS consecutive refusals it is surfaced (terminal 'failed', user-retryable,
  // notified) instead of retried silently.
  const preSendGate = (runResult.response as { pre_send_unavailable?: PreSendGate } | undefined)?.pre_send_unavailable;
  if (options?.persist && (preSendGate === 'entitlement' || preSendGate === 'contact_governance' || preSendGate === 'credentials')) {
    return recordPreSendUnavailableAttempt(preSendGate, action, runResult, correlationId, options?.lease_guard);
  }
  // Echo automation-entry metadata back on the result. These are pure
  // pass-throughs: the execution pipeline behaves identically whether
  // auto or manual. UIs use auto_executed to badge the outcome; ops
  // use automation_decision_log_id to join back to automation_logs.
  if (options?.auto) {
    runResult.auto_executed = true;
    runResult.automation_decision_log_id = options?.automation_decision_log_id ?? null;
  }

  if (options?.persist) {
    const chain = (runResult as ExecutionResult & { command_chain?: CommandChainStep[] }).command_chain;
    const persistOutcome = await persistExecutionResult({
      actionId: action.id,
      organizationId: action.organization_id,
      result: runResult,
      correlationId,
      idempotencyKey: options?.idempotency_key ?? null,
      final_text: options?.final_text ?? null,
      leaseGuard: options?.lease_guard,
      command_chain: Array.isArray(chain) && chain.length > 0 ? chain : undefined,
      rowHint: {
        platform: action.platform,
        action_type: action.action_type,
        target_id: action.target_id,
      },
    });
    if (!persistOutcome.ok) {
      // Persist failed but execution itself may have happened. Surface both.
      // G D6 C-14: when the run was a SEND (anything the shared classifier does not call confirmed_not_sent:
      // executed / sent_unverified / dispatched / outcome unknown) the outcome is UNKNOWN - say so with the reason, so no
      // caller reads this 'failed' as "nothing was sent" and re-sends (classifyResultCertainty agrees via persist_error).
      const ranASend = classifyResultCertainty(runResult) !== 'confirmed_not_sent';
      return {
        ...runResult,
        ok: false,
        status: 'failed',
        ...(ranASend ? { reason: 'OUTCOME_UNKNOWN' } : {}),
        error: persistOutcome.error || 'PERSIST_FAILED',
        response: { ...(runResult.response || {}), persist_error: persistOutcome.error || 'PERSIST_FAILED', current_status: persistOutcome.current_status },
      };
    }
    // Dedup: persist hit the (org, idempotency_key) unique index, meaning a
    // prior row already terminalized this action. Reflect the prior terminal
    // status instead of whatever the second runExecution produced — otherwise
    // a second click on a successful Like would surface as 502 "Execution
    // failed" even though LinkedIn already accepted the like.
    if (persistOutcome.deduplicated && persistOutcome.current_status) {
      const priorStatus = persistOutcome.current_status;
      const priorIsTerminalSuccess = priorStatus === 'executed' || priorStatus === 'sent_unverified';
      return {
        ok: priorIsTerminalSuccess,
        status: priorStatus,
        deduplicated: true,
        prior_action_id: persistOutcome.prior_action_id ?? null,
        correlation_id: correlationId,
        execution_mode: runResult.execution_mode,
        response: {
          ...(runResult.response || {}),
          dedup: {
            reason: 'idempotency_key_collision',
            prior_status: priorStatus,
            prior_action_id: persistOutcome.prior_action_id ?? null,
          },
        },
      } as ExecutionResult;
    }
  }

  return runResult;
};

/**
 * Round 28: the policy initiator of an executeAction call. `auto: true` is
 * always automation. Otherwise only an explicit, known source counts; anything
 * else (missing, misspelt, a future source nobody mapped) is 'unknown' and the
 * evaluator refuses it. Never defaults to 'manual'.
 */
const EXECUTOR_SOURCES: ReadonlySet<string> = new Set(['manual', 'bulk', 'auto', 'scheduler']);
const HUMAN_INITIATED_SOURCES: ReadonlySet<string> = new Set(['manual', 'bulk']);
export const resolveExecutionInitiator = (
  options?: { source?: string; auto?: boolean }
): CommunityAiExecutionInitiator => {
  if (options?.auto === true) return 'auto';
  const source = typeof options?.source === 'string' ? options.source : '';
  return (EXECUTOR_SOURCES.has(source) ? source : 'unknown') as CommunityAiExecutionInitiator;
};

/** Keep the audit/event flag names existing dashboards and tests read. */
const legacyPolicyFlag = (flag: CommunityAiPolicyFlag): string =>
  flag === 'policy_unreadable' ? 'execution_enabled' : flag;

/**
 * Core execution flow, free of row-write responsibility. Returns the
 * result; persistence is the caller's responsibility via persist:true or a
 * direct call to persistExecutionResult.
 */
const runExecution = async (
  action: CommunityAiAction,
  approved: boolean,
  options?: { notify?: boolean; webhook?: boolean; source?: 'manual' | 'auto' | 'scheduler' | 'bulk'; auto?: boolean; send_boundary?: { reached: boolean } }
): Promise<ExecutionResult> => {
  // Round 28 (kill-switch caller integration, review P-2): ONE policy decision
  // for every executeAction caller, from the fail-closed evaluator. The
  // initiator is the caller's declared source; a missing or unrecognised
  // source is NOT treated as manual (it is refused initiator_unknown).
  //   - missing policy row: automated initiators (auto, scheduler) refused;
  //     human-initiated manual / bulk sends keep the documented defaults;
  //   - unreadable policy: everything refused;
  //   - configured row: execution_enabled, auto_rules_enabled (auto only),
  //     approval of record (scheduler) and require_human_approval as before.
  // Reason strings are unchanged (PLATFORM_POLICY / HUMAN_APPROVAL_REQUIRED);
  // the evaluator's code is added as policy_reason_code.
  const policyResolution = await resolveCommunityAiPlatformPolicy();
  const initiator = resolveExecutionInitiator(options);
  const policyDecision = decideCommunityAiExecutionPolicy(policyResolution, {
    initiator,
    approved_at: action.approved_at ?? null,
  });
  if (policyDecision.allowed === false) {
    const sourceLabel = options?.source || 'unknown';
    if (policyDecision.reason_code !== 'approval_required' && policyDecision.reason_code !== 'auto_rules_disabled') {
      await ownedDbTable('audit_logs').insert({
        actor_user_id: null,
        action: 'COMMUNITY_AI_PLATFORM_POLICY_BLOCK',
        metadata: {
          policy_flag: legacyPolicyFlag(policyDecision.policy_flag),
          reason_code: policyDecision.reason_code,
          policy_state: policyDecision.policy_state,
          action_id: action.id,
          source: sourceLabel,
        },
        created_at: new Date().toISOString(),
      });
    }
    await logCommunityAiActionEvent({
      action_id: action.id,
      tenant_id: action.tenant_id,
      organization_id: action.organization_id,
      event_type: 'skipped_due_to_platform_policy',
      event_payload: {
        policy_flag: legacyPolicyFlag(policyDecision.policy_flag),
        reason_code: policyDecision.reason_code,
        policy_state: policyDecision.policy_state,
        source: sourceLabel,
      },
    });
    return {
      ok: false,
      status: 'skipped',
      reason: policyDecision.reason_code === 'approval_required' ? 'HUMAN_APPROVAL_REQUIRED' : 'PLATFORM_POLICY',
      policy_reason_code: policyDecision.reason_code,
    };
  }

  const validation = validateAction(action);
  if (!validation.ok) {
    return { ok: false, status: 'failed', error: validation.error };
  }

  // Phase C: closed execution-mode enum, fail closed before any gate reads or
  // side effect. An unknown declared mode is never probed or defaulted.
  const declaredMode = normalizeExecutionModeInput(action.execution_mode);
  if (declaredMode !== null && !isKnownExecutionMode(declaredMode)) {
    return { ok: false, status: 'failed', error: 'EXECUTION_MODE_INVALID' };
  }

  if (requiresApproval(action, approved)) {
    return { ok: false, status: 'failed', error: 'APPROVAL_REQUIRED' };
  }

  // Round 24D / G-7 — contact governance. Every mode (api, rpa, browser
  // command chain, manual) passes here before any side effect, so a
  // suppressed recipient is refused for every caller (execute route,
  // scheduler, auto rules, bulk, engagement reply, response orchestrator).
  // A real suppression is a terminal 'skipped' (skip_reason CONTACT_SUPPRESSED; Production has no 'blocked'); an unreadable governance
  // store is fail-closed as 'skipped' (no false suppression is recorded).
  const contactGate = await checkCommunityActionContactGovernance(action);
  if (contactGate.allowed === false) {
    await logCommunityAiActionEvent({
      action_id: action.id,
      tenant_id: action.tenant_id,
      organization_id: action.organization_id,
      event_type: 'skipped',
      event_payload: contactGateAuditPayload(contactGate, { source: options?.source || 'unknown', boundary: 'executor' }),
    });
    if (contactGate.code === 'CONTACT_SUPPRESSED') {
      return {
        ok: false,
        status: 'skipped',
        reason: 'CONTACT_SUPPRESSED',
        error: { code: 'CONTACT_SUPPRESSED', reason: contactGate.reason, store: contactGate.store },
      };
    }
    // Round 26 (S-1/S-2): the recipient/author could not be identified, so it
    // cannot be proven unsuppressed. Terminal for every caller (automated sends
    // fail closed and are not retried; a manual caller gets the reason code).
    if (contactGate.code === 'CONTACT_IDENTITY_UNRESOLVED') {
      return {
        ok: false,
        status: 'skipped',
        reason: 'CONTACT_IDENTITY_UNRESOLVED',
        error: { code: 'CONTACT_IDENTITY_UNRESOLVED', reason: contactGate.reason },
      };
    }
    // W-9 (Agent C, 2026-11-29): the governance STORE could not be read - that decides nothing about the recipient.
    // Nothing was sent (before the send boundary), so the row stays re-executable: the pre-send rule (a throw for a
    // caller with a pre-send path; otherwise a recorded, bounded, non-terminal refusal). Suppressed / unidentifiable
    // stay terminal above.
    return preSendUnavailable('contact_governance', action, options, contactGate.reason ?? null,
      'The contact-suppression check could not be completed, so nothing was sent. Please try again shortly.');
  }

  let executionMode: ExecutionMode;
  try {
    executionMode = await resolveExecutionMode(action);
  } catch (err) {
    // Round 3 B-2: the mode probe could not read the token: defer (never a silent browser fallback).
    if (err instanceof CredentialsUnavailableError) {
      // Round 5 item 4: the gate's reason is the REAL cause (error name).
      return preSendUnavailable('credentials', action, options, err.causeName, err.message);
    }
    throw err;
  }

  let playbook: Awaited<ReturnType<typeof getPlaybookById>> | null = null;
  if (action.playbook_id) {
    try {
      playbook = await getPlaybookById(action.playbook_id, action.tenant_id, action.organization_id);
    } catch {
      return { ok: false, status: 'failed', error: 'PLAYBOOK_NOT_FOUND' };
    }

    const historyMetrics = await loadHistoryMetrics(
      action.tenant_id,
      action.organization_id,
      action.playbook_id
    );
    const playbookValidation = validateActionAgainstPlaybook(
      {
        action_type: action.action_type,
        text: action.suggested_text,
        execution_mode: executionMode,
        // B-1: a mode the executor probed itself (no declared mode) is a
        // system fallback; a declared one was requested.
        execution_mode_origin: declaredMode === null ? 'system_fallback' : 'requested',
        risk_level: action.risk_level,
      },
      playbook,
      historyMetrics
    );
    if (!playbookValidation.allowed) {
      return {
        ok: false,
        status: 'failed',
        error: playbookValidation.reason || 'PLAYBOOK_VIOLATION',
      };
    }
  } else if (executionMode === 'rpa') {
    // Phase C: server-side browser automation needs a playbook that explicitly
    // permits rpa, whoever the caller is (the manual route included).
    return { ok: false, status: 'failed', error: 'PLAYBOOK_REQUIRED' };
  } else if (executionMode !== 'manual' && options?.source !== 'manual') {
    // api and browser from an automated source need a playbook (which, for
    // browser, must permit it: checked by the validator above).
    // DELIBERATE EXCEPTION (Phase C report): a human-initiated, playbook-less
    // browser dispatch (engagement reply/DM, bulk click: source 'manual',
    // playbook_id null) keeps working; the extension runs it in the user's
    // own browser. The community-ai execute route refuses a client-requested
    // rpa/browser mode without a permitting playbook before it gets here.
    return { ok: false, status: 'failed', error: 'PLAYBOOK_REQUIRED' };
  }

  // G pass (a) round 4 SAFETY (round 5 item 3 / round 6 NB-3: BEFORE the outreach safeguard, which RESERVES the send for the recipient, and before the entitlement reservation: a refusal here leaves no claim and no recipient block): an X direct message goes ONLY through the API connector, whose consent gate
  // (xDmSendGate: an existing conversation the other person started, dm.write on the token-owning account) is the only
  // place consent is checked. A browser / RPA / manual route would bypass it, so it is refused here, before the send
  // boundary (nothing dispatched).
  if (isXDirectMessage(action) && executionMode !== 'api') {
    return {
      ok: false,
      status: 'failed',
      error: 'X_DM_API_ONLY',
      response: { fallback_refused: 'X_DM_CONSENT_GATE', reason: 'X direct messages are sent only through the API consent gate' },
      execution_mode: executionMode,
    } as ExecutionResult;
  }

  // OUTREACH SAFEGUARD (Agent D, 2026-11-29): one per-recipient duplicate / frequency decision for an outgoing DM,
  // whatever created it (reply, bulk, auto, scheduler, execute route). Before entitlement and the send boundary; a
  // refusal is terminal ('skipped' + code), an unreadable store fails closed ('failed', nothing sent).
  const outreach = await checkOutreachSafeguard({
    action, source: initiator, executionMode,
    followUpApproved: (action.metadata as Record<string, unknown> | null | undefined)?.outreach_follow_up_approved === true,
  });
  if (outreach.allowed === false) return outreachRefusalExecutionResult(outreach) as ExecutionResult;

  // The API -> browser fallback is a SYSTEM-CHOSEN browser execution (B-1):
  // with a playbook it keeps the pre-Phase-C behaviour (allowed unless the
  // playbook explicitly sets browser_allowed === false, or manual_only);
  // without one, only the playbook-less human-initiated exception above.
  const browserFallbackAllowed = playbook
    ? playbookExecutionModeDecision((playbook as any)?.execution_modes, 'browser', 'system_fallback').allowed
    : options?.source === 'manual';

  // ENTITLEMENT (Agent C, 2026-11-29): one unit for this action's canonical key, reserved before the send boundary
  // (idempotent: a retry, the API->browser fallback, every chain step and the extension hand-out reuse it). FAIL-CLOSED:
  // an unreadable plan / meter / claim store blocks the send (it used to answer "allowed").
  const entitlementKey = communityActionRequestKey(action.id);
  const entitlement = entitlementKey
    ? await decideEntitlement({ organizationId: action.organization_id, resource: ENTITLEMENT_RESOURCE, requestKey: entitlementKey, units: 1 })
    : null;
  if (entitlement?.decision === 'quota_exceeded') {
    // A DECISION: terminal, exactly like every plan-limit refusal before it.
    return {
      ok: false,
      status: 'blocked',
      error: {
        code: 'PLAN_LIMIT_EXCEEDED',
        message: entitlement.message,
        resource_key: ENTITLEMENT_RESOURCE,
        limit: entitlement.limit,
        current_usage: entitlement.used,
        outstanding: entitlement.outstanding,
        allowed_until: entitlement.allowedUntil,
        resets_at: entitlement.periodEnd,
      },
    };
  }
  if (!entitlement || entitlement.decision !== 'allowed') {
    // NOT a decision: the allowance could not be confirmed. Nothing was sent (this is before the send boundary) and
    // nothing was claimed, so the work must stay re-executable in its current status - never a terminal skip.
    const reason = entitlement?.decision === 'unavailable' ? entitlement.reason : 'invalid_request';
    const message = entitlement?.decision === 'unavailable' ? entitlement.message : UNAVAILABLE_MESSAGE;
    // A caller with a pre-send path (send_boundary: manual execute route, scheduler) releases its claim on a throw;
    // any other caller gets a non-terminal result that executeAction records and does NOT persist as terminal.
    return preSendUnavailable('entitlement', action, options, reason, message);
  }

  // ── Send boundary: everything above is gates and reads; the switch below
  // is where a provider call / send / dispatch can happen.
  if (options?.send_boundary) options.send_boundary.reached = true;

  // ── Execute through the resolved mode, with a single API→Browser fallback.
  let result: ExecutionResult;
  const notify = options?.notify !== false;
  const webhook = options?.webhook !== false;

  switch (executionMode) {
    case 'manual':
      result = recordManualSimulation(action);
      break;
    case 'rpa':
      result = await runRpaExecution(action);
      break;
    case 'browser': {
      // DM orchestration: synthesize multi-step chain when target is a
      // thread url / id, or a user handle. Non-DM browser dispatches
      // stay as single-step.
      const chain = buildDmCommandChain(action) ?? undefined;
      result = prepareBrowserDispatch(chain);
      break;
    }
    case 'api':
    default:
      result = await runApiExecution(action);
      if (!result.ok && (result.response as { pre_send_unavailable?: unknown } | undefined)?.pre_send_unavailable === 'credentials') {
        // Round 3 B-2: the token could not be read; NOTHING was called (getToken precedes the connector). Not a send:
        // the boundary is lowered again, and this is the pre-send 'credentials' gate - never a browser fallback.
        if (options?.send_boundary) options.send_boundary.reached = false;
        const cause = (result.response as { pre_send_cause?: unknown } | undefined)?.pre_send_cause;
        return preSendUnavailable('credentials', action, options, typeof cause === 'string' ? cause : null, String((result.error as { message?: unknown })?.message ?? 'credentials unavailable'));
      }
      if (!result.ok && !mayAutoResend(classifyResultCertainty(result))) {
        // R1 (owner 11-28): the API attempt's outcome is unknown (timeout or
        // throw after the provider call started). A browser fallback would be a
        // second send of an operation that may already be live. No fallback.
        result = {
          ...result,
          response: { ...(result.response || {}), fallback_refused: 'API_OUTCOME_UNKNOWN' },
        };
      } else if (!result.ok && isXDirectMessage(action)) {
        // Round 4 SAFETY: a refused X DM (closed conversation, scope not granted, consent check unavailable, token
        // account not eligible) or any other failed X DM is NEVER retried through the browser: that would bypass
        // the consent gate.
        result = {
          ...result,
          response: { ...(result.response || {}), fallback_refused: 'X_DM_CONSENT_GATE' },
        };
      } else if (!result.ok && !browserFallbackAllowed) {
        result = {
          ...result,
          response: { ...(result.response || {}), fallback_refused: 'BROWSER_NOT_PERMITTED_BY_PLAYBOOK' },
        };
      } else if (!result.ok) {
        // Single fallback: API → Browser. No second retry, no infinite loop.
        await recordExecutionMetric({
          organization_id: action.organization_id,
          action_id: action.id,
          event_type: 'fallback_triggered',
          platform: action.platform,
          action_type: action.action_type,
          execution_mode: 'api',
          metadata: { api_error: result.error, fallback_to: 'browser' },
        });
        const chain = buildDmCommandChain(action) ?? undefined;
        const fallback = prepareBrowserDispatch(chain);
        fallback.response = {
          ...fallback.response,
          fallback_from: 'api',
          api_error: result.error,
        };
        result = fallback;
      }
      break;
  }

  // Notify + webhook only on terminal outcomes. 'dispatched' is in-flight;
  // /api/extension/action-result will emit the terminal events.
  if (result.status === 'executed' || result.status === 'sent_unverified') {
    if (notify) {
      try {
        await notifyCommunityAi({
          tenant_id: action.tenant_id,
          organization_id: action.organization_id,
          action_id: action.id,
          event_type: 'executed',
          message: `Action ${result.status} on ${action.platform}`,
        });
      } catch (error: any) {
        console.warn('COMMUNITY_AI_NOTIFY_FAILED', error?.message || error);
      }
    }
    await emitWebhook(action, result.status === 'executed' ? 'executed' : 'sent_unverified', webhook);
  } else if (result.status === 'failed') {
    if (notify) {
      try {
        await notifyCommunityAi({
          tenant_id: action.tenant_id,
          organization_id: action.organization_id,
          action_id: action.id,
          event_type: 'failed',
          message: `Action failed on ${action.platform}`,
        });
      } catch (error: any) {
        console.warn('COMMUNITY_AI_NOTIFY_FAILED', error?.message || error);
      }
    }
    await emitWebhook(action, 'failed', webhook);
  }
  await recordUsage(action, result);

  return result;
};

export type { CommunityAiAction, ExecutionResult, ExecutionMode, ResultStatus, MetricEventType };

