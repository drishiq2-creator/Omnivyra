import { supabase } from '../db/supabaseClient';
import { executeAction } from './communityAiActionExecutor';
import { logCommunityAiActionEvent } from './communityAiActionLogService';
import { randomUUID } from 'crypto';
import { notifyCommunityAi } from './communityAiNotificationService';
import { sendCommunityAiWebhooks } from './communityAiWebhookService';
import { persistExecutionResult } from './communityAiActionExecutor';
import { getPlaybookById } from './playbooks/playbookService';
import { validateActionAgainstPlaybook } from './playbooks/playbookValidator';
import { getToken } from './platformTokenService';
import { isTransientTokenPathError } from './tokenPathErrors';
import { resolveCommunityAiPlatformPolicy, decideCommunityAiAutomatedTick } from './communityAiPlatformPolicyService';
import { canExecuteAction } from './executionGuardrailService';
import { ownedDbTable } from '../db/writeOwner';
import { classifyResultCertainty } from './communityAiPersistedStatus';
import {
  postExecuteDisposition,
  quarantineOutcomeUnknownUnderLease,
  releaseLeaseIfOurs,
  SCHEDULER_LEASE_HOLDER,
  SERVER_CLAIM_LEASE_MS,
} from './communityAiActionLease';

type SchedulerResult = {
  processed: number;
  executed: number;
  failed: number;
  /** Review F-7(e): quarantined outcome-unknown runs (a send may have happened): never counted as failed.
   *  Review2 S1-7: also every run whose result the EXECUTOR itself persisted as outcome-unknown
   *  (skipped / OUTCOME_UNKNOWN: an API timeout / 5xx after the request, an RPA crash after the click). */
  unknown: number;
  /** Review F-7(d): runs that threw before the send boundary this tick (released, or exhausted -> failed). */
  not_started: number;
};

const loadHistoryMetrics = async (
  tenantId: string,
  organizationId: string,
  playbookId: string
) => {
  try {
    const now = new Date();
    const hourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);
    const dayStartIso = dayStart.toISOString();

    const { data: replyRows } = await ownedDbTable('community_ai_actions')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('organization_id', organizationId)
      .eq('playbook_id', playbookId)
      .eq('status', 'executed')
      .eq('action_type', 'reply')
      .gte('updated_at', hourAgo);

    const { data: followRows } = await ownedDbTable('community_ai_actions')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('organization_id', organizationId)
      .eq('playbook_id', playbookId)
      .eq('status', 'executed')
      .eq('action_type', 'follow')
      .gte('updated_at', dayStartIso);

    const { data: actionRows } = await ownedDbTable('community_ai_actions')
      .select('id, intent_classification')
      .eq('tenant_id', tenantId)
      .eq('organization_id', organizationId)
      .eq('playbook_id', playbookId)
      .eq('status', 'executed')
      .gte('updated_at', dayStartIso);

    const networkActionsToday =
      (actionRows || []).filter(
        (row: any) => row?.intent_classification?.primary_intent === 'network_expansion'
      ).length ?? 0;

    return {
      replies_last_hour: replyRows?.length ?? 0,
      follows_today: followRows?.length ?? 0,
      actions_today: actionRows?.length ?? 0,
      networkActionsToday,
    };
  } catch (error: any) {
    console.warn('PLAYBOOK_HISTORY_METRICS_FAILED', error?.message || error);
    return {
      replies_last_hour: 0,
      follows_today: 0,
      actions_today: 0,
    };
  }
};

export { SCHEDULER_LEASE_HOLDER };
/**
 * Review F-7(d) (round 6 NB-7: CUMULATIVE since the row's last terminal outcome, as logged): pre-send executor throws on one row before the
 * scheduler stops retrying it (terminal 'failed': provably nothing was sent).
 * The count lives in the row's execution_result (no new column/table); any
 * terminal write resets it.
 */
export const SCHEDULER_MAX_PRE_SEND_FAILURES = 5;
/**
 * G pass (a) round 4 NB-c (round 5 item 5: CUMULATIVE, since the row's last terminal outcome - a successful read in
 * between does not reset it; the terminal write replaces execution_result): ticks a row may be DEFERRED because its
 * platform token could not be read (a
 * known transient error). Past this the row is surfaced (terminal, user-retryable CREDENTIALS_UNAVAILABLE_EXHAUSTED,
 * notified; nothing was ever sent) instead of deferring forever unseen.
 */
export const SCHEDULER_MAX_CREDENTIALS_DEFERRALS = 36;

type ExecutorResult = Awaited<ReturnType<typeof executeAction>>;

export const runCommunityAiScheduler = async (now = new Date()): Promise<SchedulerResult> => {
  // Round 28 (review P-1): fail-closed tick gate. A missing policy row, an
  // unreadable policy or execution_enabled=false stops the scheduler before
  // any row is read. Per-row approval of record is enforced by the executor.
  const tick = decideCommunityAiAutomatedTick(await resolveCommunityAiPlatformPolicy(), 'scheduler');
  if (tick.allowed === false) {
    console.debug('COMMUNITY_AI_PLATFORM_POLICY_BLOCK', {
      reason: tick.reason_code,
      source: 'scheduler',
    });
    await ownedDbTable('audit_logs').insert({
      actor_user_id: null,
      action: 'COMMUNITY_AI_PLATFORM_POLICY_BLOCK',
      metadata: {
        policy_flag: tick.policy_flag === 'policy_unreadable' ? 'execution_enabled' : tick.policy_flag,
        reason_code: tick.reason_code,
        policy_state: tick.policy_state,
        source: 'scheduler',
      },
      created_at: new Date().toISOString(),
    });
    return { processed: 0, executed: 0, failed: 0, unknown: 0, not_started: 0 };
  }

  const cutoff = now.toISOString();
  const { data: actions, error } = await ownedDbTable('community_ai_actions')
    .select('*')
    .eq('status', 'approved')
    .gte('scheduled_at', '1970-01-01T00:00:00.000Z')
    .lte('scheduled_at', cutoff);

  if (error || !actions) {
    console.warn('COMMUNITY_AI_SCHEDULER_LOAD_FAILED', error?.message);
    return { processed: 0, executed: 0, failed: 0, unknown: 0, not_started: 0 };
  }

  let executed = 0;
  let failed = 0;
  let unknown = 0;
  let notStarted = 0;

  for (const action of actions) {
    const scoped = Boolean(action.tenant_id && action.organization_id);
    // A pure read decision, no row write: the row is left exactly as loaded.
    if (scoped && action.intent_classification?.primary_intent === 'network_expansion') {
      await logCommunityAiActionEvent({
        action_id: action.id,
        tenant_id: action.tenant_id,
        organization_id: action.organization_id,
        event_type: 'skipped',
        event_payload: { reason: 'PHASE_5B_OBSERVATION_LOCK' },
      });
      continue;
    }

    // Review SF-1 + F-2: claim the row FIRST, before any gate that writes a
    // terminal status, so a row someone else holds (the manual execute route
    // mid-run, an extension dispatch) is never written by the scheduler.
    // The claim is the dispatch LEASE, not a status change: the real
    // community_ai_actions_status_check (supabase/_schema/baseline.sql) admits
    // only pending/approved/executed/failed/skipped, so 'executing' would be
    // refused (backend/tests/realschema/r3comm_* proves it). Tenant/org scoped,
    // only from 'approved', only when the row carries NO lease (an expired lease
    // that was never released may already have sent: it is not free; every
    // proper release nulls dispatch_lease_id). The manual route's CAS requires
    // the same condition, so exactly one side gets the row. 0 rows or an error
    // = skip, nothing written, nothing executed.
    const leaseId = randomUUID();
    const claimAtMs = Date.now();
    let claim = ownedDbTable('community_ai_actions')
      .update({
        dispatch_lease_id: leaseId,
        dispatch_lease_holder_id: SCHEDULER_LEASE_HOLDER,
        dispatch_lease_expires_at: new Date(claimAtMs + SERVER_CLAIM_LEASE_MS).toISOString(),
        updated_at: new Date(claimAtMs).toISOString(),
      })
      .eq('id', action.id);
    // A row with no tenant/org scope is still claimed by its exact (missing) scope, so its refusal is fenced too.
    claim = action.tenant_id ? claim.eq('tenant_id', action.tenant_id) : claim.is('tenant_id', null);
    claim = action.organization_id ? claim.eq('organization_id', action.organization_id) : claim.is('organization_id', null);
    const { data: claimedRow, error: claimError } = await claim
      .eq('status', 'approved')
      .is('dispatch_lease_id', null)
      .select('id, status')
      .maybeSingle();
    if (claimError || !claimedRow) {
      if (claimError) console.warn('COMMUNITY_AI_SCHEDULER_CLAIM_FAILED', action.id, claimError.message);
      continue;
    }

    // Owner 11-28 (D3 blocker): the scheduler holds the SAME exclusive-ownership
    // safeguards as the manual execute route (communityAiActionLease). Every
    // terminal write below lands only while OUR lease is still on the row and
    // the row is still 'approved' (a writer that lost ownership changes nothing).
    const leaseRef = { actionId: action.id, organizationId: action.organization_id, leaseId, source: SCHEDULER_LEASE_HOLDER };
    const leaseGuard = { expectedLeaseId: leaseId, expectedHolderId: SCHEDULER_LEASE_HOLDER };
    const tenantId = action.tenant_id || 'unknown';
    const organizationId = action.organization_id || 'unknown';

    /** A gate refused the row before any send: terminal write under our lease, then event/notify. */
    const refuse = async (
      result: { ok: false; status: 'failed' | 'skipped'; error?: string; reason?: string; response: Record<string, unknown> },
      opts: { event: boolean; notify: boolean },
    ) => {
      const written = await persistExecutionResult({
        actionId: action.id,
        organizationId,
        correlationId: randomUUID(),
        result,
        leaseGuard,
        expectedFromStatuses: ['approved'],
        rowHint: { platform: action.platform, action_type: action.action_type, target_id: action.target_id },
      });
      if (!written?.ok) {
        // Nothing was sent: hand the row back (only if it is still ours) and record nothing terminal.
        await releaseLeaseIfOurs(ownedDbTable, leaseRef);
        console.warn('COMMUNITY_AI_SCHEDULER_REFUSAL_NOT_WRITTEN', action.id, written?.error ?? null);
        return;
      }
      if (result.status === 'failed') failed += 1;
      if (opts.event) {
        await logCommunityAiActionEvent({
          action_id: action.id,
          tenant_id: tenantId,
          organization_id: organizationId,
          event_type: result.status,
          event_payload: result.status === 'skipped' ? { reason: result.reason } : result,
        });
      }
      if (!opts.notify) return;
      await notifyCommunityAi({
        tenant_id: action.tenant_id,
        organization_id: action.organization_id,
        action_id: action.id,
        event_type: 'failed',
        message: `Scheduled action failed on ${action.platform}`,
      });
      void sendCommunityAiWebhooks({
        tenant_id: action.tenant_id,
        organization_id: action.organization_id,
        event_type: 'failed',
        action_id: action.id,
        message: `Scheduled action failed on ${action.platform}`,
        metadata: { platform: action.platform, action_type: action.action_type },
      });
    };
    const failure = (code: string) => ({ ok: false as const, status: 'failed' as const, error: code, response: { source: 'scheduler' } });

    if (!scoped) {
      await refuse(failure('TENANT_SCOPE_MISSING'), { event: true, notify: false });
      continue;
    }
    if (!action.playbook_id) {
      await refuse(failure('PLAYBOOK_REQUIRED'), { event: true, notify: true });
      continue;
    }

    let playbook = null;
    try {
      playbook = await getPlaybookById(action.playbook_id, action.tenant_id, action.organization_id);
    } catch {
      await refuse(failure('PLAYBOOK_NOT_FOUND'), { event: true, notify: true });
      continue;
    }

    const historyMetrics = await loadHistoryMetrics(action.tenant_id, action.organization_id, action.playbook_id);
    const playbookValidation = validateActionAgainstPlaybook(
      {
        action_type: action.action_type,
        text: action.suggested_text,
        execution_mode: action.execution_mode || 'manual',
        risk_level: action.risk_level,
        intent_classification: action.intent_classification || null,
      },
      playbook,
      historyMetrics
    );
    if (!playbookValidation.allowed) {
      const reason = playbookValidation.reason || 'PLAYBOOK_VIOLATION';
      const skipReasons = new Set([
        'NETWORK_DAILY_LIMIT_EXCEEDED',
        'OUTSIDE_ALLOWED_HOURS',
        'AUTOMATION_LEVEL_OBSERVE',
        'AUTOMATION_LEVEL_ASSIST_LIMIT',
        'AUTOMATION_LEVEL_AUTOMATE_LIMIT',
      ]);
      if (skipReasons.has(reason)) {
        await refuse({ ok: false, status: 'skipped', reason, response: { source: 'scheduler' } }, { event: true, notify: false });
      } else {
        await refuse(failure(reason), { event: true, notify: true });
      }
      continue;
    }

    /**
     * Round 4 NB-c: a token-path failure. A known transient error is DEFERRED (lease released, count recorded on the row)
     * and, after SCHEDULER_MAX_CREDENTIALS_DEFERRALS cumulative deferrals, surfaced (terminal user-retryable failure,
     * notified). An unknown error (a bug) takes the existing bounded pre-send failure path.
     */
    const deferOnTokenPath = async (err: unknown, where: 'precheck' | 'executor') => {
      notStarted += 1;
      const prior = action.execution_result && typeof action.execution_result === 'object' ? action.execution_result : {};
      const name = err instanceof Error ? err.name : 'unknown';
      if (isTransientTokenPathError(err)) {
        const count = (Number(prior.scheduler_credentials_deferrals) || 0) + 1;
        console.warn('COMMUNITY_AI_SCHEDULER_CREDENTIALS_DEFERRED', action.id, { where, cause: name, cumulative: count });
        if (count >= SCHEDULER_MAX_CREDENTIALS_DEFERRALS) {
          await refuse(
            { ...failure('CREDENTIALS_UNAVAILABLE_EXHAUSTED'), response: { source: 'scheduler', scheduler_credentials_deferrals: count, last_cause: name, sent: false } },
            { event: true, notify: true },
          );
          return;
        }
        await releaseLeaseIfOurs(ownedDbTable, { ...leaseRef, extra: { execution_result: { ...prior, scheduler_credentials_deferrals: count, last_credentials_cause: name, source: 'scheduler' } } });
        return;
      }
      const count = (Number(prior.scheduler_pre_send_failures) || 0) + 1;
      console.warn('COMMUNITY_AI_SCHEDULER_EXECUTE_NOT_STARTED', action.id, { cumulative: count, message: `token path: ${name}` });
      if (count >= SCHEDULER_MAX_PRE_SEND_FAILURES) {
        await refuse(
          { ...failure('SCHEDULER_PRE_SEND_FAILURES_EXHAUSTED'), response: { source: 'scheduler', scheduler_pre_send_failures: count, last_error: `token path: ${name}` } },
          { event: true, notify: true },
        );
        return;
      }
      await releaseLeaseIfOurs(ownedDbTable, { ...leaseRef, extra: { execution_result: { ...prior, scheduler_pre_send_failures: count, last_pre_send_error: `token path: ${name}`, source: 'scheduler' } } });
    };

    const executionMode = (action.execution_mode || 'manual').toString().trim().toLowerCase();
    if (executionMode === 'api') {
      let tokenRow: { access_token?: string | null } | null = null;
      try {
        tokenRow = await getToken(action.tenant_id, action.organization_id, (action.platform || '').toString().trim().toLowerCase());
      } catch (tokenErr) {
        // G pass (a) round 3 B-2 / round 4 NB-c: the token could not be READ. Not "Platform not connected": nothing
        // was sent. A KNOWN transient error defers (bounded, then surfaced); anything else is a bug and takes the
        // bounded pre-send failure path below.
        await deferOnTokenPath(tokenErr, 'precheck');
        continue;
      }
      if (!tokenRow?.access_token) {
        await refuse(failure('Platform not connected'), { event: true, notify: true });
        continue;
      }
    }

    const guardrail = await canExecuteAction(
      {
        id: action.id,
        company_id: action.organization_id,
        tenant_id: action.tenant_id,
        organization_id: action.organization_id,
        platform: action.platform,
        action_type: action.action_type,
        target_id: action.target_id,
      },
      { source: 'scheduler' }
    );
    if (!guardrail.allowed) {
      // Route through persistExecutionResult so the central pipeline owns every
      // row write (stored as skipped + skip_reason, the CHECK-faithful mapping).
      await refuse(
        {
          ok: false,
          status: 'skipped',
          reason: guardrail.reason ?? 'GUARDRAIL',
          response: { source: 'scheduler', guardrail_reason: guardrail.reason ?? null },
        },
        { event: false, notify: false },
      );
      continue;
    }

    //   - a throw AFTER the send boundary, a deduplicated persist, or a failed
    //     terminal write quarantines the row as skipped/OUTCOME_UNKNOWN under our
    //     lease; it is never released back to 'approved' (that re-sends next tick);
    //   - otherwise only OUR lease is released (a no-op after a terminal persist;
    //     a 'pending' browser dispatch must not keep it, or no extension gets it).
    const sendBoundary = { reached: false };
    const quarantineAsUnknown = async (evidence: Record<string, unknown>) => {
      const quarantined = await quarantineOutcomeUnknownUnderLease(ownedDbTable, { ...leaseRef, evidence });
      console.error('COMMUNITY_AI_SCHEDULER_OUTCOME_UNKNOWN', action.id, { quarantined });
      await logCommunityAiActionEvent({ action_id: action.id, tenant_id: action.tenant_id, organization_id: action.organization_id,
        event_type: 'skipped', event_payload: { reason: 'OUTCOME_UNKNOWN', source: 'scheduler', quarantined, ...evidence } });
      unknown += 1;
    };
    let result: ExecutorResult;
    try {
      result = await executeAction(action, true, {
        notify: true,
        webhook: true,
        source: 'scheduler',
        persist: true,
        lease_guard: leaseGuard,
        send_boundary: sendBoundary,
      });
    } catch (execErr: unknown) {
      const disposition = postExecuteDisposition({ threw: true, error: execErr, sendBoundaryReached: sendBoundary.reached });
      if (disposition.kind === 'quarantine') {
        await quarantineAsUnknown(disposition.evidence);
        continue;
      }
      // Round 3 B-2: the 'credentials' pre-send gate (token could not be read) is a DEFERRAL, never counted toward the
      // exhaustion below (a config outage must not turn scheduled work into failures): release and retry next tick.
      if ((execErr as { name?: unknown; code?: unknown } | null)?.name === 'PreSendUnavailableError'
          && (execErr as { code?: unknown }).code === 'CREDENTIALS_UNAVAILABLE') {
        // Round 5 item 4: classify by the REAL cause the gate carries (its reason = the error name), never a synthetic
        // transient one: a bug (TypeError, ...) takes the bounded pre-send failure path, not 36 deferrals.
        const cause = (execErr as { reason?: unknown }).reason;
        await deferOnTokenPath(Object.assign(new Error('credentials'), { name: typeof cause === 'string' && cause ? cause : 'unknown' }), 'executor');
        continue;
      }
      // Provably pre-send. Review F-7(d): recorded on the row and bounded, so a
      // row whose gate keeps throwing is not retried silently every tick.
      notStarted += 1;
      const message = (execErr instanceof Error ? execErr.message : String(execErr)).split(/\r?\n/)[0].slice(0, 300);
      const prior = action.execution_result && typeof action.execution_result === 'object' ? action.execution_result : {};
      const count = (Number(prior.scheduler_pre_send_failures) || 0) + 1;
      console.warn('COMMUNITY_AI_SCHEDULER_EXECUTE_NOT_STARTED', action.id, { cumulative: count, message });
      if (count >= SCHEDULER_MAX_PRE_SEND_FAILURES) {
        await refuse(
          { ...failure('SCHEDULER_PRE_SEND_FAILURES_EXHAUSTED'), response: { source: 'scheduler', scheduler_pre_send_failures: count, last_error: message } },
          { event: true, notify: true },
        );
      } else {
        await releaseLeaseIfOurs(ownedDbTable, {
          ...leaseRef,
          extra: { execution_result: { ...prior, scheduler_pre_send_failures: count, last_pre_send_error: message, source: 'scheduler' } },
        });
      }
      continue;
    }
    const disposition = postExecuteDisposition({ threw: false, result, sendBoundaryReached: sendBoundary.reached });
    if (disposition.kind === 'quarantine') {
      await quarantineAsUnknown(disposition.evidence);
      continue;
    }
    await releaseLeaseIfOurs(ownedDbTable, leaseRef);

    if (result.status === 'skipped' && result.reason === 'HUMAN_APPROVAL_REQUIRED') {
      continue;
    }

    const nextStatus =
      result.status === 'skipped' ? 'skipped' : result.ok ? 'executed' : 'failed';
    // Review2 S1-7: an outcome-unknown result the executor persisted itself is 'unknown', not a plain skip.
    if (classifyResultCertainty(result) === 'outcome_unknown') unknown += 1;
    else if (result.ok) executed += 1;
    else if (result.status !== 'skipped') failed += 1;

    await logCommunityAiActionEvent({
      action_id: action.id,
      tenant_id: action.tenant_id,
      organization_id: action.organization_id,
      event_type: nextStatus === 'executed' ? 'executed' : nextStatus === 'skipped' ? 'skipped' : 'failed',
      event_payload: result,
    });
  }

  return { processed: actions.length, executed, failed, unknown, not_started: notStarted };
};
