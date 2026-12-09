import type { CommunityAiAction } from '../communityAiActionExecutor';
import { connectorFailure, ProviderCallError, providerRequest, type PlatformConnector } from './baseConnector';
import { xDmSendGate, type XDmSendGate } from '../engagement/xEngagementIngestion';
import { isDmActionType } from '../dmActionTypes';

const TWITTER_API = 'https://api.twitter.com/2';

const requestJson = async (url: string, options: RequestInit, errorPrefix: string) => {
  // Review F-1: refusal (readable 4xx) vs outcome-unknown (see baseConnector).
  const result = await providerRequest(url, options, { // ssrf-ok: url is a fixed api.twitter.com endpoint
    describe: (payload, status) => {
      const message =
        typeof payload === 'string' && payload
          ? payload
          : payload?.error || payload?.detail || `Twitter request failed (${status})`;
      return `${errorPrefix}: ${message}`;
    },
  });
  return { status: result.status, data: result.data };
};

const extractTwitterId = (result: { data?: any } | null): string | null => {
  const data = result?.data;
  if (!data || typeof data !== 'object') return null;
  // v2 wraps payloads in { data: { id, text } }, or { data: { liked: true } } for likes.
  const candidate = data?.data?.id ?? data?.id ?? null;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
};

const getUserId = async (authToken: string) => {
  const result = await requestJson(
    `${TWITTER_API}/users/me`,
    { headers: { Authorization: `Bearer ${authToken}` } },
    'Twitter user lookup failed'
  );
  const userId = result?.data?.data?.id;
  if (!userId) {
    // Provably pre-write: the lookup answered, no write has been issued.
    throw new ProviderCallError('Twitter user id missing', false, null);
  }
  return userId as string;
};

/**
 * The DM conversation an action targets: metadata.dm_thread_id, or target_id when it
 * is a one-to-one conversation id ("<userId>-<userId>"). A bare numeric target_id is
 * ambiguous (a user id would mean a NEW conversation) and is not accepted.
 */
export function xDmConversationIdOf(action: CommunityAiAction): string | null {
  const meta = (action as { metadata?: Record<string, unknown> | null }).metadata;
  const fromMeta = typeof meta?.dm_thread_id === 'string' ? meta.dm_thread_id.trim().replace(/^dm:/, '') : '';
  if (/^[0-9]{1,32}(-[0-9]{1,32})?$/.test(fromMeta)) return fromMeta;
  const target = String(action.target_id ?? '').trim().replace(/^dm:/, '');
  if (/^[0-9]{1,32}-[0-9]{1,32}$/.test(target)) return target;
  return null;
}

export const executeAction: PlatformConnector['executeAction'] = async (action, authToken, ctx) => {
  if (action.execution_mode && action.execution_mode !== 'api') {
    return { success: false, error: 'EXECUTION_MODE_NOT_ALLOWED' };
  }

  try {
    if (action.action_type === 'reply') {
      if (!action.suggested_text) {
        return { success: false, error: 'SUGGESTED_TEXT_REQUIRED' };
      }
      const result = await requestJson(
        `${TWITTER_API}/tweets`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${authToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            text: action.suggested_text,
            reply: { in_reply_to_tweet_id: action.target_id },
          }),
        },
        'Twitter reply failed'
      );
      return { success: true, platform_id: extractTwitterId(result), platform_response: result };
    }

    if (action.action_type === 'like') {
      const userId = await getUserId(authToken);
      const result = await requestJson(
        `${TWITTER_API}/users/${encodeURIComponent(userId)}/likes`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${authToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ tweet_id: action.target_id }),
        },
        'Twitter like failed'
      );
      return { success: true, platform_id: extractTwitterId(result), platform_response: result };
    }

    if (action.action_type === 'share') {
      const userId = await getUserId(authToken);
      const result = await requestJson(
        `${TWITTER_API}/users/${encodeURIComponent(userId)}/retweets`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${authToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ tweet_id: action.target_id }),
        },
        'Twitter retweet failed'
      );
      return { success: true, platform_id: extractTwitterId(result), platform_response: result };
    }

    if (isDmActionType(action.action_type)) { // the shared DM type list (round 6 short G item 3)
      // X closure (2026-12-08): a DM is sent ONLY into an existing conversation in which
      // the other person has written to this company (an incoming DM is stored). A
      // follow, like, mention or public profile is not consent to an unsolicited DM, so
      // this never opens a new conversation (no POST /dm_conversations/with/:user).
      if (!action.suggested_text) {
        return { success: false, error: 'SUGGESTED_TEXT_REQUIRED' };
      }
      const conversationId = xDmConversationIdOf(action);
      if (!conversationId) return { success: false, error: 'DM_REQUIRES_EXISTING_CONVERSATION' };
      // G (c) N-4: scope and consent are checked for the account that OWNS this token. Unknown owner: refused.
      const socialAccountId = typeof ctx?.socialAccountId === 'string' && ctx.socialAccountId ? ctx.socialAccountId : null;
      if (!socialAccountId) return { success: false, error: 'DM_TOKEN_ACCOUNT_UNKNOWN' };
      let gate: XDmSendGate;
      try {
        // The account must have GRANTED dm.write (accounts connected before 2026-12-08 have not: they reconnect X to
        // enable DMs), and the other person must have written to THIS account in this conversation. Never assumed.
        gate = await xDmSendGate(socialAccountId, String(action.organization_id), conversationId);
      } catch (gateErr) {
        // Pre-send: nothing was attempted. Not "closed", not "open". Round 4 NB-d: the reason is logged (name + reason
        // code only; no ids or text).
        console.warn('[twitterConnector] DM consent check unavailable', {
          error: gateErr instanceof Error ? gateErr.name : 'unknown',
          reason: (gateErr as { reason?: unknown } | null)?.reason ?? null,
        });
        return { success: false, error: 'DM_CONVERSATION_CHECK_UNAVAILABLE' };
      }
      if (gate === 'scope_not_granted') return { success: false, error: 'X_DM_SCOPE_NOT_GRANTED: reconnect X to enable direct messages' };
      if (gate === 'account_not_eligible') return { success: false, error: 'DM_TOKEN_ACCOUNT_NOT_ELIGIBLE' };
      if (gate !== 'open') return { success: false, error: 'DM_REQUIRES_EXISTING_CONVERSATION' };
      const result = await requestJson(
        `${TWITTER_API}/dm_conversations/${encodeURIComponent(conversationId)}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${authToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ text: action.suggested_text }),
        },
        'X direct message failed'
      );
      const eventId = (result?.data as any)?.data?.dm_event_id;
      return {
        success: true,
        platform_id: typeof eventId === 'string' && eventId ? eventId : null,
        platform_response: result,
      };
    }

    if (action.action_type === 'follow') {
      const userId = await getUserId(authToken);
      const result = await requestJson(
        `${TWITTER_API}/users/${encodeURIComponent(userId)}/following`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${authToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ target_user_id: action.target_id }),
        },
        'Twitter follow failed'
      );
      return { success: true, platform_id: extractTwitterId(result), platform_response: result };
    }

    return { success: false, error: 'ACTION_TYPE_NOT_SUPPORTED' };
  } catch (error: unknown) {
    return connectorFailure(error, 'TWITTER_EXECUTION_FAILED');
  }
};
