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
 *
 * G pass (b) 2026-12-09:
 *  B-1 every read checks its error (a failed read answers 503, never "not found" / "liked 0, success"); EVERY id
 *      the client sent gets an outcome (refused NOT_FOUND / NOT_IN_BATCH / NO_MESSAGE); `requested` is the ids the
 *      client sent; success only when at least one like was attempted and every requested id was liked.
 *  B-2 a like whose outcome is unknown (sent_unverified, OUTCOME_UNKNOWN / provider_call_started, dispatched) is
 *      'unconfirmed' and is never offered as a retry; 'failed' is only a definite pre-send or provider refusal.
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
import { classifyLikeExecution, executionErrorText, LIKE_UNCONFIRMED_CODE, LIKE_UNCONFIRMED_MESSAGE } from '../../../../backend/services/engagement/likeExecutionOutcome';

/** A database read failed: the route answers 503 (never "not found", never "nothing to like"). */
class BulkLikeReadError extends Error {
  constructor(what: string) { super(`${what} read failed`); this.name = 'BulkLikeReadError'; }
}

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

/**
 * Per-id outcome. Only 'liked' means the provider confirmed the like. 'unconfirmed' = it may have been applied
 * (never retried). In thread mode an outcome also names the client's thread_id (message_id null when the thread
 * yielded no message).
 */
type OutcomeIds = { message_id: string | null; thread_id?: string };
export type BulkLikeOutcome = OutcomeIds & (
  | { outcome: 'liked'; platform_id: string | null }
  | { outcome: 'refused'; code: string; reason: string }
  | { outcome: 'unconfirmed'; status: string | null; code: typeof LIKE_UNCONFIRMED_CODE; reason: string; retryable: false }
  | { outcome: 'failed'; status: string | null; error: string });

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

  // G pass (b) round 2 item 2: a THROW from the executor is never a bare 500 that drops the other outcomes. Nothing
  // proves it happened before the provider call, so it is 'unconfirmed' (never offered as a retry).
  let result: Awaited<ReturnType<typeof executeAction>>;
  try {
   result = await executeAction(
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
  } catch (err) {
    console.error('[engagement/message/bulk-like] executor threw', err instanceof Error ? err.name : 'unknown');
    return { message_id: messageId, outcome: 'unconfirmed', status: null, code: LIKE_UNCONFIRMED_CODE, reason: LIKE_UNCONFIRMED_MESSAGE, retryable: false };
  }

  const verdict = classifyLikeExecution(result);
  if (verdict === 'unconfirmed') {
    return { message_id: messageId, outcome: 'unconfirmed', status: result?.status ?? null, code: LIKE_UNCONFIRMED_CODE, reason: LIKE_UNCONFIRMED_MESSAGE, retryable: false };
  }
  if (verdict === 'failed') {
    return { message_id: messageId, outcome: 'failed', status: result?.status ?? null, error: executionErrorText(result) };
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

    // Client ids, de-duplicated, in the client's order. `requested` = the number of DISTINCT ids the client sent
    // (a repeated id gets one outcome). G pass (b) round 2 item 3: a non-string / empty id is a bad request (400),
    // never silently dropped.
    for (const key of ['message_ids', 'thread_ids'] as const) {
      const v = (body as Record<string, unknown>)[key];
      if (v !== undefined && (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x.length === 0))) {
        return res.status(400).json({ error: `${key} must be an array of non-empty string ids`, code: 'INVALID_IDS' });
      }
    }
    const clientIds = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v as string[])] : []);
    const requestedMessageIds = clientIds(body.message_ids);
    const requestedThreadIds = requestedMessageIds.length > 0 ? [] : clientIds(body.thread_ids);
    if (requestedMessageIds.length === 0 && requestedThreadIds.length === 0) {
      return res.status(400).json({ error: 'message_ids or thread_ids required' });
    }
    const requested = requestedMessageIds.length > 0 ? requestedMessageIds : requestedThreadIds;
    const notInBatch = (id: string): BulkLikeOutcome => (requestedMessageIds.length > 0
      ? { message_id: id, outcome: 'refused', code: 'NOT_IN_BATCH', reason: `Only the first ${MAX_BATCH} ids are processed per request.` }
      : { message_id: null, thread_id: id, outcome: 'refused', code: 'NOT_IN_BATCH', reason: `Only the first ${MAX_BATCH} ids are processed per request.` });
    const inBatch = requested.slice(0, MAX_BATCH);
    /** Outcomes decided before any execution (not found / not in batch), keyed by the client's id. */
    const preDecided = new Map<string, BulkLikeOutcome>();
    for (const id of requested.slice(MAX_BATCH)) preDecided.set(id, notInBatch(id));

    /** Work list in the client's order: [client id, message to like]. */
    const work: Array<{ clientId: string; id: string; platform: string; threadId?: string }> = [];
    if (requestedMessageIds.length > 0) {
      const { data: msgs, error: msgsError } = await supabase
        .from('engagement_messages')
        .select('id, platform')
        .eq('organization_id', organizationId)
        .in('id', inBatch);
      if (msgsError) throw new BulkLikeReadError('engagement_messages');
      const found = new Map(((msgs ?? []) as Array<{ id: string; platform?: string }>).map((m) => [m.id, m]));
      for (const id of inBatch) {
        const m = found.get(id);
        if (!m) { preDecided.set(id, { message_id: id, outcome: 'refused', code: 'NOT_FOUND', reason: 'Message not found' }); continue; }
        work.push({ clientId: id, id: m.id, platform: m.platform ?? '' }); // missing platform -> refused by the capability gate
      }
    } else {
      const { data: threads, error: threadsError } = await supabase
        .from('engagement_threads')
        .select('id')
        .eq('organization_id', organizationId)
        .in('id', inBatch);
      if (threadsError) throw new BulkLikeReadError('engagement_threads');
      const validThreadIds = new Set(((threads ?? []) as Array<{ id: string }>).map((t) => t.id));
      const latestByThread = new Map<string, { id: string; platform?: string }>();
      if (validThreadIds.size > 0) {
        const { data: msgs, error: msgsError } = await supabase
          .from('engagement_messages')
          .select('id, thread_id, platform')
          .eq('organization_id', organizationId)
          .in('thread_id', [...validThreadIds])
          .order('platform_created_at', { ascending: false });
        if (msgsError) throw new BulkLikeReadError('engagement_messages');
        for (const m of (msgs ?? []) as Array<{ id: string; thread_id: string; platform?: string }>) {
          if (!latestByThread.has(m.thread_id)) latestByThread.set(m.thread_id, m);
        }
      }
      for (const tid of inBatch) {
        if (!validThreadIds.has(tid)) { preDecided.set(tid, { message_id: null, thread_id: tid, outcome: 'refused', code: 'NOT_FOUND', reason: 'Thread not found' }); continue; }
        const m = latestByThread.get(tid);
        if (!m) { preDecided.set(tid, { message_id: null, thread_id: tid, outcome: 'refused', code: 'NO_MESSAGE', reason: 'Thread has no message to like' }); continue; }
        work.push({ clientId: tid, id: m.id, platform: m.platform ?? '', threadId: tid });
      }
    }
    const messageIds = work;

    // OPT-010 W2-7: prefetch once — full message rows, their threads' org
    // ids, and the org's active playbook (loop-invariant). 3 queries total
    // instead of 3 per message; platform executeAction calls remain serial.
    const idList = messageIds.map((m) => m.id);
    const { data: fullMessages, error: fullError } =
      idList.length > 0
        ? await supabase
            .from('engagement_messages')
            .select('id, thread_id, platform_message_id, post_comment_id, platform, raw_payload')
            .eq('organization_id', organizationId)
            .in('id', idList)
        : { data: [] as any[], error: null };
    if (fullError) throw new BulkLikeReadError('engagement_messages');
    const messageById = new Map(
      (fullMessages ?? []).map((m: any) => [m.id as string, m])
    );
    const threadIdList = Array.from(
      new Set((fullMessages ?? []).map((m: any) => m.thread_id as string).filter(Boolean))
    );
    const { data: threadRows, error: threadRowsError } =
      threadIdList.length > 0
        ? await supabase
            .from('engagement_threads')
            .select('id, organization_id')
            .in('id', threadIdList)
        : { data: [] as any[], error: null };
    if (threadRowsError) throw new BulkLikeReadError('engagement_threads');
    const threadOrgById = new Map(
      (threadRows ?? []).map((t: any) => [t.id as string, t.organization_id as string])
    );
    const activePlaybooks = (await listPlaybooks(organizationId, organizationId).catch(() => { throw new BulkLikeReadError('playbooks'); })).filter(
      (p: { status?: string }) => p.status === 'active'
    );
    const ctx: LikeContext = {
      messageById,
      threadOrgById,
      playbookId: activePlaybooks[0]?.id ?? null,
      actingUserId: roleGate.userId ?? null,
    };

    const executed = new Map<string, BulkLikeOutcome>();
    for (const w of messageIds) {
      const o = await likeMessage(organizationId, w.id, w.platform, ctx);
      executed.set(w.clientId, w.threadId ? { ...o, thread_id: w.threadId } : o);
    }
    // One outcome per client id, in the client's order.
    const results: BulkLikeOutcome[] = requested.map((id) => executed.get(id) ?? preDecided.get(id)!);
    const liked = results.filter((r) => r.outcome === 'liked').length;
    const unconfirmed = results.filter((r) => r.outcome === 'unconfirmed').length;

    // success only when at least one like was requested and every requested id was confirmed by the provider.
    return res.status(200).json({ success: results.length > 0 && liked === results.length, liked, unconfirmed, requested: requested.length, results });
  } catch (err) {
    if (err instanceof BulkLikeReadError) {
      console.error('[engagement/message/bulk-like] read failed', err.message);
      return res.status(503).json({ success: false, error: 'ENGAGEMENT_READ_FAILED', message: 'Could not read the messages to like. Nothing was liked; try again.' });
    }
    // G (b)(c) round 3 NB-4: fixed text to the client (the raw error is logged by name only).
    console.error('[engagement/message/bulk-like] failed', (err as Error)?.name ?? 'Error');
    return res.status(500).json({ success: false, error: 'BULK_LIKE_FAILED', message: 'The like request could not be processed. Please try again.' });
  }
}

// W0-1 (Gate A): canonical route pipeline — pass-through observability + request context.
export default __createApiRoute(handler, { route: '/api/engagement/message/bulk-like' });
