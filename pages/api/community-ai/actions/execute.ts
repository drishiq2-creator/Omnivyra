import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';
import type { NextApiRequest, NextApiResponse } from 'next';
import { randomUUID } from 'crypto';
import { supabase } from '../../../../backend/db/supabaseClient';
import { getCommunityAiActionById } from '../../../../backend/db/communityAiActionStore';
import { enforceActionRole, requireTenantScope } from '../utils';
import { COMMUNITY_AI_CAPABILITIES } from '../../../../backend/services/rbac/communityAiCapabilities';
import { executeAction } from '../../../../backend/services/communityAiActionExecutor';
import { logCommunityAiActionEvent } from '../../../../backend/services/communityAiActionLogService';
import { notifyCommunityAi } from '../../../../backend/services/communityAiNotificationService';
import { sendCommunityAiWebhooks } from '../../../../backend/services/communityAiWebhookService';
import { getPlaybookById } from '../../../../backend/services/playbooks/playbookService';
import {
  checkCommunityActionContactGovernance,
  contactGateAuditPayload,
} from '../../../../backend/services/communityAiContactGovernanceGate';
import {
  validateActionAgainstPlaybook,
} from '../../../../backend/services/playbooks/playbookValidator';

type ExecuteRequest = {
  tenant_id?: string;
  organization_id?: string;
  action_id?: string;
  approved?: boolean;
  execution_mode?: 'manual' | 'api' | 'rpa' | 'browser' | string;
  final_text?: string;
  idempotency_key?: string;
};

// Statuses from which an action may legally transition into execution.
const EXECUTABLE_FROM_STATUSES = new Set(['pending', 'approved', 'scheduled']);

/**
 * The manual claim is the dispatch LEASE, not a status. Production's
 * community_ai_actions_status_check admits only pending | approved | executed |
 * failed | skipped (supabase/_schema/baseline.sql:205): the former
 * `status: 'executing'` claim was refused (23514) on every call, so this route
 * answered 500 STATE_TRANSITION_FAILED and never executed anything.
 *
 * Claimable means `dispatch_lease_id IS NULL`: never leased, or released by
 * whoever held it (our own release, the extension's chain advance, a terminal
 * persist and the lease reaper all null the lease). A lease that is still set
 * is either live (someone else is running the row) or EXPIRED WITHOUT A
 * RELEASE: the holder (extension, scheduler or a manual run that died) may
 * already have sent, acknowledged or not. That row is never re-claimed here;
 * it is left for the lease reaper / outcome-unknown handling (L-1).
 * The lease outlives any request.
 */
const MANUAL_EXECUTE_CLAIM_LEASE_MS = 15 * 60 * 1000;
const MANUAL_EXECUTE_LEASE_HOLDER = 'community_ai_manual_execute';
/** Lost-response quarantine reason (communityAiPersistedStatus OUTCOME_UNKNOWN). */
const OUTCOME_UNKNOWN = 'OUTCOME_UNKNOWN';

/** 409 code for a row whose previous lease expired unreleased (a send may have happened). */
const DISPATCH_OUTCOME_UNKNOWN = 'DISPATCH_OUTCOME_UNKNOWN';

function readIdempotencyKey(req: NextApiRequest, body: ExecuteRequest): string | null {
  const headerVal = req.headers['idempotency-key'];
  const fromHeader = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  const candidate = (fromHeader || body.idempotency_key || '').toString().trim();
  return candidate.length > 0 ? candidate : null;
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const scope = await requireTenantScope(req, res);
  if (!scope) return;

  const roleGate = await enforceActionRole({
    req,
    res,
    companyId: scope.organizationId,
    allowedRoles: [...COMMUNITY_AI_CAPABILITIES.EXECUTE_ACTIONS],
  });
  if (!roleGate) return;

  const body = (req.body || {}) as ExecuteRequest;
  const actionId = body.action_id;
  if (!actionId) {
    return res.status(400).json({ error: 'action_id is required' });
  }
  if (body.approved !== true) {
    return res.status(403).json({ error: 'APPROVAL_REQUIRED' });
  }

  const idempotencyKey = readIdempotencyKey(req, body);

  // Idempotent replay: a prior call with the same key returns its terminal
  // result rather than re-executing. Scoped to (organization_id, key) by the
  // unique index in 20260522_community_ai_execution_integrity.sql.
  if (idempotencyKey) {
    const { data: prior } = await supabase
      .from('community_ai_actions')
      .select('id, status, execution_result, execution_mode')
      .eq('organization_id', scope.organizationId)
      .eq('idempotency_key', idempotencyKey)
      .maybeSingle();
    if (prior && prior.id) {
      return res.status(200).json({
        tenant_id: scope.tenantId,
        organization_id: scope.organizationId,
        action_id: prior.id,
        status: prior.status,
        execution: prior.execution_result,
        idempotent: true,
      });
    }
  }

  const { data: action, error } = await getCommunityAiActionById(actionId);

  if (error || !action) {
    return res.status(404).json({ error: 'ACTION_NOT_FOUND' });
  }

  if (action.tenant_id !== scope.tenantId || action.organization_id !== scope.organizationId) {
    return res.status(403).json({ error: 'TENANT_SCOPE_VIOLATION' });
  }

  if (!action.status || !EXECUTABLE_FROM_STATUSES.has(action.status)) {
    return res.status(409).json({ error: 'ACTION_NOT_PENDING', current_status: action.status });
  }

  // Approval-integrity gate: any human-approval-required action MUST carry an
  // approved_at before it may execute. Mirrors the DB CHECK constraint so the
  // API can return a precise error rather than a generic CHECK violation.
  if (action.requires_human_approval === true && !action.approved_at) {
    return res.status(403).json({ error: 'APPROVAL_REQUIRED', reason: 'NOT_APPROVED' });
  }

  // Round 24D / G-7 — contact governance on the row of record, BEFORE the
  // state transition. The executor checks again (defense in depth), but it is
  // handed the row without its metadata, so the DM thread identifiers are
  // checked here. Refusal leaves the row in its current state: no transition,
  // no execution, no suppression lifted or recorded.
  const contactGate = await checkCommunityActionContactGovernance({
    id: actionId,
    organization_id: action.organization_id,
    platform: action.platform,
    action_type: action.action_type,
    target_id: action.target_id,
    metadata: (action as any).metadata ?? null,
  });
  if (contactGate.allowed === false) {
    await logCommunityAiActionEvent({
      action_id: actionId,
      tenant_id: scope.tenantId,
      organization_id: scope.organizationId,
      event_type: 'skipped',
      event_payload: contactGateAuditPayload(contactGate, { boundary: 'execute', user_id: roleGate.userId }),
    });
    // Round 26: an unidentifiable recipient/author is refused like a suppressed one (403, not retryable).
    if (contactGate.code === 'CONTACT_IDENTITY_UNRESOLVED') {
      return res.status(403).json({ error: 'CONTACT_IDENTITY_UNRESOLVED', reason: contactGate.reason });
    }
    return contactGate.code === 'CONTACT_SUPPRESSED'
      ? res.status(403).json({ error: 'CONTACT_SUPPRESSED', reason: contactGate.reason })
      : res.status(503).json({ error: 'CONTACT_GOVERNANCE_UNAVAILABLE', reason: contactGate.reason });
  }

  const requestedMode = (body.execution_mode || action.execution_mode || '').toString();
  // Manual is the human-driven simulation path; everything else is delegated
  // to the central router inside the executor (which itself handles fallback).
  const executionMode = requestedMode || 'manual';

  const finalText = (body.final_text ?? action.suggested_text ?? '').toString();
  if (action.action_type === 'reply' && finalText.trim().length === 0) {
    return res.status(400).json({ error: 'FINAL_TEXT_REQUIRED' });
  }

  let playbook: any = null;
  if (action.playbook_id) {
    try {
      playbook = await getPlaybookById(
        action.playbook_id,
        scope.tenantId,
        scope.organizationId
      );
    } catch {
      return res.status(404).json({ error: 'PLAYBOOK_NOT_FOUND' });
    }
  }
  const validation = validateActionAgainstPlaybook(
    {
      action_type: action.action_type as 'like' | 'reply' | 'schedule' | 'follow' | 'share',
      text: finalText,
      execution_mode: executionMode,
      risk_level: action.risk_level as 'high' | 'medium' | 'low',
    },
    playbook,
    null
  );
  if (!validation.allowed) {
    return res.status(400).json({
      error: 'PLAYBOOK_VIOLATION',
      reason: validation.reason || 'Playbook validation failed.',
    });
  }

  // L-1: a lease that is still set is never taken over (see the header).
  // The CAS below enforces this atomically; this read only picks the code.
  if ((action as any).dispatch_lease_id != null) {
    const expiresAt = Date.parse(String((action as any).dispatch_lease_expires_at ?? ''));
    const live = Number.isFinite(expiresAt) && expiresAt > Date.now();
    return live
      ? res.status(409).json({ error: 'ACTION_LEASED', action_id: actionId })
      : res.status(409).json({
          error: DISPATCH_OUTCOME_UNKNOWN,
          action_id: actionId,
          acknowledged: (action as any).dispatch_acknowledged_at != null,
          retryable: false,
        });
  }

  // ── Atomic claim: an executable row with no lease takes OUR lease.
  // The status is NOT changed (see MANUAL_EXECUTE_CLAIM_LEASE_MS). Persists the
  // executor's `execution_mode` choice up front and stamps `idempotency_key`
  // (race-safe via the unique index — a concurrent caller with the same key
  // fails the update and we surface the prior row).
  const transitionAt = new Date().toISOString();
  const claimLeaseId = randomUUID();
  const transitionPayload: Record<string, any> = {
    dispatch_lease_id: claimLeaseId,
    dispatch_lease_holder_id: MANUAL_EXECUTE_LEASE_HOLDER,
    dispatch_lease_expires_at: new Date(Date.parse(transitionAt) + MANUAL_EXECUTE_CLAIM_LEASE_MS).toISOString(),
    execution_mode: executionMode,
    final_text: finalText,
    updated_at: transitionAt,
  };
  if (idempotencyKey) transitionPayload.idempotency_key = idempotencyKey;

  const { data: claimed, error: claimError } = await supabase
    .from('community_ai_actions')
    .update(transitionPayload)
    .eq('id', actionId)
    .in('status', Array.from(EXECUTABLE_FROM_STATUSES))
    .is('dispatch_lease_id', null)
    .select('id, status')
    .maybeSingle();

  if (claimError) {
    // Most likely an idempotency-key uniqueness collision. Resolve by
    // returning the prior row's terminal state.
    if (idempotencyKey) {
      const { data: prior } = await supabase
        .from('community_ai_actions')
        .select('id, status, execution_result')
        .eq('organization_id', scope.organizationId)
        .eq('idempotency_key', idempotencyKey)
        .maybeSingle();
      if (prior?.id) {
        return res.status(200).json({
          action_id: prior.id,
          status: prior.status,
          execution: prior.execution_result,
          idempotent: true,
        });
      }
    }
    console.error('[community-ai/execute] state transition failed:', claimError.message);
    return res.status(500).json({ error: 'STATE_TRANSITION_FAILED' });
  }
  if (!claimed) {
    return res.status(409).json({ error: 'ACTION_NOT_PENDING' });
  }

  const approvedAtIso = (action.approved_at as string | null | undefined) ?? null;
  await logCommunityAiActionEvent({
    action_id: actionId,
    tenant_id: scope.tenantId,
    organization_id: scope.organizationId,
    event_type: 'approved',
    event_payload: {
      approved: true,
      execution_mode: executionMode,
      user_id: roleGate.userId,
      timestamp: transitionAt,
    },
  });

  try {
    await notifyCommunityAi({
      tenant_id: scope.tenantId,
      organization_id: scope.organizationId,
      action_id: actionId,
      event_type: 'approved',
      message: `Action approved for ${action.platform}`,
    });
  } catch (notifyErr: any) {
    console.warn('[community-ai/execute] notify failed:', notifyErr?.message || notifyErr);
  }

  // Lost response: the provider call may have happened but its outcome was not
  // recorded. Never 'failed' (retryable) and never released: the row is
  // quarantined as skipped/OUTCOME_UNKNOWN while it still carries OUR lease
  // (a terminal write by anyone else cleared it). If even that write fails the
  // lease is kept, so nothing re-executes the row before it expires.
  const quarantineOutcomeUnknown = async (evidence: Record<string, unknown>) => {
    try {
      const { error: qErr } = await supabase
        .from('community_ai_actions')
        .update({
          status: 'skipped',
          skip_reason: OUTCOME_UNKNOWN,
          execution_result: { ok: false, status: 'skipped', reason: OUTCOME_UNKNOWN, source: 'manual_execute', ...evidence },
          dispatch_lease_id: null,
          dispatch_lease_holder_id: null,
          dispatch_lease_expires_at: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', actionId)
        .eq('dispatch_lease_id', claimLeaseId)
        .select('id')
        .maybeSingle();
      if (qErr) console.error('[community-ai/execute] outcome-unknown quarantine failed:', qErr.message);
    } catch (qErr: any) {
      console.error('[community-ai/execute] outcome-unknown quarantine failed:', qErr?.message || qErr);
    }
  };

  // The executor now owns the terminal row write (persist:true). It stamps
  // status, execution_mode, execution_result, idempotency_key, the
  // correlation id, and clears lease fields on terminal transitions.
  let result: Awaited<ReturnType<typeof executeAction>>;
  try {
    result = await executeAction(
      {
        id: action.id,
        tenant_id: action.tenant_id,
        organization_id: action.organization_id,
        platform: action.platform,
        action_type: action.action_type as 'like' | 'reply' | 'schedule' | 'follow' | 'share',
        target_id: action.target_id,
        suggested_text: finalText,
        playbook_id: action.playbook_id,
        requires_approval: action.requires_approval,
        requires_human_approval: action.requires_human_approval,
        risk_level: action.risk_level as 'high' | 'medium' | 'low',
        execution_mode: executionMode as any,
        tone_used: action.tone_used,
        approved_at: approvedAtIso,
      },
      body.approved === true,
      {
        source: 'manual',
        persist: true,
        idempotency_key: idempotencyKey ?? undefined,
        final_text: finalText,
      }
    );
  } catch (execErr: any) {
    console.error('[community-ai/execute] executor threw after claim:', execErr?.message || execErr);
    await quarantineOutcomeUnknown({ error: 'EXECUTOR_THREW', message: String(execErr?.message || execErr).slice(0, 500) });
    return res.status(500).json({ error: 'EXECUTION_OUTCOME_UNKNOWN', action_id: actionId, retryable: false });
  }

  const nextStatus = result.status === 'dispatched' ? 'pending' : result.status;

  if (result.response?.persist_error) {
    await quarantineOutcomeUnknown({ error: 'TERMINAL_WRITE_FAILED', execution: result });
    return res.status(500).json({ error: 'TERMINAL_WRITE_FAILED', execution: result, retryable: false });
  }

  // L-2: a deduplicated persist did NOT write this row: another row already
  // holds the action's idempotency key (the platform accepted it earlier), and
  // this run's own provider call happened too. The row must never run again:
  // quarantined skipped/OUTCOME_UNKNOWN with the prior row as evidence, under
  // our lease (if that write fails, the unreleased lease still refuses re-runs).
  if (result.deduplicated) {
    await quarantineOutcomeUnknown({
      deduplicated: true,
      prior_action_id: result.prior_action_id ?? null,
      prior_status: result.status ?? null,
    });
  } else {
    // A terminal persist cleared the lease. A non-terminal one ('dispatched'
    // is stored as 'pending' for the extension) must not keep OUR lease, or
    // the extension never hands the row out. Only our lease.
    try {
      const { error: releaseError } = await supabase
        .from('community_ai_actions')
        .update({ dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null })
        .eq('id', actionId)
        .eq('dispatch_lease_id', claimLeaseId)
        .select('id')
        .maybeSingle();
      if (releaseError) console.warn('[community-ai/execute] lease release failed:', releaseError.message);
    } catch (releaseErr: any) {
      console.warn('[community-ai/execute] lease release failed:', releaseErr?.message || releaseErr);
    }
  }

  // Skip the outcome event for in-flight browser dispatches — the extension's
  // /action-result writes the real terminal event once the command lands.
  if (result.status !== 'dispatched') {
    await logCommunityAiActionEvent({
      action_id: actionId,
      tenant_id: scope.tenantId,
      organization_id: scope.organizationId,
      event_type:
        result.status === 'executed' || result.status === 'sent_unverified'
          ? 'executed'
          : 'failed',
      event_payload: {
        ...result,
        execution_mode: result.execution_mode || executionMode,
        final_text: finalText,
        playbook_id: action.playbook_id ?? null,
        intent: action.intent_classification ?? null,
        user_id: roleGate.userId,
        timestamp: new Date().toISOString(),
      },
    });
  }

  if (!result.ok) {
    const { data: failureLogs } = await supabase
      .from('community_ai_action_logs')
      .select('id')
      .eq('action_id', actionId)
      .eq('event_type', 'failed')
      .gte('created_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
    if (failureLogs && failureLogs.length >= 3) {
      try {
        await sendCommunityAiWebhooks({
          tenant_id: scope.tenantId,
          organization_id: scope.organizationId,
          event_type: 'failed',
          action_id: actionId,
          message: 'Repeated action failures detected',
          metadata: { failure_count: failureLogs.length },
        });
      } catch (webhookErr: any) {
        console.warn('[community-ai/execute] failure webhook failed:', webhookErr?.message || webhookErr);
      }
    }
  }

  const httpStatus = result.ok ? 200 : 400;
  return res.status(httpStatus).json({
    tenant_id: scope.tenantId,
    organization_id: scope.organizationId,
    action_id: actionId,
    status: nextStatus,
    execution: result,
  });
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/community-ai/actions/execute' });
