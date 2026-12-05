/**
 * Bulk engagement - the two "has this target already been sent to?" guards that
 * run before a bulk dispatch (moved out of bulkEngagementService in review2 so
 * that file stays <= 500 lines; behaviour as documented inline):
 *   1. P1.1 in-flight browser dispatch (pending + browser row for the target);
 *   2. review F-6 / review2 S1-4 prior send with an unknown / unconfirmed /
 *      in-flight outcome (shared classifier), any mode.
 * Both FAIL CLOSED: a read error refuses the send (a failed read is not proof
 * that nothing was sent). Returns the refusal, or null when the send may go.
 */
import { supabase } from '../db/supabaseClient';
import { logAuditEvent } from './auditLoggingService';
import { classifyPersistedCertainty } from './communityAiPersistedStatus';

/**
 * Review2 S1-4: the prior-send guard reads at most this many earlier
 * non-executed rows for ONE target (newest first). More than that is refused
 * (PRIOR_SEND_HISTORY_TOO_LARGE): an unread row could be the uncertain one.
 */
export const PRIOR_SEND_SCAN_CAP = 200;
/** Every certainty that means "a send may be live or in progress": never re-send over it. */
const PRIOR_SEND_BLOCKING: ReadonlySet<string> = new Set(['outcome_unknown', 'sent_unconfirmed', 'in_flight']);
/** Every stored status that can carry one of those certainties (executed = confirmed_sent is a new intent). */
const PRIOR_SEND_STATUSES = ['skipped', 'failed', 'pending', 'approved'];

export type PriorSendGuardContext = {
  organizationId: string;
  userId: string | null;
  platform: string;
  actionType: string;
  targetId: string;
  threadId: unknown;
  executionMode: string;
};

export async function refusePriorOrInFlightSend(
  ctx: PriorSendGuardContext,
): Promise<{ ok: false; error: string; outcome: 'skipped_outcome_unknown' | 'skipped_already_dispatched' } | null> {
  // ── In-flight browser-dispatch guard (P1.1) ─────────────────────────────
  //    A browser-mode action (every supported DM) is "queued" purely by its
  //    community_ai_actions row: prepareBrowserDispatch has no side effect, and
  //    persistExecutionResult maps 'dispatched' → status 'pending', which is
  //    exactly what /api/extension/commands claims.
  //
  //    The executor's idempotency key does NOT protect this. Dedup is detected
  //    at PERSIST time, which runs AFTER runExecution and — critically — after
  //    auto_insert has already written a fresh `pending` + `browser` row. On a
  //    second invocation the unique-index collision prevents that new row from
  //    being STAMPED, but leaves it pending and claimable. The extension then
  //    sends a second DM. The key protects the ledger, not the person's inbox.
  //
  //    So before dispatching we ask whether this exact target already has an
  //    unclaimed/unfinished browser action. Uses existing state only — no new
  //    table, no fabricated message, no invented platform_message_id. The
  //    partial index idx_community_ai_actions_dispatch_pending
  //    (organization_id, status, execution_mode, …) WHERE status='pending' AND
  //    execution_mode='browser' makes this a bounded, company-scoped lookup.
  //
  //    Comments are untouched: they dispatch via 'api' and close through the
  //    self-reply mirror below, which already prevents a second send.
  if (ctx.executionMode === 'browser') {
    const { data: inFlight, error: inFlightError } = await supabase
      .from('community_ai_actions')
      .select('id')
      .eq('organization_id', ctx.organizationId)
      .eq('status', 'pending')
      .eq('execution_mode', 'browser')
      .eq('platform', ctx.platform)
      .eq('action_type', ctx.actionType)
      .eq('target_id', ctx.targetId)
      .limit(1)
      .maybeSingle();
    if (inFlightError) {
      // Review2 S1-4: a failed read is not proof that nothing is queued: fail closed.
      void logAuditEvent({
        operation: 'INSERT', table: 'engagement_bulk_reply_rejected', companyId: ctx.organizationId,
        userId: ctx.userId ?? 'unknown', success: false,
        errorMessage: 'Bulk dispatch skipped: in-flight dispatch state unreadable',
        metadata: { platform: ctx.platform, action: ctx.actionType, thread_id: ctx.threadId, target_id: ctx.targetId, code: 'DISPATCH_STATE_UNREADABLE' },
      }).catch(() => {});
      return {
        ok: false,
        error: 'Could not verify queued sends to this conversation; nothing was sent',
        outcome: 'skipped_outcome_unknown',
      };
    }
    if (inFlight) {
      void logAuditEvent({
        operation: 'INSERT',
        table: 'engagement_bulk_reply_rejected',
        companyId: ctx.organizationId,
        userId: ctx.userId ?? 'unknown',
        success: false,
        errorMessage: 'Bulk dispatch skipped: an identical send is already queued for delivery',
        metadata: {
          platform: ctx.platform,
          action: ctx.actionType,
          thread_id: ctx.threadId,
          target_id: ctx.targetId,
          prior_action_id: (inFlight as { id?: string }).id ?? null,
          code: 'DISPATCH_ALREADY_IN_FLIGHT',
        },
      }).catch(() => {});
      return {
        ok: false,
        error: 'A reply to this conversation is already queued for delivery',
        outcome: 'skipped_already_dispatched',
      };
    }
  }

  // Review F-6: a previous send to this exact target whose outcome is unknown
  // or unconfirmed (skipped/OUTCOME_UNKNOWN or SENT_UNVERIFIED, a reaper-
  // mislabelled 'failed') may be live: a bulk re-send would be the double send.
  // The shared classifier decides; any mode. A read error refuses (a failed
  // read is not proof that no such row exists).
  // Review2 S1-4: every status that can carry such a certainty is read
  // (pending / approved under a lease are in_flight or outcome_unknown), newest
  // first, and a history longer than PRIOR_SEND_SCAN_CAP is refused rather
  // than silently truncated.
  {
    const { data: priorRows, error: priorError } = await supabase
      .from('community_ai_actions')
      .select('id, status, skip_reason, execution_result, dispatch_lease_id, dispatch_lease_expires_at')
      .eq('organization_id', ctx.organizationId)
      .eq('platform', ctx.platform)
      .eq('action_type', ctx.actionType)
      .eq('target_id', ctx.targetId)
      .in('status', PRIOR_SEND_STATUSES)
      .order('created_at', { ascending: false })
      .limit(PRIOR_SEND_SCAN_CAP + 1);
    const nowMs = Date.now();
    const rows = (priorRows ?? []) as Array<Record<string, unknown>>;
    const truncated = !priorError && rows.length > PRIOR_SEND_SCAN_CAP;
    const uncertain = priorError || truncated
      ? null
      : rows.find((r) => PRIOR_SEND_BLOCKING.has(classifyPersistedCertainty(r, nowMs)));
    if (priorError || truncated || uncertain) {
      void logAuditEvent({
        operation: 'INSERT', table: 'engagement_bulk_reply_rejected', companyId: ctx.organizationId,
        userId: ctx.userId ?? 'unknown', success: false,
        errorMessage: priorError
          ? 'Bulk dispatch skipped: prior-send state unreadable'
          : truncated
            ? 'Bulk dispatch skipped: prior-send history exceeds the scan cap'
            : 'Bulk dispatch skipped: a previous send to this target has an unknown outcome',
        metadata: {
          platform: ctx.platform, action: ctx.actionType, thread_id: ctx.threadId, target_id: ctx.targetId,
          prior_action_id: (uncertain as { id?: string } | null | undefined)?.id ?? null,
          code: priorError ? 'PRIOR_SEND_STATE_UNREADABLE' : truncated ? 'PRIOR_SEND_HISTORY_TOO_LARGE' : 'PRIOR_SEND_OUTCOME_UNKNOWN',
        },
      }).catch(() => {});
      return {
        ok: false,
        error: priorError || truncated
          ? 'Could not verify earlier sends to this conversation; nothing was sent'
          : 'An earlier send to this conversation may already have been delivered; check the platform before resending',
        outcome: 'skipped_outcome_unknown',
      };
    }
  }

  return null;
}

// ── G D7 C-16: the MANUAL reply route's duplicate guard (same rows, same classifier as the bulk guard above) ────────
// After a sent_unverified reply a second Send of the SAME text minted a new action id and posted a duplicate public
// comment (the outreach safeguard covers DMs only and is off by default; THREAD_NOT_ACTIONABLE covers AI drafts only).
// A prior community_ai_actions row to the same target (org, platform, action type, target id), within the window, whose
// normalised text equals this reply and whose certainty is not settled (sent_unconfirmed / outcome_unknown / in_flight,
// or still queued for the extension) refuses the reply before anything is sent. Same bounded query shape as the bulk
// guard (company-scoped, newest first, PRIOR_SEND_SCAN_CAP); a read failure or a history over the cap is 'unreadable'
// (the caller fails closed: nothing is sent).
export const DUPLICATE_REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

export const normaliseReplyText = (text: unknown): string =>
  String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

export async function findUnconfirmedDuplicateReply(ctx: {
  organizationId: string;
  platform: string;
  actionType: string;
  targetId: string;
  text: string;
  nowMs?: number;
}): Promise<{ kind: 'duplicate'; priorActionId: string | null } | { kind: 'unreadable' } | null> {
  const nowMs = ctx.nowMs ?? Date.now();
  const since = nowMs - DUPLICATE_REPLY_WINDOW_MS;
  const { data, error } = await supabase
    .from('community_ai_actions')
    .select('id, status, skip_reason, execution_result, execution_mode, dispatch_lease_id, dispatch_lease_expires_at, final_text, suggested_text, created_at')
    .eq('organization_id', ctx.organizationId)
    .eq('platform', ctx.platform)
    .eq('action_type', ctx.actionType)
    .eq('target_id', ctx.targetId)
    .in('status', PRIOR_SEND_STATUSES)
    // G D8 C-19: the window is IN the query, so the scan cap counts only rows that can matter (201 old rows can no
    // longer refuse this target forever)
    .gte('created_at', new Date(since).toISOString())
    .order('created_at', { ascending: false })
    .limit(PRIOR_SEND_SCAN_CAP + 1);
  if (error) return { kind: 'unreadable' };
  const rows = (Array.isArray(data) ? data : []) as Array<Record<string, unknown>>;
  if (rows.length > PRIOR_SEND_SCAN_CAP) return { kind: 'unreadable' };
  const want = normaliseReplyText(ctx.text);
  const hit = rows.find((r) => {
    const created = Date.parse(String(r.created_at ?? ''));
    if (!Number.isFinite(created) || created < since) return false;
    if (normaliseReplyText(r.final_text ?? r.suggested_text) !== want) return false;
    if (r.status === 'pending' && r.execution_mode === 'browser') return true;   // queued for the extension
    return PRIOR_SEND_BLOCKING.has(classifyPersistedCertainty(r, nowMs));
  });
  return hit ? { kind: 'duplicate', priorActionId: typeof hit.id === 'string' ? hit.id : null } : null;
}
