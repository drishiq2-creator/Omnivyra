import type { CommunityAiAction } from '../communityAiActionExecutor';
import { connectorFailure, providerRequest, type PlatformConnector } from './baseConnector';

const GRAPH_API = 'https://graph.facebook.com/v22.0';

// Review F-1: providerRequest classifies a failure as a refusal (readable 4xx)
// or outcome-unknown (transport failure after send, 408/5xx, unreadable or
// empty body); connectorFailure() maps it for the executor.
const postJson = async (path: string, body: Record<string, any>, authToken: string) => {
  const result = await providerRequest(
    `${GRAPH_API}/${path}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
    {
      describe: (payload, status) =>
        typeof payload === 'string' && payload ? payload : payload?.error?.message || `Instagram request failed (${status})`,
    },
  );
  return { status: result.status, data: result.data };
};

const extractInstagramId = (result: { data?: any } | null): string | null => {
  const data = result?.data;
  if (!data || typeof data !== 'object') return null;
  const candidate = data.id ?? null;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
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
      const result = await postJson(
        `${encodeURIComponent(action.target_id)}/replies`,
        { message: action.suggested_text },
        authToken
      );
      return { success: true, platform_id: extractInstagramId(result), platform_response: result };
    }

    if (action.action_type === 'like') {
      const result = await postJson(
        `${encodeURIComponent(action.target_id)}/likes`,
        {},
        authToken
      );
      return { success: true, platform_id: extractInstagramId(result), platform_response: result };
    }

    if (action.action_type === 'share' || action.action_type === 'follow') {
      return { success: false, error: 'ACTION_TYPE_NOT_SUPPORTED' };
    }

    return { success: false, error: 'ACTION_TYPE_NOT_SUPPORTED' };
  } catch (error: unknown) {
    return connectorFailure(error, 'INSTAGRAM_EXECUTION_FAILED');
  }
};
