import { createApiRoute as __createApiRoute } from '../../../lib/platform/routeFactory';
import { NextApiRequest, NextApiResponse } from 'next';
import { supabase } from '../../../backend/db/supabaseClient';
import {
  ingestComments,
  getCommentsForScheduledPost,
} from '../../../backend/services/engagementIngestionService';
import { getSupabaseUserFromRequest } from '../../../backend/services/supabaseAuthService';
import { enforceCompanyAccess } from '../../../backend/services/userContextService';

/**
 * ROUTE-AUTH-001: comment ingestion spends the social account's platform token,
 * so the caller must own that account (social_accounts.user_id) or be an active
 * member of the company it belongs to. Writes the denial and returns false.
 * An unknown account and an unowned one get the same 404.
 * Returns the authorised account (its company is the tenant for contact governance), or null after a denial.
 */
async function authorizeSocialAccount(
  req: NextApiRequest,
  res: NextApiResponse,
  callerUserId: string,
  socialAccountId: unknown,
): Promise<{ company_id: string | null } | null> {
  if (typeof socialAccountId !== 'string' || !socialAccountId) {
    res.status(404).json({ error: 'Social account not found' });
    return null;
  }
  const { data: account, error } = await supabase
    .from('social_accounts')
    .select('id, user_id, company_id')
    .eq('id', socialAccountId)
    .maybeSingle();
  if (error) {
    res.status(503).json({ error: 'Social account lookup failed. Please try again.' });
    return null;
  }
  if (!account) {
    res.status(404).json({ error: 'Social account not found' });
    return null;
  }
  const companyId = account.company_id ? String(account.company_id) : null;
  if (account.user_id && account.user_id === callerUserId) return { company_id: companyId };
  if (companyId) {
    const ctx = await enforceCompanyAccess({ req, res, companyId });
    return ctx ? { company_id: companyId } : null;
  }
  res.status(404).json({ error: 'Social account not found' });
  return null;
}

/** Round 2 item 4: an ingest failure kind -> HTTP status + stable code + fixed text (never the raw error). */
function commentFetchFailure(failure: string | undefined): { status: number; code: string; message: string; retryable: boolean } {
  switch (failure) {
    case 'config':
    case 'needs_reauth':
    case 'auth':
      return { status: 409, code: 'ACCOUNT_NOT_CONNECTED', message: 'The social account needs to be reconnected before comments can be fetched.', retryable: false };
    case 'integration_refused':
      return { status: 403, code: 'INTEGRATION_NOT_PERMITTED', message: 'This integration is not enabled for your company.', retryable: false };
    case 'integration_unreadable':
      // Round 3 NB-1: the agreement could not be READ: temporarily unavailable, not "not enabled".
      return { status: 503, code: 'INTEGRATION_STATE_UNREADABLE', message: 'The integration settings could not be read right now. Please try again.', retryable: true };
    case 'not_published':
      return { status: 409, code: 'POST_NOT_PUBLISHED', message: 'The post has not been published yet.', retryable: false };
    case 'quota':
      // PL-265: the YouTube quota ledger refused the read (nothing was sent): rate-limited, retry later - never 200 or 502.
      return { status: 429, code: 'YOUTUBE_QUOTA_REFUSED', message: 'The YouTube read quota is used up for now. Please try again later.', retryable: true };
    case 'quota_unknown':
      // PL-265: the quota ledger could not be read, so the read was refused (fail closed): temporarily unavailable.
      return { status: 503, code: 'YOUTUBE_QUOTA_UNKNOWN', message: 'The YouTube quota could not be checked right now. Please try again.', retryable: true };
    case 'tenant':
      // PL-265: the account has no company to meter the read under: retrying cannot help until it is linked.
      return { status: 409, code: 'ACCOUNT_COMPANY_MISSING', message: 'The social account is not linked to a company, so comments cannot be fetched.', retryable: false };
    case 'tenant_unreadable':
      return { status: 503, code: 'ACCOUNT_COMPANY_UNREADABLE', message: 'The account settings could not be read right now. Please try again.', retryable: true };
    case 'not_found':
      // Round 3 NB-4: the platform says the post / comments resource does not exist: retrying cannot help.
      return { status: 404, code: 'COMMENTS_NOT_AVAILABLE', message: 'The platform reports that this post or its comments are not available.', retryable: false };
    default:
      return { status: 502, code: 'COMMENT_FETCH_FAILED', message: 'Comments could not be fetched from the platform. Please try again later.', retryable: true };
  }
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    // ROUTE-AUTH-001: authenticate before any lookup or platform call.
    const { user } = await getSupabaseUserFromRequest(req);
    if (!user?.id) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const { platform, postId, accountId, action, scheduled_post_id } = req.body;

    if (!action) {
      return res.status(400).json({ error: 'Missing required field: action' });
    }

    if (action === 'fetch') {
      // Resolve scheduled_post_id: from body or by (platform_post_id, social_account_id)
      let resolvedScheduledPostId: string | null = scheduled_post_id ?? null;
      if (!resolvedScheduledPostId && platform && postId && accountId) {
        const { data: row, error: rowError } = await supabase
          .from('scheduled_posts')
          .select('id')
          .eq('platform_post_id', postId)
          .eq('social_account_id', accountId)
          .maybeSingle();
        // G pass (b) item 8: a failed lookup is not "no such post" (was a 400).
        if (rowError) return res.status(503).json({ error: 'Scheduled post lookup failed. Please try again.', success: false });
        resolvedScheduledPostId = row?.id ?? null;
      }
      if (!resolvedScheduledPostId) {
        return res.status(400).json({
          error: 'Cannot fetch comments: provide scheduled_post_id or (platform, postId, accountId) for a published post',
        });
      }
      // ROUTE-AUTH-001: bind the post to the caller through the social account
      // whose token ingestion would use.
      const { data: post, error: postError } = await supabase
        .from('scheduled_posts')
        .select('id, social_account_id')
        .eq('id', resolvedScheduledPostId)
        .maybeSingle();
      if (postError) {
        return res.status(503).json({ error: 'Scheduled post lookup failed. Please try again.' });
      }
      if (!post) {
        return res.status(404).json({ error: 'Scheduled post not found' });
      }
      if (!(await authorizeSocialAccount(req, res, user.id, post.social_account_id))) return;
      const ingestResult = await ingestComments(resolvedScheduledPostId);
      if (!ingestResult.success) {
        // G pass (b) item 8: a failed fetch is not success (it answered success:true with the old stored list).
        // Round 2 item 4: the answer is a CODE + fixed text (the raw service / provider error is never echoed), and
        // a not-connected account or an integration refusal is not a provider failure.
        const f = commentFetchFailure(ingestResult.failure);
        return res.status(f.status).json({ success: false, platform, action: 'fetch', code: f.code, error: f.message, retryable: f.retryable, ingested: 0 });
      }
      let comments: unknown[];
      try {
        comments = await getCommentsForScheduledPost(resolvedScheduledPostId);
      } catch {
        // PL-219: a failed read of the stored comments is 503, never 200 with [].
        return res.status(503).json({ success: false, platform, action: 'fetch', code: 'COMMENTS_READ_FAILED', error: 'Stored comments could not be read. Please try again.' });
      }
      return res.status(200).json({
        success: true,
        platform,
        action: 'fetch',
        data: comments,
        ingested: ingestResult.ingested,
      });
    }

    // G-02 (2026-12-08): RETIRED. `reply` answered "Reply posted successfully" for
    // Facebook/Instagram without contacting the provider, and called LinkedIn/X with a
    // placeholder token (`mock_token_<accountId>`); `delete` reported success without any
    // call. No UI calls them. Replies go through the Engagement Command Center
    // (community-AI executeAction: real token, contact governance, idempotency). The
    // account check still runs first, so this answer reveals nothing about another
    // tenant's account. Nothing is sent on either action.
    if (action === 'reply' || action === 'delete') {
      if (!accountId) return res.status(400).json({ error: `${action} requires accountId` });
      const account = await authorizeSocialAccount(req, res, user.id, accountId);
      if (!account) return;
      return res.status(410).json({
        error: 'This endpoint no longer posts replies or deletes comments. Use the Engagement Command Center.',
        code: 'COMMENT_ACTION_RETIRED',
        success: false,
      });
    }

    return res.status(400).json({ error: `Unsupported action: ${action}` });
  } catch (error: any) {
    console.error('Comment management error:', error?.name ?? 'Error');
    return res.status(500).json({ error: 'Comment request failed.', code: 'COMMENT_REQUEST_FAILED', success: false });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/social/comments' });
