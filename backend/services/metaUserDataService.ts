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
 *   2. social_accounts, platform 'facebook' (the Page rows, platform_user_id = the Page id) /
 *      'instagram' / 'threads', for the same (Omnivyra user, company) as a row in 1 or 3 and
 *      not tied to ANOTHER Meta connection; plus every row whose meta_connection_id is a row
 *      in 3. These are the accounts DERIVED from that Facebook login (Instagram and Threads
 *      connect only through Facebook Login here).
 *   3. meta_oauth_connections, fb_user_id = the Facebook user id.
 *   4. community_ai_platform_tokens, platform 'facebook' / 'instagram' / 'whatsapp',
 *      connected_by_user_id + organization_id of a pair from 1 or 3.
 * NOT in scope: comments and messages from OTHER people on the company's posts
 * (post_comments, engagement_*). They are not this person's data. Posts the
 * company published (scheduled_posts) keep their history.
 *
 * NOTHING in social_accounts or meta_oauth_connections is ever DELETED: production has
 * social_accounts_meta_connection_fk ON DELETE CASCADE (-> social_accounts -> scheduled_posts,
 * direct_messages CASCADE), so deleting a connection would wipe the company's accounts, post
 * history and DMs (CT G review B-1, 2026-12-08). Rows are SCRUBBED in place instead.
 *
 * Deauthorize: rows 1–2 inactive (connection_state DISCONNECTED, reason
 * meta_app_deauthorized); row 3 DISCONNECTED. Data deletion: rows 1–2 scrubbed
 * (every token column emptied, name/username/picture/links removed, platform_user_id
 * replaced by a non-reversible marker, inactive); row 3 scrubbed (token emptied, Facebook
 * id and idempotency key replaced by markers); row 4 deleted. Order and verification:
 * deleteMetaUserData. Both idempotent. No Facebook id, name or token is logged.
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
/** NB-6: a signed_request older than this (or more than the skew in the future) is refused, so a captured one cannot be replayed indefinitely. */
export const SIGNED_REQUEST_MAX_AGE_S = 24 * 60 * 60;
const SIGNED_REQUEST_FUTURE_SKEW_S = 5 * 60;

export function parseMetaSignedRequest(signedRequest: unknown, appSecret: string | undefined | null, nowMs: number = Date.now()): SignedRequestPayload | null {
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
  // NB-6: Meta always sends issued_at (unix seconds); without it, or outside the window, refuse.
  const issuedAt = payload.issued_at;
  if (typeof issuedAt !== 'number' || !Number.isFinite(issuedAt)) return null;
  const nowS = Math.floor(nowMs / 1000);
  if (issuedAt < nowS - SIGNED_REQUEST_MAX_AGE_S || issuedAt > nowS + SIGNED_REQUEST_FUTURE_SKEW_S) return null;
  return { user_id: userId, algorithm: 'HMAC-SHA256', issued_at: issuedAt };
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

type Pair = { user_id: string; company_id: string | null };
type Footprint = {
  /** facebook rows whose platform_user_id IS the Facebook user id. Scrubbed LAST (with the connections): they are how a retry finds the rest. */
  anchorAccountIds: string[];
  /** Every other social_accounts row in scope: derived instagram/threads rows, the Facebook Page rows, and any row linked to the connection. */
  dependentAccountIds: string[];
  /** anchors + dependents (what deauthorize parks). */
  socialAccountIds: string[];
  connectionIds: string[];
  pairs: Pair[];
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
  const connectionIds = connections.map((c) => c.id);
  const connectionIdSet = new Set(connectionIds);

  const pairKey = (p: Pair) => `${p.user_id}|${p.company_id ?? ''}`;
  const pairs = new Map<string, Pair>();
  for (const r of [...fbRows, ...connections]) if (r?.user_id) pairs.set(pairKey(r), { user_id: r.user_id, company_id: r.company_id ?? null });

  const anchors = new Set(fbRows.map((r) => r.id));
  const dependents = new Set<string>();
  // B-1: every row that references this person's connection (meta_connection_id), whatever its platform.
  if (connectionIds.length > 0) {
    const linked = await readOrThrow<Array<{ id: string }>>(
      supabase.from('social_accounts').select('id').in('meta_connection_id', connectionIds),
      'social_accounts(linked)');
    for (const r of linked) if (!anchors.has(r.id)) dependents.add(r.id);
  }
  const connectorTokenIds: string[] = [];
  for (const p of pairs.values()) {
    // The Meta rows this Omnivyra user connected in this company: instagram/threads (derived) and the
    // facebook PAGE rows (platform_user_id = the Page id, not the person's id). A row tied to ANOTHER
    // Meta connection (another Facebook login) is not this person's and is left alone.
    let q = supabase.from('social_accounts').select('id, meta_connection_id')
      .in('platform', ['facebook', 'instagram', 'threads'])
      .eq('user_id', p.user_id);
    q = p.company_id ? q.eq('company_id', p.company_id) : q.is('company_id', null);
    const derived = await readOrThrow<Array<{ id: string; meta_connection_id?: string | null }>>(q, 'social_accounts(derived)');
    for (const d of derived) {
      if (anchors.has(d.id)) continue;
      const link = d.meta_connection_id ?? null;
      if (link === null || connectionIdSet.has(link)) dependents.add(d.id);
    }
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
  return {
    anchorAccountIds: [...anchors],
    dependentAccountIds: [...dependents],
    socialAccountIds: [...anchors, ...dependents],
    connectionIds,
    pairs: [...pairs.values()],
    connectorTokenIds,
  };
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

export type MetaDeletionResult = { accounts_scrubbed: number; connections_scrubbed: number; connector_tokens_deleted: number };

/** Per-row, non-reversible marker for a NOT NULL / unique identifier column. */
function deletedMarker(kind: string, id: string): string {
  return `deleted-${createHash('sha256').update(`deleted|${kind}|${id}`).digest('hex').slice(0, 24)}`;
}

async function scrubSocialAccount(id: string, now: string): Promise<void> {
  await writeOrThrow(ownedDbTable('social_accounts').update({
    is_active: false,
    connection_state: 'DISCONNECTED',
    last_provider_error: 'meta_data_deletion_request',
    // Every token column (tenantCredentialDisconnect TOKEN_COLUMNS). access_token is NOT NULL: '' = "no token".
    access_token: '',
    refresh_token: null,
    page_access_token: null,
    ig_user_token: null,
    threads_token: null,
    token_expires_at: null,
    account_name: 'Deleted at user request',
    username: null,
    profile_picture_url: null,
    linked_page_id: null,
    linked_ig_business_id: null,
    // NOT NULL and unique per (company, platform).
    platform_user_id: deletedMarker('social_account', id),
    updated_at: now,
  }).eq('id', id), 'social_accounts(scrub)');
}

/**
 * Delete the data held about this Facebook user (scope: module comment). Idempotent, and
 * retry-complete without a migration:
 *   - B-1: NOTHING is deleted through social_accounts_meta_connection_fk (ON DELETE CASCADE ->
 *     social_accounts -> scheduled_posts / direct_messages). The connection row is SCRUBBED in
 *     place (token, Facebook id and idempotency key replaced), never deleted, so no cascade runs
 *     and no NO ACTION FK (WhatsApp templates/broadcasts/media) can block it.
 *   - B-2: the rows that FIND the footprint (facebook rows keyed by the person's id, and the
 *     connection rows keyed by fb_user_id) are scrubbed LAST. A failure part-way leaves them in
 *     place, so Meta's retry finds and finishes everything; every write is idempotent.
 *   - Completed only when a re-read proves every row in scope is scrubbed (otherwise throws: the
 *     route answers 500 and issues no confirmation code).
 */
export async function deleteMetaUserData(fbUserId: string): Promise<MetaDeletionResult> {
  const fp = await findMetaUserFootprint(fbUserId);
  const now = new Date().toISOString();
  // 1. Dependents first.
  for (const id of fp.dependentAccountIds) await scrubSocialAccount(id, now);
  // 2. Connector token rows (no FK references community_ai_platform_tokens).
  if (fp.connectorTokenIds.length > 0) {
    await writeOrThrow(ownedDbTable('community_ai_platform_tokens').delete().in('id', fp.connectorTokenIds), 'community_ai_platform_tokens(delete)');
  }
  // 3. Anchors last: the facebook rows keyed by the person's id, then the connection rows.
  for (const id of fp.anchorAccountIds) await scrubSocialAccount(id, now);
  for (const id of fp.connectionIds) {
    await writeOrThrow(ownedDbTable('meta_oauth_connections').update({
      fb_user_id: deletedMarker('meta_connection', id), // NOT NULL, unique (company_id, fb_user_id)
      user_access_token: '', // NOT NULL
      token_expires_at: now, // NOT NULL
      granted_scopes: [],
      idempotency_key: deletedMarker('meta_connection_key', id), // NOT NULL, unique
      refresh_error: null,
      connection_state: 'DISCONNECTED',
      last_live_check_status: null,
      updated_at: now,
    }).eq('id', id), 'meta_oauth_connections(scrub)');
  }
  await verifyMetaUserDataDeleted(fbUserId, fp);
  return {
    accounts_scrubbed: fp.socialAccountIds.length,
    connections_scrubbed: fp.connectionIds.length,
    connector_tokens_deleted: fp.connectorTokenIds.length,
  };
}

const TOKEN_COLUMNS_SCRUBBED = ['refresh_token', 'page_access_token', 'ig_user_token', 'threads_token'] as const;

/** Throws unless every row in scope is proven scrubbed and nothing is still keyed by the person's id. */
async function verifyMetaUserDataDeleted(fbUserId: string, fp: Footprint): Promise<void> {
  const fail = () => { throw new MetaUserDataError('deletion verification failed'); };
  const again = await findMetaUserFootprint(fbUserId);
  if (again.anchorAccountIds.length > 0 || again.connectionIds.length > 0) fail();
  if (fp.socialAccountIds.length > 0) {
    const accts = await readOrThrow<Array<Record<string, unknown>>>(
      supabase.from('social_accounts')
        .select('id, is_active, access_token, refresh_token, page_access_token, ig_user_token, threads_token, platform_user_id')
        .in('id', fp.socialAccountIds),
      'social_accounts(verify)');
    if (accts.length !== fp.socialAccountIds.length) fail();
    for (const a of accts) {
      if (a.is_active !== false || (a.access_token ?? '') !== '' || !String(a.platform_user_id ?? '').startsWith('deleted-')) fail();
      for (const c of TOKEN_COLUMNS_SCRUBBED) if (a[c] != null) fail();
    }
  }
  if (fp.connectionIds.length > 0) {
    const conns = await readOrThrow<Array<Record<string, unknown>>>(
      supabase.from('meta_oauth_connections').select('id, fb_user_id, user_access_token').in('id', fp.connectionIds),
      'meta_oauth_connections(verify)');
    // G pass (a) NB-d: every connection row in scope must be READ BACK (an empty or short answer proves nothing).
    if (conns.length !== fp.connectionIds.length) fail();
    for (const c of conns) if ((c.user_access_token ?? '') !== '' || !String(c.fb_user_id ?? '').startsWith('deleted-')) fail();
  }
  if (fp.connectorTokenIds.length > 0) {
    const left = await readOrThrow<Array<{ id: string }>>(
      supabase.from('community_ai_platform_tokens').select('id').in('id', fp.connectorTokenIds),
      'community_ai_platform_tokens(verify)');
    if (left.length > 0) fail();
  }
}

/**
 * Self-verifying confirmation code (no storage, no migration): the deletion runs
 * synchronously BEFORE a code is issued, so any code that verifies was completed.
 * NB-f (G pass a): the code is keyed with the CURRENT Facebook app secret, so rotating that secret invalidates
 * every status link issued before the rotation (they show "not recognised"; the deletions stand).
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
