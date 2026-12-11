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
 *     X_DM_PAGE_SIZE events, at most once per X_DM_POLL_INTERVAL_MS ACROSS ALL PROCESSES
 *     (a shared Redis slot, G (c) N-10; Redis unavailable = no DM poll, never an extra billed read).
 *   X_WEBHOOK_INGEST_ENABLED=true   — a webhook delivery triggers a small read for that account (G (c) N-1:
 *     each triggered run bills up to X_DM_TRIGGER_PAGE_SIZE DM events, so it is OFF by default too).
 * Webhook delivery (when registered and switched on) is the cheaper real-time path; polling is the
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
import { knownCount } from './knownCount';
import { providerErrorFromResponse, ProviderRequestError } from './providerRequestError';
import { normaliseStoredScopes } from '../../auth/oauthScopePersistence';
import { runJob } from '../jobRunner';
import { integrationUseDecision, socialProviderKey } from '../tpig/integrationGate';
import { safeFetch } from '../../../lib/security/safeFetch';

export const X_API = 'https://api.x.com/2';
export const X_PLATFORM = 'x';
export const X_MENTIONS_PAGE_SIZE = 50;
export const X_FIRST_RUN_MENTIONS = 20;
export const X_DM_PAGE_SIZE = 20;
export const X_DM_POLL_INTERVAL_MS = 60 * 60 * 1000;

const on = (env: Record<string, string | undefined>, k: string) => String(env[k] ?? 'false').trim().toLowerCase() === 'true';
export const xMentionsIngestEnabled = (env: Record<string, string | undefined> = process.env) => on(env, 'X_MENTIONS_INGEST_ENABLED');
export const xDmIngestEnabled = (env: Record<string, string | undefined> = process.env) => on(env, 'X_DM_INGEST_ENABLED');
export const xWebhookIngestEnabled = (env: Record<string, string | undefined> = process.env) => on(env, 'X_WEBHOOK_INGEST_ENABLED');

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

/**
 * Native base gates 12-10 (check-outbound-ssrf): xGet takes a PATH and can only address api.x.com (X_API is a
 * constant); the default transport is safeFetch. A caller can no longer hand it a full URL.
 */
async function xGet(pathAndQuery: string, accessToken: string, category: string, fetchImpl: FetchLike): Promise<any> {
  const res = await fetchImpl(`${X_API}${pathAndQuery}`, { headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' } });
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
  // the account with the reason: no token read, no provider call, nothing written. In mode 'off' (the default) the
  // gate itself reads nothing and allows the use (it is not a refusal).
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
    // G (c) N-5: DESC puts NULLs first, so a row without a timestamp became since_id. Excluded.
    .not('platform_created_at', 'is', null)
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

export async function ingestXMentions(account: XAccount, token: string, fetchImpl: FetchLike = safeFetch): Promise<number> {
  const sinceId = await newestIngestedId(account, 'mention');
  const params = new URLSearchParams({
    max_results: String(sinceId ? X_MENTIONS_PAGE_SIZE : X_FIRST_RUN_MENTIONS),
    'tweet.fields': 'created_at,conversation_id,author_id,public_metrics',
    expansions: 'author_id',
    'user.fields': 'username,name,profile_image_url',
  });
  if (sinceId) params.set('since_id', sinceId);
  const body = await xGet(`/users/${account.platform_user_id}/mentions?${params}`, token, 'mentions', fetchImpl);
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
      // NP-3 G F1 / PL-242: a metric X did not return is unknown (null), never 0.
      like_count: knownCount(t.public_metrics?.like_count),
      reply_count: knownCount(t.public_metrics?.reply_count),
      platform_created_at: typeof t.created_at === 'string' ? t.created_at : null,
    });
    if (id) written += 1;
  }
  return written;
}

const X_ID_RE = /^[0-9]{1,32}$/;

/**
 * G (b)(c) round 3 NB-5 / round 4 NB-d / round 5 items 2 + 6: a TRUNCATED or SHORT own-set makes the DM consent gate
 * LOOSER, so the own-set is read to completion with KEYSET paging (ordered by a key, `> last key`, never an offset
 * that shifts under concurrent writes), every page is status-checked (a blank-404 204 or a non-list answer THROWS -
 * never read as "no more rows"), and the hard ceiling COMPANY_OWN_X_IDS_CAP applies to the TOTAL across all reads.
 * Above it: CompanyOwnXIdsError('over_cap'), logged, and the gate answers DM_CONVERSATION_CHECK_UNAVAILABLE.
 */
export const COMPANY_OWN_X_IDS_CAP = 20_000;
const OWN_X_IDS_PAGE = 1000;
const MEMBER_CHUNK = 200;

export class CompanyOwnXIdsError extends Error {
  constructor(readonly reason: 'read_failed' | 'over_cap', readonly what: string) {
    super(`company own X ids ${reason}: ${what}`);
    this.name = 'CompanyOwnXIdsError';
  }
}

type KeysetPage = (afterKey: string | null, limit: number) => PromiseLike<{ data: unknown; error: unknown; status?: number }>;

/** Read every row by keyset on `key`; status-checked; counts toward the shared TOTAL budget. */
async function readAllKeyset<T extends Record<string, unknown>>(
  what: string, key: string, budget: { rows: number }, page: KeysetPage,
): Promise<T[]> {
  const out: T[] = [];
  let after: string | null = null;
  for (;;) {
    const { data, error, status } = await page(after, OWN_X_IDS_PAGE);
    if (error || status !== 200 || !Array.isArray(data)) throw new CompanyOwnXIdsError('read_failed', what);
    const rows = data as T[];
    out.push(...rows);
    budget.rows += rows.length;
    if (budget.rows > COMPANY_OWN_X_IDS_CAP) {
      console.error('[xEngagement] own X id reads over the hard cap; failing closed', { what, cap: COMPANY_OWN_X_IDS_CAP });
      throw new CompanyOwnXIdsError('over_cap', what);
    }
    if (rows.length < OWN_X_IDS_PAGE) return out;
    const last = rows[rows.length - 1]?.[key];
    if (typeof last !== 'string' || last === '' || last === after) throw new CompanyOwnXIdsError('read_failed', `${what}:keyset`);
    after = last;
  }
}

/**
 * Every X user id that is "us" for a company (G pass c round 2 NB-1 / NB-2): its X accounts (active or not), plus
 * X accounts with NO company that belong to the company's active members (legacy rows connected before company
 * binding). Throws on any read failure (never "nobody is us").
 */
export async function companyOwnXIds(organizationId: string): Promise<string[]> {
  const budget = { rows: 0 };
  const bound = await readAllKeyset<{ id?: unknown; platform_user_id?: unknown }>('company_x_accounts', 'id', budget, (after, limit) => {
    let q = supabase.from('social_accounts').select('id, platform_user_id')
      .in('platform', ['x', 'twitter']).eq('company_id', organizationId);
    if (after) q = q.gt('id', after);
    return q.order('id', { ascending: true }).limit(limit);
  });
  const members = await readAllKeyset<{ user_id?: unknown }>('company_members', 'user_id', budget, (after, limit) => {
    let q = supabase.from('user_company_roles').select('user_id').eq('company_id', organizationId).eq('status', 'active');
    if (after) q = q.gt('user_id', after);
    return q.order('user_id', { ascending: true }).limit(limit);
  });
  const userIds = [...new Set(members.map((m) => m.user_id).filter((v): v is string => typeof v === 'string'))];
  const unbound: Array<{ platform_user_id?: unknown }> = [];
  for (let i = 0; i < userIds.length; i += MEMBER_CHUNK) {
    const chunk = userIds.slice(i, i + MEMBER_CHUNK);
    unbound.push(...await readAllKeyset<{ id?: unknown; platform_user_id?: unknown }>('member_x_accounts', 'id', budget, (after, limit) => {
      let q = supabase.from('social_accounts').select('id, platform_user_id')
        .in('platform', ['x', 'twitter']).in('user_id', chunk).is('company_id', null);
      if (after) q = q.gt('id', after);
      return q.order('id', { ascending: true }).limit(limit);
    }));
  }
  return [...new Set([...bound, ...unbound]
    .map((r) => r.platform_user_id).filter((v): v is string => typeof v === 'string' && X_ID_RE.test(v)))];
}

export async function ingestXDirectMessages(account: XAccount, token: string, fetchImpl: FetchLike = safeFetch, pageSize: number = X_DM_PAGE_SIZE): Promise<number> {
  const newest = await newestIngestedId(account, 'dm');
  const params = new URLSearchParams({
    event_types: 'MessageCreate',
    max_results: String(pageSize),
    'dm_event.fields': 'id,text,created_at,sender_id,dm_conversation_id',
    expansions: 'sender_id',
    'user.fields': 'username,name,profile_image_url',
  });
  const body = await xGet(`/dm_events?${params}`, token, 'dm_events', fetchImpl);
  const events = (Array.isArray(body?.data) ? body.data : []) as Array<any>;
  const users = usersById(body);
  const sourceId = events.length ? await resolveSource(X_PLATFORM) : null;
  // Round 2 NB-1: a DM between two of the company's OWN accounts is outgoing (never counted as consent).
  const ownIds = events.length ? new Set([account.platform_user_id, ...(await companyOwnXIds(account.company_id))]) : new Set<string>();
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
    // G (c) B-1: direction is decided from evidence ON the row (x_sender_id) and written IN the insert. No second
    // write: a failed flip used to leave our own DM as 'incoming', which the consent check read as "they wrote to us".
    const outgoing = ownIds.has(e.sender_id);
    const id = await insertMessage({
      thread_id: threadId,
      source_id: sourceId,
      author_id: await authorFor(e.sender_id, users),
      platform: X_PLATFORM,
      platform_message_id: e.id,
      message_type: 'dm',
      content: typeof e.text === 'string' ? e.text : '',
      raw_payload: { kind: 'dm', x_account_id: account.platform_user_id, x_org_id: account.company_id, dm_conversation_id: e.dm_conversation_id, x_sender_id: e.sender_id },
      platform_created_at: typeof e.created_at === 'string' ? e.created_at : null,
      direction: outgoing ? 'outgoing' : 'incoming',
    });
    if (id) written += 1;
  }
  return written;
}

/** A webhook-triggered DM read is small: each returned DM event is billed (~$0.010). */
export const X_DM_TRIGGER_PAGE_SIZE = 5;

export type XTriggeredIngestResult = { mentions: number; dms: number; skipped: string | null; stopped: 'credits_exhausted' | null };

/**
 * Webhook-triggered ingest for ONE account (x-webhook-ingest job). Re-reads the account
 * row: only an active, company-bound X account is read. Behind its OWN switch
 * X_WEBHOOK_INGEST_ENABLED (default off, G (c) N-1): every triggered run is billed.
 *
 * `trigger` names the BullMQ job + attempt: the run's idempotency key is per ATTEMPT (G (c) N-2). A per-minute key
 * meant a retry within the minute found the failed attempt's DLQ entry and was skipped (the trigger was lost).
 */
export async function ingestXForTriggeredAccount(
  socialAccountId: string,
  kinds: ReadonlyArray<'dm' | 'mention'>,
  fetchImpl: FetchLike = safeFetch,
  trigger: { jobId?: string | null; attempt?: number | null } = {},
): Promise<XTriggeredIngestResult> {
  const out: XTriggeredIngestResult = { mentions: 0, dms: 0, skipped: null, stopped: null };
  if (!xWebhookIngestEnabled()) { out.skipped = 'webhook_ingest_disabled'; return out; }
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
    const attempt = Number.isInteger(trigger.attempt) && (trigger.attempt as number) > 0 ? (trigger.attempt as number) : 1;
    // No job id (direct call): a unique label, never one shared with an earlier failed run.
    const runLabel = trigger.jobId ? `trigger:${trigger.jobId}:a${attempt}` : `trigger:direct:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
    const guarded = await underTenantGuard(account, runLabel, async () => {
      const t = await accessTokenFor(account);
      if ('skip' in t) return { skip: t.skip, mentions: 0, dms: 0 };
      const mentions = wantMentions ? await ingestXMentions(account, t.token, fetchImpl) : 0;
      const dms = wantDms ? await ingestXDirectMessages(account, t.token, fetchImpl, X_DM_TRIGGER_PAGE_SIZE) : 0;
      return { skip: null as string | null, mentions, dms };
    }, attempt);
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
async function underTenantGuard<T>(account: XAccount, label: string, fn: () => Promise<T>, attempt?: number): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
  const outcome = await runJob(
    {
      jobName: 'queue:x-engagement-ingest',
      triggerSource: 'queue',
      tenantId: account.company_id,
      principalKind: 'queue:engagement-polling',
      idempotencyKey: `queue:x-engagement-ingest:${account.company_id}:${account.id}:${label}`,
      retryOwner: 'external',
      ...(attempt ? { attempt } : {}),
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

export const X_DM_POLL_SLOT_KEY = 'omnivyra:x-engagement:dm-poll-slot';
/**
 * G (c) N-10: one DM poll per X_DM_POLL_INTERVAL_MS across ALL worker processes (the in-process timestamp alone
 * let every replica / restart poll, and each poll is billed). SET NX PX on a shared key: only the process that
 * sets it polls. Redis unavailable -> no DM poll this run (never an unthrottled billed read).
 */
async function claimSharedDmPollSlot(now: number): Promise<boolean> {
  try {
    const { getStandaloneRedis } = await import('../../../lib/redis/canonicalClient');
    const client = await getStandaloneRedis('x-engagement');
    return (await client.set(X_DM_POLL_SLOT_KEY, String(now), 'PX', X_DM_POLL_INTERVAL_MS, 'NX')) === 'OK';
  } catch (err) {
    console.warn('[xEngagementIngest] DM poll slot unavailable; DM poll skipped', err instanceof Error ? err.name : 'unknown');
    return false;
  }
}

/** One ingestion run across all connected X accounts (each part behind its switch). */
export async function ingestXEngagement(opts: { fetchImpl?: FetchLike; now?: () => number; claimDmPollSlot?: (now: number) => Promise<boolean> } = {}): Promise<XIngestSummary> {
  const now = opts.now ?? Date.now;
  const fetchImpl = opts.fetchImpl ?? safeFetch;
  const summary: XIngestSummary = { accounts: 0, mentions: 0, dms: 0, skipped: {}, stopped: null };
  const doMentions = xMentionsIngestEnabled();
  // In-process check first (no Redis round trip every tick), then the shared slot (N-10).
  let doDms = xDmIngestEnabled() && now() - lastDmPollAt >= X_DM_POLL_INTERVAL_MS;
  if (doDms) {
    lastDmPollAt = now();
    doDms = await (opts.claimDmPollSlot ?? claimSharedDmPollSlot)(now());
  }
  if (!doMentions && !doDms) return summary;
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

export type XDmSendGate = 'open' | 'closed' | 'scope_not_granted' | 'account_not_eligible';

/**
 * May the X account that owns the executor's token send a DM into this conversation? (G (c) B-1 + N-4.)
 *   - the account must be an active X account of THIS company and must have GRANTED dm.write (never assumed);
 *   - the conversation is open only when a stored DM in it, ingested FOR THIS ACCOUNT, was SENT BY SOMEONE ELSE:
 *     x_sender_id present and not any of the company's own X account ids. The row's direction column is NOT
 *     consulted (a lost or failed direction write must never turn our own cold DM into consent). Rows stored before
 *     x_sender_id existed do not count (fail closed until re-read).
 * Throws on any read failure (never "closed" by accident, never "open").
 */
/**
 * G (c) round 6 NB-2: status-checked reads for the consent gate (local copies of the okRows / okSingleRow pattern). A
 * blank-404 (204), an error, or the wrong shape is a READ FAILURE (the gate answers DM_CONVERSATION_CHECK_UNAVAILABLE),
 * never a terminal refusal (NOT_ELIGIBLE / REQUIRES_EXISTING_CONVERSATION).
 * Known residual (round 6 NB-5 / NB-6): postgrest-js turns a 404 WITH a JSON-array body into {status 200, data []},
 * which cannot be told apart from a real empty list; and a 200 with an empty body only comes from a misbehaving
 * server. Both are accepted here as "no rows" (for this gate that means closed, i.e. fail closed).
 */
type GateReadAnswer = { data: unknown; error: unknown; status?: number };
function gateRows(answer: GateReadAnswer, what: string): Array<Record<string, unknown>> {
  if (answer.error || answer.status !== 200 || !Array.isArray(answer.data)) throw new Error(`${what} read failed`);
  return answer.data as Array<Record<string, unknown>>;
}
function gateSingleRow(answer: GateReadAnswer, what: string): Record<string, unknown> | null {
  if (answer.error || answer.status !== 200 || Array.isArray(answer.data)) throw new Error(`${what} read failed`);
  return (answer.data ?? null) as Record<string, unknown> | null;
}

export async function xDmSendGate(socialAccountId: string, organizationId: string, dmConversationId: string): Promise<XDmSendGate> {
  // The sending account itself, by id (one row; no list that could be capped by the server's max-rows).
  const senderAnswer = await supabase
    .from('social_accounts')
    .select('id, company_id, platform_user_id, is_active, granted_scopes, platform')
    .eq('id', socialAccountId)
    // Tenant scoping in the query as well as in code (round 6 short G item 1): another company's id -> no row ->
    // DM_TOKEN_ACCOUNT_NOT_ELIGIBLE.
    .eq('company_id', organizationId)
    .maybeSingle();
  const senderRow = gateSingleRow(senderAnswer as GateReadAnswer, 'social_accounts');
  const sender = senderRow && ['x', 'twitter'].includes(String(senderRow.platform)) ? senderRow as { id?: unknown; company_id?: unknown; platform_user_id?: unknown; is_active?: unknown; granted_scopes?: unknown } : null;
  if (!sender || sender.is_active === false || sender.company_id !== organizationId
    || typeof sender.platform_user_id !== 'string' || !/^[0-9]{1,32}$/.test(sender.platform_user_id)) return 'account_not_eligible';
  if (xMissingScopes(sender.granted_scopes, X_DM_WRITE_SCOPES).length > 0) return 'scope_not_granted';
  // Every X id that is "us": the company's X accounts (active or not) and its members' company-less X accounts.
  const ownIds = [...new Set([sender.platform_user_id, ...(await companyOwnXIds(organizationId))])];

  const threadAnswer = await ownedDbTable('engagement_threads')
    .select('id')
    .eq('platform', X_PLATFORM)
    .eq('platform_thread_id', xDmThreadKey(dmConversationId))
    .eq('organization_id', organizationId)
    .maybeSingle();
  const thread = gateSingleRow(threadAnswer as GateReadAnswer, 'engagement_threads') as { id?: unknown } | null;
  if (!thread?.id) return 'closed';
  // Round 5 item 6: the own-id exclusion is done IN CODE (a `not.in.(ids)` filter overflows the URL for a large company
  // and would fail closed through a URL limit). Candidate DMs are read by keyset (status-checked) and the first one
  // sent by someone who is not "us" opens the conversation. The scan is bounded (DM_CONSENT_SCAN_CAP rows).
  const ownSet = new Set(ownIds);
  let after: string | null = null;
  let scanned = 0;
  for (;;) {
    let q = ownedDbTable('engagement_messages')
      .select('id, raw_payload')
      .eq('thread_id', thread.id)
      .eq('message_type', 'dm')
      .eq('raw_payload->>x_account_id', sender.platform_user_id)
      .not('raw_payload->>x_sender_id', 'is', null)
      .neq('raw_payload->>x_sender_id', sender.platform_user_id);
    if (after) q = q.gt('id', after);
    const rows = gateRows(await q.order('id', { ascending: true }).limit(DM_CONSENT_PAGE) as GateReadAnswer, 'engagement_messages') as Array<{ id?: unknown; raw_payload?: { x_sender_id?: unknown } | null }>;
    const counterpart = rows.some((m) => {
      const sid = m.raw_payload?.x_sender_id;
      return typeof sid === 'string' && /^[0-9]{1,32}$/.test(sid) && !ownSet.has(sid);
    });
    if (counterpart) return 'open';
    scanned += rows.length;
    if (rows.length < DM_CONSENT_PAGE) return 'closed';
    if (scanned >= DM_CONSENT_SCAN_CAP) throw new Error('engagement_messages consent scan over the cap');
    const last = rows[rows.length - 1]?.id;
    if (typeof last !== 'string' || last === after) throw new Error('engagement_messages keyset read failed');
    after = last;
  }
}

const DM_CONSENT_PAGE = 500;
const DM_CONSENT_SCAN_CAP = 20_000;
