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
 */
import type { PlatformConnector, ExecutionResult } from './baseConnector';
import { missingThreadsScopes, publishThreadsCore, THREADS_SCOPES_FOR } from '../platformAdapters/threadsAdapter';

export type ThreadsConnectorContext = { grantedScopes?: unknown };

const DEFINITE_PUBLISH_REJECTIONS = /^THREADS_PUBLISH_REJECTED_/;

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
