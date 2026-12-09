/**
 * X (Twitter) engagement ingestion: MENTIONS and DIRECT MESSAGES into the unified
 * engagement model (Engagement Command Center), per connected X account.
 *
 * Reuses the canonical writers (engagementNormalizationService: resolveSource /
 * resolveAuthor / resolveThread / insertMessage, upsert-by (thread, platform message
 * id) so a re-read never duplicates). Replies on Omnivyra-published posts keep
 * coming through the existing comment ingestion (ingestComments); this adds only
 * what that path cannot see.
 *
 * TENANT BINDING: an account's messages go to threads of ITS OWN company
 * (social_accounts.company_id). Accounts without a company are skipped.
 *
 * COST (X Pay-Per-Use bills per resource read): each part is OFF unless its switch is
 * set, and reads are bounded:
 *   X_MENTIONS_INGEST_ENABLED=true  — GET /2/users/:id/mentions with since_id (only
 *     NEW mentions are returned); a first run reads at most X_FIRST_RUN_MENTIONS.
 *   X_DM_INGEST_ENABLED=true        — GET /2/dm_events (no since_id exists), at most
 *     X_DM_PAGE_SIZE events, at most once per X_DM_POLL_INTERVAL_MS per process.
 * Webhook delivery (when registered) is the cheaper real-time path; this is the
 * fallback and backfill.
 *
 * A read failure for the cursor skips the account (a missing cursor would trigger
 * a full, billed re-read). Provider failures are typed (providerErrorFromResponse);
 * a credits/billing refusal (HTTP 402) stops the whole run.
 * No message text, handle or token is logged.
 */
import { supabase } from '../../db/supabaseClient';
import { ownedDbTable } from '../../db/writeOwner';
import { getToken } from '../../auth/tokenStore';
import { refreshTwitterTokenIfNeeded } from '../../auth/tokenRefreshCore';
import { resolveSource, resolveAuthor, resolveThread, insertMessage } from '../engagementNormalizationService';
import { providerErrorFromResponse, ProviderRequestError } from './providerRequestError';
import { normaliseStoredScopes } from '../../auth/oauthScopePersistence';
import { runJob } from '../jobRunner';
import { integrationUseDecision, socialProviderKey } from '../tpig/integrationGate';

export const X_API = 'https://api.x.com/2';
export const X_PLATFORM = 'x';
export const X_MENTIONS_PAGE_SIZE = 50;
export const X_FIRST_RUN_MENTIONS = 20;
export const X_DM_PAGE_SIZE = 20;
export const X_DM_POLL_INTERVAL_MS = 60 * 60 * 1000;

const on = (env: Record<string, string | undefined>, k: string) => String(env[k] ?? 'false').trim().toLowerCase() === 'true';
export const xMentionsIngestEnabled = (env: Record<string, string | undefined> = process.env) => on(env, 'X_MENTIONS_INGEST_ENABLED');
export const xDmIngestEnabled = (env: Record<string, string | undefined> = process.env) => on(env, 'X_DM_INGEST_ENABLED');

/** Engagement thread id for a DM conversation (prefixed: a group DM id is numeric like a post id). */
export const xDmThreadKey = (dmConversationId: string) => `dm:${dmConversationId}`;

export type XAccount = { id: string; company_id: string; platform_user_id: string; granted_scopes?: unknown };

/**
 * Scopes each part needs. A scope the account never granted is never assumed: accounts
 * connected before 2026-12-08 have no dm.read until they reconnect (the UI says so).
 */
export const X_MENTION_SCOPES = ['tweet.read', 'users.read'] as const;
export const X_DM_READ_SCOPES = ['dm.read', 'users.read'] as const;
export const X_DM_WRITE_SCOPES = ['dm.write'] as const;
export function xMissingScopes(grantedRaw: unknown, required: ReadonlyArray<string>): string[] {
  const granted = new Set(normaliseStoredScopes(grantedRaw));
  return required.filter((s) => !granted.has(s));
}

export type XIngestSummary = {
  accounts: number;
  mentions: number;
  dms: number;
  skipped: Record<string, number>;
  stopped: 'credits_exhausted' | null;
};

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Thrown when X refuses for billing (Pay-Per-Use credits / spend cap): stop the run. */
export class XCreditsExhaustedError extends Error {
  constructor() { super('X API credits exhausted or spend cap reached'); this.name = 'XCreditsExhaustedError'; }
}

async function xGet(url: string, accessToken: string, category: string, fetchImpl: FetchLike): Promise<any> {
  const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' } });
  if (res.status === 402) throw new XCreditsExhaustedError();
  if (!res.ok) throw await providerErrorFromResponse(res as any, { provider: 'x', endpointCategory: category });
  return res.json();
}

export async function listXAccountsForIngestion(): Promise<XAccount[]> {
  const { data, error } = await supabase
    .from('social_accounts')
    .select('id, company_id, platform_user_id, granted_scopes')
    .in('platform', ['x', 'twitter'])
    .eq('is_active', true)
    .not('company_id', 'is', null);
  if (error) throw new Error('social_accounts read failed');
  return ((data ?? []) as Array<Partial<XAccount>>).filter(
    (a): a is XAccount => typeof a.id === 'string' && typeof a.company_id === 'string' && typeof a.platform_user_id === 'string' && /^[0-9]{1,32}$/.test(a.platform_user_id),
  );
}

/** A usable access token, refreshed when near expiry, or null with a skip reason. */
async function accessTokenFor(account: XAccount): Promise<{ token: string } | { skip: string }> {
  // TPIG USE gate (CT G pre-check 2026-12-09): reading a tenant's X mentions/DMs is a USE of its integration,
  // gated like engagementIngestionService (company from the account's OWN row, never the caller). A refusal skips
  // the account with the reason: no token read, no provider call, nothing written. Mode 'off' reads nothing.
  const tpigUse = await integrationUseDecision({ organizationId: account.company_id, providerKey: socialProviderKey('x') ?? '' });
  if (tpigUse.use === false) return { skip: tpigUse.reason };
  const t = await getToken(account.id);
  if (!t?.access_token) return { skip: 'no_token' };
  if (t.is_active === false) return { skip: 'needs_reauth' };
  const r = await refreshTwitterTokenIfNeeded({
    account_id: account.id,
    access_token: t.access_token,
    refresh_token: t.refresh_token ?? null,
    token_expires_at: t.expires_at ?? null,
  } as any);
  if (r.status === 'requires_reconnect' || r.status === 'refresh_failed') return { skip: `refresh_${r.status}` };
  return { token: r.access_token || t.access_token };
}

/** Newest ingested message of this kind for (company, X account); throws on a read failure. */
async function newestIngestedId(account: XAccount, kind: 'mention' | 'dm'): Promise<string | null> {
  const { data, error } = await ownedDbTable('engagement_messages')
    .select('platform_message_id')
    .eq('platform', X_PLATFORM)
    .eq('message_type', kind)
    .eq('raw_payload->>x_account_id', account.platform_user_id)
    .eq('raw_payload->>x_org_id', account.company_id)
    .order('platform_created_at', { ascending: false })
    .limit(1);
  if (error) throw new Error('engagement_messages cursor read failed');
  const id = (data as Array<{ platform_message_id?: unknown }> | null)?.[0]?.platform_message_id;
  return typeof id === 'string' && /^[0-9]{1,32}$/.test(id) ? id : null;
}

type XUser = { id: string; username?: string; name?: string; profile_image_url?: string };
const usersById = (body: any): Map<string, XUser> => {
  const m = new Map<string, XUser>();
  for (const u of (Array.isArray(body?.includes?.users) ? body.includes.users : []) as XUser[]) if (u?.id) m.set(u.id, u);
  return m;
};

async function authorFor(userId: string, users: Map<string, XUser>): Promise<string | null> {
  const u = users.get(userId);
  return resolveAuthor({
    platform: X_PLATFORM,
    platform_user_id: userId,
    username: u?.username ?? null,
    display_name: u?.name ?? null,
    profile_url: u?.username ? `https://x.com/${u.username}` : null,
    avatar_url: u?.profile_image_url ?? null,
  });
}

export async function ingestXMentions(account: XAccount, token: string, fetchImpl: FetchLike = fetch): Promise<number> {
  const sinceId = await newestIngestedId(account, 'mention');
  const params = new URLSearchParams({
    max_results: String(sinceId ? X_MENTIONS_PAGE_SIZE : X_FIRST_RUN_MENTIONS),
    'tweet.fields': 'created_at,conversation_id,author_id,public_metrics',
    expansions: 'author_id',
    'user.fields': 'username,name,profile_image_url',
  });
  if (sinceId) params.set('since_id', sinceId);
  const body = await xGet(`${X_API}/users/${account.platform_user_id}/mentions?${params}`, token, 'mentions', fetchImpl);
  const tweets = (Array.isArray(body?.data) ? body.data : []) as Array<any>;
  if (tweets.length === 0) return 0;
  const users = usersById(body);
  const sourceId = await resolveSource(X_PLATFORM);
  let written = 0;
  for (const t of tweets) {
    if (typeof t?.id !== 'string' || typeof t?.author_id !== 'string') continue;
    if (t.author_id === account.platform_user_id) continue; // our own post that names us is not an incoming mention
    const threadId = await resolveThread({
      platform: X_PLATFORM,
      platform_thread_id: String(t.conversation_id || t.id),
      source_id: sourceId,
      organization_id: account.company_id,
    } as any);
    if (!threadId) continue;
    const id = await insertMessage({
      thread_id: threadId,
      source_id: sourceId,
      author_id: await authorFor(t.author_id, users),
      platform: X_PLATFORM,
      platform_message_id: t.id,
      message_type: 'mention',
      content: typeof t.text === 'string' ? t.text : '',
      raw_payload: { kind: 'mention', x_account_id: account.platform_user_id, x_org_id: account.company_id, conversation_id: t.conversation_id ?? null },
      like_count: Number(t.public_metrics?.like_count) || 0,
      reply_count: Number(t.public_metrics?.reply_count) || 0,
      platform_created_at: typeof t.created_at === 'string' ? t.created_at : null,
    });
    if (id) written += 1;
  }
  return written;
}

export async function ingestXDirectMessages(account: XAccount, token: string, fetchImpl: FetchLike = fetch, pageSize: number = X_DM_PAGE_SIZE): Promise<number> {
  const newest = await newestIngestedId(account, 'dm');
  const params = new URLSearchParams({
    event_types: 'MessageCreate',
    max_results: String(pageSize),
    'dm_event.fields': 'id,text,created_at,sender_id,dm_conversation_id',
    expansions: 'sender_id',
    'user.fields': 'username,name,profile_image_url',
  });
  const body = await xGet(`${X_API}/dm_events?${params}`, token, 'dm_events', fetchImpl);
  const events = (Array.isArray(body?.data) ? body.data : []) as Array<any>;
  const users = usersById(body);
  const sourceId = events.length ? await resolveSource(X_PLATFORM) : null;
  let written = 0;
  for (const e of events) { // newest first
    if (typeof e?.id !== 'string' || typeof e?.dm_conversation_id !== 'string' || typeof e?.sender_id !== 'string') continue;
    if (newest && e.id === newest) break; // everything older is already stored
    const threadId = await resolveThread({
      platform: X_PLATFORM,
      platform_thread_id: xDmThreadKey(e.dm_conversation_id),
      source_id: sourceId,
      organization_id: account.company_id,
    } as any);
    if (!threadId) continue;
    const outgoing = e.sender_id === account.platform_user_id;
    const id = await insertMessage({
      thread_id: threadId,
      source_id: sourceId,
      author_id: await authorFor(e.sender_id, users),
      platform: X_PLATFORM,
      platform_message_id: e.id,
      message_type: 'dm',
      content: typeof e.text === 'string' ? e.text : '',
      raw_payload: { kind: 'dm', x_account_id: account.platform_user_id, x_org_id: account.company_id, dm_conversation_id: e.dm_conversation_id },
      platform_created_at: typeof e.created_at === 'string' ? e.created_at : null,
    });
    if (id) {
      written += 1;
      if (outgoing) {
        // Our own sent DM (synchronised from X): canonical 'outgoing' direction.
        await ownedDbTable('engagement_messages').update({ direction: 'outgoing' }).eq('id', id);
      }
    }
  }
  return written;
}

/** A webhook-triggered DM read is small: each returned DM event is billed (~$0.010). */
export const X_DM_TRIGGER_PAGE_SIZE = 5;

export type XTriggeredIngestResult = { mentions: number; dms: number; skipped: string | null; stopped: 'credits_exhausted' | null };

/**
 * Webhook-triggered ingest for ONE account (x-webhook-ingest job). Re-reads the account
 * row: only an active, company-bound X account is read. Independent of the polling
 * switches (registering the webhook is the opt-in).
 */
export async function ingestXForTriggeredAccount(
  socialAccountId: string,
  kinds: ReadonlyArray<'dm' | 'mention'>,
  fetchImpl: FetchLike = fetch,
): Promise<XTriggeredIngestResult> {
  const out: XTriggeredIngestResult = { mentions: 0, dms: 0, skipped: null, stopped: null };
  const { data, error } = await supabase
    .from('social_accounts')
    .select('id, company_id, platform_user_id, platform, is_active, granted_scopes')
    .eq('id', socialAccountId)
    .maybeSingle();
  if (error) throw new Error('social_accounts read failed');
  const row = data as (Partial<XAccount> & { platform?: string; is_active?: boolean }) | null;
  if (!row || !['x', 'twitter'].includes(String(row.platform)) || row.is_active === false
    || typeof row.company_id !== 'string' || typeof row.platform_user_id !== 'string' || !/^[0-9]{1,32}$/.test(row.platform_user_id)) {
    out.skipped = 'account_not_eligible';
    return out;
  }
  const account: XAccount = { id: row.id as string, company_id: row.company_id, platform_user_id: row.platform_user_id, granted_scopes: row.granted_scopes };
  const wantMentions = kinds.includes('mention') && xMissingScopes(account.granted_scopes, X_MENTION_SCOPES).length === 0;
  const wantDms = kinds.includes('dm') && xMissingScopes(account.granted_scopes, X_DM_READ_SCOPES).length === 0;
  if (!wantMentions && !wantDms) { out.skipped = 'scope_not_granted'; return out; }
  try {
    const guarded = await underTenantGuard(account, `trigger:${Math.floor(Date.now() / 60_000)}`, async () => {
      const t = await accessTokenFor(account);
      if ('skip' in t) return { skip: t.skip, mentions: 0, dms: 0 };
      const mentions = wantMentions ? await ingestXMentions(account, t.token, fetchImpl) : 0;
      const dms = wantDms ? await ingestXDirectMessages(account, t.token, fetchImpl, X_DM_TRIGGER_PAGE_SIZE) : 0;
      return { skip: null as string | null, mentions, dms };
    });
    if (guarded.ok === false && guarded.reason === 'pressure_rejected') {
      // The company's ingestion slot is busy: retry via BullMQ (a webhook trigger must not be lost).
      throw new Error('[xEngagementIngest] tenant ingestion busy; retry');
    }
    if (guarded.ok === false) { out.skipped = `tenant_${guarded.reason}`; return out; }
    out.skipped = guarded.value.skip;
    out.mentions = guarded.value.mentions;
    out.dms = guarded.value.dms;
  } catch (err) {
    if (err instanceof XCreditsExhaustedError) { out.stopped = 'credits_exhausted'; return out; }
    throw err;
  }
  return out;
}

/**
 * Run one account's ingestion inside runJob's tenant guard (the batch poll's rule): a
 * soft-deleted / suspended company is never written to. Shares the batch poll's
 * per-tenant concurrency key.
 */
async function underTenantGuard<T>(account: XAccount, label: string, fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
  const outcome = await runJob(
    {
      jobName: 'queue:x-engagement-ingest',
      triggerSource: 'queue',
      tenantId: account.company_id,
      principalKind: 'queue:engagement-polling',
      idempotencyKey: `queue:x-engagement-ingest:${account.company_id}:${account.id}:${label}`,
      retryOwner: 'external',
      concurrency: { key: `tenant:${account.company_id}:queue:engagement-polling`, max: 1, maxPerSecond: 10, maxRetriesPerMinute: 12 },
    } as any,
    fn,
  );
  if (outcome.status === 'completed') return { ok: true, value: outcome.result as T };
  if (outcome.status === 'failed') throw (outcome as { error: unknown }).error;
  return { ok: false, reason: outcome.status };
}

let lastDmPollAt = 0;
/** Test hook. */
export function __resetXIngestThrottle(): void { lastDmPollAt = 0; }

/** One ingestion run across all connected X accounts (each part behind its switch). */
export async function ingestXEngagement(opts: { fetchImpl?: FetchLike; now?: () => number } = {}): Promise<XIngestSummary> {
  const now = opts.now ?? Date.now;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const summary: XIngestSummary = { accounts: 0, mentions: 0, dms: 0, skipped: {}, stopped: null };
  const doMentions = xMentionsIngestEnabled();
  const doDms = xDmIngestEnabled() && now() - lastDmPollAt >= X_DM_POLL_INTERVAL_MS;
  if (!doMentions && !doDms) return summary;
  if (doDms) lastDmPollAt = now();
  const skip = (k: string) => { summary.skipped[k] = (summary.skipped[k] ?? 0) + 1; };

  for (const account of await listXAccountsForIngestion()) {
    summary.accounts += 1;
    try {
      const wantMentions = doMentions && (xMissingScopes(account.granted_scopes, X_MENTION_SCOPES).length === 0 || (skip('scope_not_granted:mentions'), false));
      const wantDms = doDms && (xMissingScopes(account.granted_scopes, X_DM_READ_SCOPES).length === 0 || (skip('scope_not_granted:dm.read'), false));
      if (!wantMentions && !wantDms) continue;
      const guarded = await underTenantGuard(account, `batch:${Math.floor(now() / 600_000)}`, async () => {
        const t = await accessTokenFor(account);
        if ('skip' in t) return { skip: t.skip, mentions: 0, dms: 0 };
        const mentions = wantMentions ? await ingestXMentions(account, t.token, fetchImpl) : 0;
        const dms = wantDms ? await ingestXDirectMessages(account, t.token, fetchImpl) : 0;
        return { skip: null as string | null, mentions, dms };
      });
      if (guarded.ok === false) { skip(`tenant_${guarded.reason}`); continue; }
      if (guarded.value.skip) skip(guarded.value.skip);
      summary.mentions += guarded.value.mentions;
      summary.dms += guarded.value.dms;
    } catch (err) {
      if (err instanceof XCreditsExhaustedError) { summary.stopped = 'credits_exhausted'; break; }
      skip(err instanceof ProviderRequestError ? `provider_${err.kind}` : 'error');
    }
  }
  console.log('[xEngagementIngest] run', summary);
  return summary;
}

/**
 * True when the company's connected X account granted dm.write. Throws on a read failure.
 * (The executor's X token comes from the connector store; the grant is recorded on the
 * social account.) Never assumes an ungranted scope.
 */
export async function xOrgHasDmWriteScope(organizationId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('social_accounts')
    .select('granted_scopes')
    .in('platform', ['x', 'twitter'])
    .eq('company_id', organizationId)
    .eq('is_active', true);
  if (error) throw new Error('social_accounts read failed');
  return ((data ?? []) as Array<{ granted_scopes?: unknown }>).some((r) => xMissingScopes(r.granted_scopes, X_DM_WRITE_SCOPES).length === 0);
}

/**
 * True when this company has an X DM conversation in which the OTHER person wrote to
 * us (an incoming DM). Outgoing DMs are only ever sent into such a conversation.
 * Throws on a read failure (never "no conversation" by accident, never "open").
 */
export async function xDmConversationIsOpen(organizationId: string, dmConversationId: string): Promise<boolean> {
  const { data: thread, error } = await ownedDbTable('engagement_threads')
    .select('id')
    .eq('platform', X_PLATFORM)
    .eq('platform_thread_id', xDmThreadKey(dmConversationId))
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (error) throw new Error('engagement_threads read failed');
  if (!thread?.id) return false;
  const { data: msgs, error: mErr } = await ownedDbTable('engagement_messages')
    .select('id')
    .eq('thread_id', thread.id)
    .eq('message_type', 'dm')
    .eq('direction', 'incoming')
    .limit(1);
  if (mErr) throw new Error('engagement_messages read failed');
  return Array.isArray(msgs) && msgs.length > 0;
}
