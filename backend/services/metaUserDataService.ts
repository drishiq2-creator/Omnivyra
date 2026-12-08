/**
 * Meta platform callbacks for a Facebook user's data (G-05, 2026-12-08):
 *   - Deauthorize callback: the person removed the app; their Meta credentials are dead.
 *   - Data Deletion callback: the person asked for the data the app holds about them
 *     to be deleted. Meta requires a JSON answer { url, confirmation_code }.
 * Both arrive as a `signed_request`: base64url(signature) "." base64url(JSON payload),
 * where signature = HMAC-SHA256(payload segment, app secret) and payload.user_id is
 * the app-scoped Facebook user id. Verified in constant time; fails closed.
 *
 * WHAT IS IN SCOPE (exactly these tables; nothing else holds the app user's data):
 *   1. social_accounts, platform 'facebook', platform_user_id = the Facebook user id.
 *   2. social_accounts, platform 'instagram' / 'threads', for the same (Omnivyra user,
 *      company) as a row in 1 or 3: the accounts DERIVED from that Facebook login. In this
 *      app Instagram and Threads connect only through Facebook Login (there is no Instagram
 *      Login flow), so every such row is Meta-derived. (auth_source is not a production
 *      column; the derivation writes it only where it exists.)
 *   3. meta_oauth_connections, fb_user_id = the Facebook user id.
 *   4. community_ai_platform_tokens, platform 'facebook' / 'instagram' / 'whatsapp',
 *      connected_by_user_id + organization_id of a pair from 1 or 3.
 * NOT in scope: comments and messages from OTHER people on the company's posts
 * (post_comments, engagement_*). They are not this person's data. Posts the
 * company published (scheduled_posts) keep their history; the account row they
 * reference is scrubbed, never deleted (FKs cascade).
 *
 * Deauthorize: rows 1–2 inactive (connection_state DISCONNECTED, reason
 * meta_app_deauthorized); row 3 DISCONNECTED. Data deletion: rows 1–2 scrubbed
 * (tokens emptied, name/username/picture removed, platform_user_id replaced by a
 * non-reversible marker, inactive); rows 3–4 deleted. Both idempotent: a repeat
 * finds nothing left and succeeds. No Facebook id, name or token is logged.
 */
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { supabase } from '../db/supabaseClient';
import { ownedDbTable } from '../db/writeOwner';

export type SignedRequestPayload = { user_id: string; algorithm: string; issued_at?: number };

function base64UrlDecode(segment: string): Buffer {
  return Buffer.from(segment.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/**
 * Verify and decode a Meta signed_request. Null when the secret is unset, the shape is
 * wrong, the algorithm is not HMAC-SHA256, the signature does not match, or no user_id.
 */
export function parseMetaSignedRequest(signedRequest: unknown, appSecret: string | undefined | null): SignedRequestPayload | null {
  if (typeof appSecret !== 'string' || appSecret === '') return null;
  if (typeof signedRequest !== 'string' || signedRequest.length > 8192) return null;
  const parts = signedRequest.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [sigPart, payloadPart] = parts;
  const presented = base64UrlDecode(sigPart);
  const expected = createHmac('sha256', appSecret).update(payloadPart).digest();
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
  let payload: any;
  try {
    payload = JSON.parse(base64UrlDecode(payloadPart).toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || String(payload.algorithm).toUpperCase() !== 'HMAC-SHA256') return null;
  const userId = typeof payload.user_id === 'string' || typeof payload.user_id === 'number' ? String(payload.user_id) : '';
  if (!/^[0-9]{1,32}$/.test(userId)) return null;
  return { user_id: userId, algorithm: 'HMAC-SHA256', issued_at: typeof payload.issued_at === 'number' ? payload.issued_at : undefined };
}

/** Non-reversible, log-safe reference to a Facebook user id. */
export function metaUserRef(fbUserId: string): string {
  return createHash('sha256').update(`meta-user|${fbUserId}`).digest('hex').slice(0, 12);
}

export class MetaUserDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetaUserDataError';
  }
}

type Footprint = {
  socialAccountIds: string[];
  connectionIds: string[];
  pairs: Array<{ user_id: string; company_id: string | null }>;
  connectorTokenIds: string[];
};

async function readOrThrow<T>(q: PromiseLike<{ data: T | null; error: { message?: string } | null }>, what: string): Promise<T> {
  const { data, error } = await q;
  if (error) throw new MetaUserDataError(`${what} read failed`);
  return (data ?? ([] as unknown as T));
}

/** Everything in scope for this Facebook user (see the module comment). Throws on a read failure. */
export async function findMetaUserFootprint(fbUserId: string): Promise<Footprint> {
  const fbRows = await readOrThrow<Array<{ id: string; user_id: string; company_id: string | null }>>(
    supabase.from('social_accounts').select('id, user_id, company_id').eq('platform', 'facebook').eq('platform_user_id', fbUserId),
    'social_accounts(facebook)');
  const connections = await readOrThrow<Array<{ id: string; user_id: string; company_id: string | null }>>(
    supabase.from('meta_oauth_connections').select('id, user_id, company_id').eq('fb_user_id', fbUserId),
    'meta_oauth_connections');

  const pairKey = (p: { user_id: string; company_id: string | null }) => `${p.user_id}|${p.company_id ?? ''}`;
  const pairs = new Map<string, { user_id: string; company_id: string | null }>();
  for (const r of [...fbRows, ...connections]) if (r?.user_id) pairs.set(pairKey(r), { user_id: r.user_id, company_id: r.company_id ?? null });

  const ids = new Set(fbRows.map((r) => r.id));
  const connectorTokenIds: string[] = [];
  for (const p of pairs.values()) {
    let q = supabase.from('social_accounts').select('id')
      .in('platform', ['instagram', 'threads'])
      .eq('user_id', p.user_id);
    q = p.company_id ? q.eq('company_id', p.company_id) : q.is('company_id', null);
    const derived = await readOrThrow<Array<{ id: string }>>(q, 'social_accounts(derived)');
    for (const d of derived) ids.add(d.id);
    if (p.company_id) {
      const toks = await readOrThrow<Array<{ id: string }>>(
        supabase.from('community_ai_platform_tokens').select('id')
          .eq('organization_id', p.company_id)
          .eq('connected_by_user_id', p.user_id)
          .in('platform', ['facebook', 'instagram', 'whatsapp']),
        'community_ai_platform_tokens');
      for (const t of toks) connectorTokenIds.push(t.id);
    }
  }
  return { socialAccountIds: [...ids], connectionIds: connections.map((c) => c.id), pairs: [...pairs.values()], connectorTokenIds };
}

async function writeOrThrow(q: PromiseLike<{ error: { message?: string } | null }>, what: string): Promise<void> {
  const { error } = await q;
  if (error) throw new MetaUserDataError(`${what} write failed`);
}

export type MetaDeauthorizeResult = { accounts: number; connections: number };

/** The person removed the app: park their Meta connections. Idempotent. */
export async function deauthorizeMetaUser(fbUserId: string): Promise<MetaDeauthorizeResult> {
  const fp = await findMetaUserFootprint(fbUserId);
  const now = new Date().toISOString();
  if (fp.socialAccountIds.length > 0) {
    await writeOrThrow(ownedDbTable('social_accounts').update({
      is_active: false,
      connection_state: 'DISCONNECTED',
      last_provider_error: 'meta_app_deauthorized',
      updated_at: now,
    }).in('id', fp.socialAccountIds), 'social_accounts(deauthorize)');
  }
  if (fp.connectionIds.length > 0) {
    await writeOrThrow(ownedDbTable('meta_oauth_connections').update({ connection_state: 'DISCONNECTED', updated_at: now })
      .in('id', fp.connectionIds), 'meta_oauth_connections(deauthorize)');
  }
  return { accounts: fp.socialAccountIds.length, connections: fp.connectionIds.length };
}

export type MetaDeletionResult = { accounts_scrubbed: number; connections_deleted: number; connector_tokens_deleted: number };

/** Delete the data held about this Facebook user (scope: module comment). Idempotent. */
export async function deleteMetaUserData(fbUserId: string): Promise<MetaDeletionResult> {
  const fp = await findMetaUserFootprint(fbUserId);
  const now = new Date().toISOString();
  for (const id of fp.socialAccountIds) {
    // platform_user_id is NOT NULL and unique per (company, platform): a per-row marker
    // that cannot be reversed to the Facebook id.
    const marker = `deleted-${createHash('sha256').update(`deleted|${id}`).digest('hex').slice(0, 24)}`;
    await writeOrThrow(ownedDbTable('social_accounts').update({
      is_active: false,
      connection_state: 'DISCONNECTED',
      last_provider_error: 'meta_data_deletion_request',
      access_token: '', // NOT NULL column; empty = "no token" to getToken
      refresh_token: null,
      page_access_token: null,
      token_expires_at: null,
      account_name: 'Deleted at user request',
      username: null,
      profile_picture_url: null,
      linked_page_id: null,
      linked_ig_business_id: null,
      platform_user_id: marker,
      updated_at: now,
    }).eq('id', id), 'social_accounts(scrub)');
  }
  if (fp.connectionIds.length > 0) {
    await writeOrThrow(ownedDbTable('meta_oauth_connections').delete().in('id', fp.connectionIds), 'meta_oauth_connections(delete)');
  }
  if (fp.connectorTokenIds.length > 0) {
    await writeOrThrow(ownedDbTable('community_ai_platform_tokens').delete().in('id', fp.connectorTokenIds), 'community_ai_platform_tokens(delete)');
  }
  return {
    accounts_scrubbed: fp.socialAccountIds.length,
    connections_deleted: fp.connectionIds.length,
    connector_tokens_deleted: fp.connectorTokenIds.length,
  };
}

/**
 * Self-verifying confirmation code (no storage, no migration): the deletion runs
 * synchronously BEFORE a code is issued, so any code that verifies was completed.
 */
export function issueDeletionConfirmationCode(appSecret: string, now: number = Date.now()): string {
  const ts = now.toString(36);
  const mac = createHmac('sha256', appSecret).update(`meta-deletion|${ts}`).digest('hex').slice(0, 20);
  return `${ts}-${mac}`;
}

export function verifyDeletionConfirmationCode(code: unknown, appSecret: string | undefined | null): boolean {
  if (typeof appSecret !== 'string' || appSecret === '' || typeof code !== 'string') return false;
  const m = /^([0-9a-z]{1,12})-([0-9a-f]{20})$/.exec(code);
  if (!m) return false;
  const expected = createHmac('sha256', appSecret).update(`meta-deletion|${m[1]}`).digest('hex').slice(0, 20);
  return timingSafeEqual(Buffer.from(m[2]), Buffer.from(expected));
}
