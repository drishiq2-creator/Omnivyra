import { connectorFailure, providerRequest, type PlatformConnector } from './baseConnector';

export const executeAction: PlatformConnector['executeAction'] = async (action, authToken) => {
  if (action.action_type !== 'reply') {
    return {
      success: false,
      error: `YouTube connector only supports reply right now. Unsupported action: ${action.action_type}`,
    };
  }

  try {
    // Review F-1: refusal (readable 4xx) vs outcome-unknown (see baseConnector).
    const { data } = await providerRequest(
      'https://www.googleapis.com/youtube/v3/comments?part=snippet',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          snippet: {
            parentId: action.target_id,
            textOriginal: action.suggested_text || '',
          },
        }),
      },
      { describe: (payload, status) => payload?.error?.message || `YouTube reply failed (${status})` },
    );
    const platformId = typeof data?.id === 'string' && data.id.length > 0 ? data.id : null;
    return { success: true, platform_id: platformId, platform_response: data };
  } catch (error: unknown) {
    return connectorFailure(error, 'YOUTUBE_EXECUTION_FAILED');
  }
};
