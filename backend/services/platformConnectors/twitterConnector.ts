import type { CommunityAiAction } from '../communityAiActionExecutor';
import { connectorFailure, ProviderCallError, providerRequest, type PlatformConnector } from './baseConnector';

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

export const executeAction: PlatformConnector['executeAction'] = async (action, authToken) => {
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
