/**
 * Threads engagement connector (TH-01 / HP-3): reply to a Threads post or reply.
 *
 * NOT YET REACHABLE: the executor's connector map
 * (communityAiActionExecutorContracts.ts loadConnector) has no 'threads' case.
 * Registration is a SOCIAL-3E seam; until it lands nothing calls this file.
 *
 * Reply = the same two-step container -> threads_publish flow as a post
 * (POST /me/threads with reply_to_id, then POST /me/threads_publish), so it
 * reuses publishThreadsCore (one classification of definite vs unknown):
 *   - a failure before threads_publish (scope, validation, container, 4xx on
 *     publish) is a definite refusal: nothing was posted;
 *   - an ambiguous threads_publish that reconciliation cannot settle is
 *     outcome_unknown: the executor holds it, never re-sends;
 *   - success carries the provider-created reply id, never an invented one.
 *
 * Scopes: threads_basic + threads_content_publish + threads_manage_replies,
 * checked against the account's GRANTED scopes, which the caller passes in
 * `context.grantedScopes`. The executor contract today passes only the token,
 * so without context this connector refuses (THREADS_SCOPES_UNVERIFIED): it
 * never assumes a Facebook/Instagram grant covers Threads.
 *
 * Like: the Threads API has no like endpoint -> THREADS_LIKE_NOT_SUPPORTED.
 *
 * NO COLD REPLIES (CT G review B-2, 2026-12-10): the API accepts a reply_to_id of ANY public
 * post, so the reply goes out only when the target is
 *   (a) a reply someone sent to this company, stored inbound (engagement_messages, platform
 *       'threads', direction incoming/inbound, in a thread of this organisation), or
 *   (b) a post this company published (scheduled_posts on a 'threads' social account of
 *       this company).
 * Anything else is refused before anything is sent. A failed lookup refuses too
 * (THREADS_REPLY_TARGET_CHECK_UNAVAILABLE): never read as "allowed". Same pattern as the
 * X DM guard (social-fix twitterConnector / xDmConversationIsOpen): status-checked reads.
 */
import type { PlatformConnector, ExecutionResult } from './baseConnector';
import { supabase } from '../../db/supabaseClient';
import { missingThreadsScopes, publishThreadsCore, THREADS_SCOPES_FOR } from '../platformAdapters/threadsAdapter';

export type ThreadsConnectorContext = { grantedScopes?: unknown };

const DEFINITE_PUBLISH_REJECTIONS = /^THREADS_PUBLISH_REJECTED_/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** engagement_messages.direction: 'incoming' (canonical) or 'inbound' (column default, E-10). */
const INBOUND_DIRECTIONS = ['incoming', 'inbound'];

class ReplyTargetCheckError extends Error {}

const idsOf = (rows: unknown, field: string): string[] =>
  Array.isArray(rows)
    ? [...new Set(rows.map((r) => (r as Record<string, unknown>)?.[field]).filter((v): v is string => typeof v === 'string' && v !== ''))]
    : [];

/**
 * True only when `targetId` is an inbound Threads reply to, or a Threads post of, this
 * organisation. Throws ReplyTargetCheckError when any read fails (caller refuses pre-send).
 */
export async function threadsReplyTargetIsAllowed(organizationId: string, targetId: string): Promise<boolean> {
  const { data: msgs, error: mErr } = await supabase
    .from('engagement_messages')
    .select('thread_id')
    .eq('platform', 'threads')
    .eq('platform_message_id', targetId)
    .in('direction', INBOUND_DIRECTIONS)
    .limit(50);
  if (mErr || !Array.isArray(msgs)) throw new ReplyTargetCheckError('engagement_messages read failed');
  const threadIds = idsOf(msgs, 'thread_id');
  if (threadIds.length > 0) {
    const { data: threads, error: tErr } = await supabase
      .from('engagement_threads')
      .select('id')
      .in('id', threadIds)
      .eq('organization_id', organizationId)
      .limit(1);
    if (tErr || !Array.isArray(threads)) throw new ReplyTargetCheckError('engagement_threads read failed');
    if (threads.length > 0) return true;
  }

  const { data: posts, error: pErr } = await supabase
    .from('scheduled_posts')
    .select('social_account_id')
    .eq('platform', 'threads')
    .eq('platform_post_id', targetId)
    .limit(50);
  if (pErr || !Array.isArray(posts)) throw new ReplyTargetCheckError('scheduled_posts read failed');
  const accountIds = idsOf(posts, 'social_account_id');
  if (accountIds.length === 0) return false;
  const { data: accounts, error: aErr } = await supabase
    .from('social_accounts')
    .select('id')
    .in('id', accountIds)
    .eq('platform', 'threads')
    .eq('company_id', organizationId)
    .limit(1);
  if (aErr || !Array.isArray(accounts)) throw new ReplyTargetCheckError('social_accounts read failed');
  return accounts.length > 0;
}

export async function executeThreadsAction(
  action: Parameters<PlatformConnector['executeAction']>[0],
  authToken: string,
  context?: ThreadsConnectorContext,
): Promise<ExecutionResult> {
  if (action.execution_mode && action.execution_mode !== 'api') {
    return { success: false, error: 'EXECUTION_MODE_NOT_ALLOWED' };
  }
  if (action.action_type === 'like') return { success: false, error: 'THREADS_LIKE_NOT_SUPPORTED' };
  if (action.action_type !== 'reply') return { success: false, error: 'ACTION_TYPE_NOT_SUPPORTED' };

  if (!context || context.grantedScopes === undefined) {
    return { success: false, error: 'THREADS_SCOPES_UNVERIFIED' };
  }
  const missing = missingThreadsScopes(context.grantedScopes, THREADS_SCOPES_FOR.reply);
  if (missing.length) return { success: false, error: `THREADS_SCOPE_MISSING: ${missing.join(', ')}` };
  if (!action.suggested_text || !action.suggested_text.trim()) return { success: false, error: 'SUGGESTED_TEXT_REQUIRED' };
  if (!action.target_id) return { success: false, error: 'TARGET_ID_REQUIRED' };
  if (!authToken) return { success: false, error: 'THREADS_NO_TOKEN' };

  // B-2: no cold replies. Pre-send: every refusal here means nothing was attempted.
  const organizationId = typeof action.organization_id === 'string' ? action.organization_id : '';
  if (!UUID.test(organizationId)) return { success: false, error: 'THREADS_REPLY_TARGET_UNVERIFIED' };
  let allowed: boolean;
  try {
    allowed = await threadsReplyTargetIsAllowed(organizationId, String(action.target_id));
  } catch {
    return { success: false, error: 'THREADS_REPLY_TARGET_CHECK_UNAVAILABLE' };
  }
  if (!allowed) return { success: false, error: 'THREADS_REPLY_TARGET_NOT_INBOUND' };

  let result;
  try {
    result = await publishThreadsCore({ text: action.suggested_text, replyToId: action.target_id }, authToken);
  } catch (error: unknown) {
    // publishThreadsCore does not throw by design; an escaped throw cannot prove nothing was posted.
    const message = (error as { message?: unknown })?.message;
    return { success: false, error: typeof message === 'string' && message ? message : 'THREADS_EXECUTION_FAILED', outcome_unknown: true, http_status: null };
  }

  if (result.success && result.platform_post_id) {
    return {
      success: true,
      platform_id: result.platform_post_id,
      platform_response: { id: result.platform_post_id, permalink: result.post_url ?? null },
    };
  }
  const code = result.error?.code ?? 'THREADS_EXECUTION_FAILED';
  const text = `${code}: ${result.error?.message ?? ''}`.trim();
  if (result.error?.delivery === 'not_sent' || DEFINITE_PUBLISH_REJECTIONS.test(code)) {
    return { success: false, error: text };
  }
  // THREADS_PUBLISH_OUTCOME_UNKNOWN, or anything unrecognised: held, never re-sent.
  return { success: false, error: text, outcome_unknown: true, http_status: null };
}

/** PlatformConnector shape. Without scope context it refuses; see the header. */
export const executeAction: PlatformConnector['executeAction'] = (action, authToken) =>
  executeThreadsAction(action, authToken);
