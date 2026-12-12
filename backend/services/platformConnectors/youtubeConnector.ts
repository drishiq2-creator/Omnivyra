import { connectorFailure, providerRequest, type PlatformConnector } from './baseConnector';
import { meterYouTubeReplyWrite, requireYouTubeMeterCompany } from '../youtube/youtubeNativeMeter';

/**
 * The comment a YouTube reply must be attached to.
 *
 * comments.insert accepts only a TOP-LEVEL comment id as `snippet.parentId`:
 * YouTube threads are one level deep, and a reply to a reply is posted in the
 * same thread. A reply's id has the form `<top-level comment id>.<reply id>`,
 * so the thread id is the part before the first '.'. A top-level id has no '.'
 * and is used unchanged.
 */
export function youTubeReplyParentId(targetId: string): string {
  const id = String(targetId ?? '').trim();
  const dot = id.indexOf('.');
  return dot > 0 ? id.slice(0, dot) : id;
}

export const executeAction: PlatformConnector['executeAction'] = async (action, authToken) => {
  // The YouTube Data API v3 has no endpoint to like a comment, share, follow
  // or send a message, so only reply is supported. Refused before any
  // request: a definite refusal, never outcome_unknown.
  if (action.action_type !== 'reply') {
    return {
      success: false,
      error: `YouTube connector only supports reply right now. Unsupported action: ${action.action_type}`,
    };
  }

  const text = typeof action.suggested_text === 'string' ? action.suggested_text.trim() : '';
  const parentId = youTubeReplyParentId(action.target_id);
  // Refused before any request (definite, not outcome_unknown): an empty reply
  // would only earn a provider 400, and an empty target has no thread.
  if (!text) return { success: false, error: 'YOUTUBE_REPLY_TEXT_EMPTY' };
  if (!parentId) return { success: false, error: 'YOUTUBE_REPLY_TARGET_MISSING' };

  // 5b-pre (CT D2): a reply with no organization has no company to meter the quota against: refused before any
  // request, with an error-level log (upstream validateAction already refuses it; this is the last line).
  // G N1 on 5271b3d73: the meter's OWN predicate, so this check and the meter can never diverge.
  let companyId: string;
  try {
    companyId = requireYouTubeMeterCompany(action.organization_id, 'youtubeConnector reply');
  } catch {
    console.error('[youtubeConnector] YT_METER_NO_TENANT: reply refused before any request (no organization_id)');
    return { success: false, error: 'YOUTUBE_METER_NO_TENANT' };
  }
  // CT D1 / Q1: metered BEFORE the send under the organization (= the resolved account's company_id), so a failed
  // send still counts (over-counts: the safe direction). Never refused, never throws (C2): the send is unchanged.
  await meterYouTubeReplyWrite({ companyId });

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
            parentId,
            textOriginal: text,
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
