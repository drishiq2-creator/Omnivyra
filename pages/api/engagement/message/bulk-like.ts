import { createApiRoute as __createApiRoute } from '../../../../lib/platform/routeFactory';

/**
 * POST /api/engagement/message/bulk-like
 * Like multiple messages. Accepts message_ids or thread_ids (resolves to latest message per thread).
 * Body: message_ids or thread_ids, organization_id
 *
 * P0 (owner, 2026-12-09): this used execution_mode 'manual', which the executor answers with a
 * SIMULATION (recordManualSimulation: ok:true, status 'sent_unverified', simulated:true) and no
 * provider call, and it skipped the capability gate, so it reported likes that never happened, on
 * any platform. It now follows /api/engagement/like exactly: the capability map first (unsupported
 * -> refused, never attempted), execution_mode from the capability (never 'manual'), and a like
 * counts only when the executor reports status 'executed'. Every message gets its own outcome.
 */

import type { NextApiRequest, NextApiResponse } from 'next';

import { resolveUserContext, enforceCompanyAccess } from '../../../../backend/services/userContextService';
import { enforceRole } from '../../../../backend/services/rbacService';
import { COMMUNITY_AI_CAPABILITIES } from '../../../../backend/services/rbac/communityAiCapabilities';
import { supabase } from '../../../../backend/db/supabaseClient';
import { executeAction } from '../../../../backend/services/communityAiActionExecutor';
import { listPlaybooks } from '../../../../backend/services/playbooks/playbookService';
import { incrementReplyLike } from '../../../../backend/services/responsePerformanceService';
import { resolveEngagementCapability } from '../../../../backend/services/engagementCapabilityMap';

const MAX_BATCH = 20;

type Body = {
  message_ids?: string[];
  thread_ids?: string[];
  organization_id?: string;
};

type LikeContext = {
  messageById: Map<string, { id: string; thread_id: string; platform_message_id: string | null; raw_payload?: Record<string, unknown> | null }>;
  threadOrgById: Map<string, string>;
  playbookId: string | null;
  actingUserId: string | null;
};

/** Per-message outcome. Only 'liked' means the provider confirmed the like. */
export type BulkLikeOutcome =
  | { message_id: string; outcome: 'liked'; platform_id: string | null }
  | { message_id: string; outcome: 'refused'; code: string; reason: string }
  | { message_id: string; outcome: 'failed'; status: string | null; error: string };

/**
 * OPT-010 W2-7: the three lookups that previously ran PER MESSAGE (message
 * select, thread select, listPlaybooks — the last identical on every call)
 * now come from batched prefetches. The decision sequence is byte-identical:
 * message missing → false; thread missing or foreign org → false; no active
 * playbook → false. The platform executeAction below stays SERIAL.
 */
async function likeMessage(
  organizationId: string,
  messageId: string,
  platform: string,
  ctx: LikeContext
): Promise<BulkLikeOutcome> {
  const refused = (code: string, reason: string): BulkLikeOutcome => ({ message_id: messageId, outcome: 'refused', code, reason });
  const message = ctx.messageById.get(messageId);
  if (!message) return refused('MESSAGE_NOT_FOUND', 'Message not found');

  const threadOrg = ctx.threadOrgById.get(message.thread_id);
  if (!threadOrg || threadOrg !== organizationId) return refused('ACCESS_DENIED', 'Message thread not found or access denied');

  const playbookId = ctx.playbookId;
  if (!playbookId) return refused('NO_ACTIVE_PLAYBOOK', 'No active playbook');

  const raw = String(platform || '').trim().toLowerCase();
  const normalizedPlatform = raw === 'x' ? 'twitter' : raw;
  const capability = resolveEngagementCapability(normalizedPlatform, 'like');
  if (capability.status !== 'api_verified') {
    return refused('ACTION_NOT_SUPPORTED', capability.reason ?? `Like is not supported on ${normalizedPlatform || 'this platform'}.`);
  }
  if (message.raw_payload?.placeholder === true) {
    return refused('PLACEHOLDER_TARGET', 'Demo seed row: no real platform target to like.');
  }

  const result = await executeAction(
    {
      id: crypto.randomUUID(),
      tenant_id: organizationId,
      organization_id: organizationId,
      platform: normalizedPlatform,
      action_type: 'like',
      target_id: message.platform_message_id ?? messageId,
      suggested_text: null,
      playbook_id: playbookId,
      execution_mode: capability.mode ?? 'api',
      acting_user_id: ctx.actingUserId,
    },
    true,
    { source: 'bulk', persist: true, auto_insert: true }
  );

  if (!result.ok || result.status !== 'executed') {
    const error = typeof result.error === 'string' ? result.error : (result.error as { code?: string } | undefined)?.code ?? 'Execution failed';
    return { message_id: messageId, outcome: 'failed', status: result.status ?? null, error };
  }
  void incrementReplyLike(messageId).catch(() => {});
  return { message_id: messageId, outcome: 'liked', platform_id: typeof result.platform_id === 'string' ? result.platform_id : null };
}

async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const user = await resolveUserContext(req);
    const body = (req.body || {}) as Body;
    const organizationId = body.organization_id ?? user?.defaultCompanyId;

    if (!organizationId) {
      return res.status(400).json({ error: 'organization_id required' });
    }

    const access = await enforceCompanyAccess({ req, res, companyId: organizationId });
    if (!access) return;

    const roleGate = await enforceRole({
      req,
      res,
      companyId: organizationId,
      allowedRoles: [...COMMUNITY_AI_CAPABILITIES.EXECUTE_ACTIONS],
    });
    if (!roleGate) return;

    let messageIds: Array<{ id: string; platform: string }> = [];

    if (Array.isArray(body.message_ids) && body.message_ids.length > 0) {
      const ids = body.message_ids.slice(0, MAX_BATCH);
      const { data: msgs } = await supabase
        .from('engagement_messages')
        .select('id, platform')
        .eq('organization_id', organizationId)
        .in('id', ids);
      messageIds = (msgs ?? []).map((m: { id: string; platform?: string }) => ({
        id: m.id,
        platform: m.platform ?? '', // missing platform -> refused by the capability gate, never assumed
      }));
    } else if (Array.isArray(body.thread_ids) && body.thread_ids.length > 0) {
      const threadIds = body.thread_ids.slice(0, MAX_BATCH);
      const { data: threads } = await supabase
        .from('engagement_threads')
        .select('id')
        .eq('organization_id', organizationId)
        .in('id', threadIds);
      const validThreadIds = (threads ?? []).map((t: { id: string }) => t.id);
      if (validThreadIds.length === 0) {
        return res.status(200).json({ success: true, liked: 0, requested: 0, results: [] });
      }
      const { data: msgs } = await supabase
        .from('engagement_messages')
        .select('id, thread_id, platform')
        .eq('organization_id', organizationId)
        .in('thread_id', validThreadIds)
        .order('platform_created_at', { ascending: false });
      const seenThreads = new Set<string>();
      for (const m of msgs ?? []) {
        const msg = m as { id: string; thread_id: string; platform?: string };
        if (!seenThreads.has(msg.thread_id)) {
          seenThreads.add(msg.thread_id);
          messageIds.push({ id: msg.id, platform: msg.platform ?? '' });
        }
      }
    } else {
      return res.status(400).json({ error: 'message_ids or thread_ids required' });
    }

    // OPT-010 W2-7: prefetch once — full message rows, their threads' org
    // ids, and the org's active playbook (loop-invariant). 3 queries total
    // instead of 3 per message; platform executeAction calls remain serial.
    const idList = messageIds.map((m) => m.id);
    const { data: fullMessages } =
      idList.length > 0
        ? await supabase
            .from('engagement_messages')
            .select('id, thread_id, platform_message_id, post_comment_id, platform, raw_payload')
            .eq('organization_id', organizationId)
            .in('id', idList)
        : { data: [] as any[] };
    const messageById = new Map(
      (fullMessages ?? []).map((m: any) => [m.id as string, m])
    );
    const threadIdList = Array.from(
      new Set((fullMessages ?? []).map((m: any) => m.thread_id as string).filter(Boolean))
    );
    const { data: threadRows } =
      threadIdList.length > 0
        ? await supabase
            .from('engagement_threads')
            .select('id, organization_id')
            .in('id', threadIdList)
        : { data: [] as any[] };
    const threadOrgById = new Map(
      (threadRows ?? []).map((t: any) => [t.id as string, t.organization_id as string])
    );
    const activePlaybooks = (await listPlaybooks(organizationId, organizationId)).filter(
      (p: { status?: string }) => p.status === 'active'
    );
    const ctx: LikeContext = {
      messageById,
      threadOrgById,
      playbookId: activePlaybooks[0]?.id ?? null,
      actingUserId: roleGate.userId ?? null,
    };

    const results: BulkLikeOutcome[] = [];
    for (const { id, platform } of messageIds) {
      results.push(await likeMessage(organizationId, id, platform, ctx));
    }
    const liked = results.filter((r) => r.outcome === 'liked').length;

    // success only when every requested like was confirmed by the provider.
    return res.status(200).json({ success: liked === results.length, liked, requested: results.length, results });
  } catch (err) {
    const msg = (err as Error)?.message ?? 'Failed';
    console.error('[engagement/message/bulk-like]', msg);
    return res.status(500).json({ error: msg });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/engagement/message/bulk-like' });
