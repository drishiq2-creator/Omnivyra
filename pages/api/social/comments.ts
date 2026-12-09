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
        // Nothing was fetched from the platform; the reason is returned, never a fresh-looking list.
        return res.status(502).json({
          success: false,
          platform,
          action: 'fetch',
          code: 'COMMENT_FETCH_FAILED',
          error: ingestResult.error ?? 'Comments could not be fetched from the platform.',
          ingested: 0,
        });
      }
      const comments = await getCommentsForScheduledPost(resolvedScheduledPostId);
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
    console.error('Comment management error:', error);
    return res.status(500).json({ error: error.message, success: false });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/social/comments' });
