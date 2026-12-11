/**
 * Threads privacy callbacks (TH-01, assigned by CT-38 2026-12-09): Deauthorize and
 * Data Deletion for the Threads use case. Design mirrors SOCIAL-3E's Meta
 * metaUserDataService (G-05, social-fix 70bbdfbeb), in a separate file:
 *   - Meta posts a `signed_request` = base64url(HMAC-SHA256(payload, app secret)) "." base64url(JSON);
 *     for the Threads use case the secret is the THREADS app secret (it differs from the
 *     Facebook app's), and payload.user_id is the app-scoped Threads user id.
 *   - Verified in constant time with an issued_at freshness window; fails closed.
 *
 * Privacy callbacks are ALWAYS ON (owner rule 2026-12-09): the Threads app secret is read
 * from the platform_oauth_configs 'threads' row even when that row is DISABLED. Only this
 * file reads it that way; the connect flow (threadsOAuthService) still requires enabled.
 *
 * SCOPE (exactly): social_accounts rows with platform 'threads' and platform_user_id = the
 * Threads user id, and the tokens they hold. Nothing else stores Threads tokens (Threads
 * rows are written only by /api/auth/threads/callback). Comments from other people on the
 * company's posts and the company's published posts are not this person's data.
 *
 * NOTHING is DELETED: social_accounts is referenced by ON DELETE CASCADE foreign keys
 * (scheduled_posts, direct_messages; SOCIAL-3E B-1 finding, CT G review 2026-12-08), so a
 * delete would wipe the company's post history. Rows are SCRUBBED in place, using only
 * columns present on origin/main migrations. Idempotent; a deletion is complete only when
 * a re-read proves it. No Threads id, name or token is logged.
 */
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { supabase } from '../db/supabaseClient';
import { ownedDbTable } from '../db/writeOwner';
import { getPlatformOAuthConfig } from './platformOauthConfigService';

export type ThreadsSignedRequest = { user_id: string; issued_at: number };

/** A signed_request older than this, or more than the skew in the future, is refused (replay window). */
export const SIGNED_REQUEST_MAX_AGE_S = 24 * 60 * 60;
const FUTURE_SKEW_S = 5 * 60;

const b64url = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export function parseThreadsSignedRequest(signedRequest: unknown, appSecret: string | null | undefined, nowMs: number = Date.now()): ThreadsSignedRequest | null {
  if (typeof appSecret !== 'string' || appSecret === '') return null;
  if (typeof signedRequest !== 'string' || signedRequest.length > 8192) return null;
  const parts = signedRequest.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const presented = b64url(parts[0]);
  const expected = createHmac('sha256', appSecret).update(parts[1]).digest();
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
  let payload: any;
  try {
    payload = JSON.parse(b64url(parts[1]).toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || String(payload.algorithm).toUpperCase() !== 'HMAC-SHA256') return null;
  const userId = typeof payload.user_id === 'string' || typeof payload.user_id === 'number' ? String(payload.user_id) : '';
  if (!/^[0-9]{1,32}$/.test(userId)) return null;
  const issuedAt = payload.issued_at;
  if (typeof issuedAt !== 'number' || !Number.isFinite(issuedAt)) return null;
  const nowS = Math.floor(nowMs / 1000);
  if (issuedAt < nowS - SIGNED_REQUEST_MAX_AGE_S || issuedAt > nowS + FUTURE_SKEW_S) return null;
  return { user_id: userId, issued_at: issuedAt };
}

export type PrivacySecret = { ok: true; secret: string } | { ok: false; reason: 'not_configured' | 'lookup_failed' };

/**
 * The config read for the privacy callbacks, with SOCIAL-3E's privacy option
 * (`includeDisabledForPrivacyCallback`, social-fix dc0387c9e). Typed as an assignment, not a
 * cast: the one-argument getPlatformOAuthConfig on origin/main is assignable to it (the option
 * is then ignored and a disabled row still yields no secret), and the social-fix signature
 * matches it. It takes effect only when S5 ships (TH01-SEAMS.md S5: the alias removal, this
 * call and the real-service test ship together).
 */
type PrivacyConfigReader = (
  platform: 'threads',
  opts: { includeDisabledForPrivacyCallback: true },
) => ReturnType<typeof getPlatformOAuthConfig>;
const readThreadsConfigForPrivacy: PrivacyConfigReader = getPlatformOAuthConfig;

/**
 * The Threads app secret for the privacy callbacks: the 'threads' config row, EVEN IF
 * DISABLED (privacy exception). The facebook row (current alias) is not the Threads secret
 * and is refused.
 */
export async function getThreadsAppSecretForPrivacyCallback(): Promise<PrivacySecret> {
  let cfg;
  try {
    cfg = await readThreadsConfigForPrivacy('threads', { includeDisabledForPrivacyCallback: true });
  } catch {
    return { ok: false, reason: 'lookup_failed' };
  }
  if (!cfg || cfg.platform !== 'threads' || !cfg.client_secret) return { ok: false, reason: 'not_configured' };
  return { ok: true, secret: cfg.client_secret };
}

/** Non-reversible, log-safe reference to a Threads user id. */
export function threadsUserRef(threadsUserId: string): string {
  return createHash('sha256').update(`threads-user|${threadsUserId}`).digest('hex').slice(0, 12);
}

export class ThreadsUserDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ThreadsUserDataError';
  }
}

async function findThreadsAccountIds(threadsUserId: string): Promise<string[]> {
  const { data, error } = await supabase
    .from('social_accounts')
    .select('id')
    .eq('platform', 'threads')
    .eq('platform_user_id', threadsUserId);
  if (error) throw new ThreadsUserDataError('social_accounts(threads) read failed');
  return (data ?? []).map((r: { id: string }) => r.id);
}

/** The person removed the app: park their Threads accounts. Idempotent. */
export async function deauthorizeThreadsUser(threadsUserId: string): Promise<{ accounts: number }> {
  const ids = await findThreadsAccountIds(threadsUserId);
  if (ids.length > 0) {
    const { error } = await ownedDbTable('social_accounts').update({
      is_active: false,
      connection_state: 'DISCONNECTED',
      last_provider_error: 'threads_app_deauthorized',
      updated_at: new Date().toISOString(),
    }).in('id', ids);
    if (error) throw new ThreadsUserDataError('social_accounts(deauthorize) write failed');
  }
  return { accounts: ids.length };
}

function deletedMarker(id: string): string {
  return `deleted-${createHash('sha256').update(`deleted|threads_account|${id}`).digest('hex').slice(0, 24)}`;
}

/** Scrub every Threads row of this person in place, then prove it by re-reading. Idempotent. */
export async function deleteThreadsUserData(threadsUserId: string): Promise<{ accounts_scrubbed: number }> {
  const ids = await findThreadsAccountIds(threadsUserId);
  const now = new Date().toISOString();
  for (const id of ids) {
    const { error } = await ownedDbTable('social_accounts').update({
      is_active: false,
      connection_state: 'DISCONNECTED',
      last_provider_error: 'threads_data_deletion_request',
      access_token: '', // NOT NULL: '' = no token
      refresh_token: null,
      token_expires_at: null,
      granted_scopes: [],
      account_name: 'Deleted at user request',
      username: null,
      platform_user_id: deletedMarker(id), // NOT NULL; no longer the person's id
      updated_at: now,
    }).eq('id', id);
    if (error) throw new ThreadsUserDataError('social_accounts(scrub) write failed');
  }
  // Verification: nothing is still keyed by the person's id, and every scrubbed row holds no token.
  if ((await findThreadsAccountIds(threadsUserId)).length > 0) throw new ThreadsUserDataError('deletion verification failed');
  if (ids.length > 0) {
    const { data, error } = await supabase
      .from('social_accounts')
      .select('id, is_active, access_token, refresh_token, platform_user_id')
      .in('id', ids);
    if (error || !data || data.length !== ids.length) throw new ThreadsUserDataError('deletion verification failed');
    for (const r of data as Array<Record<string, unknown>>) {
      if (r.is_active !== false || (r.access_token ?? '') !== '' || r.refresh_token != null || !String(r.platform_user_id ?? '').startsWith('deleted-')) {
        throw new ThreadsUserDataError('deletion verification failed');
      }
    }
  }
  return { accounts_scrubbed: ids.length };
}

/** Self-verifying confirmation code (no storage): issued only AFTER a verified deletion. */
export function issueThreadsDeletionCode(appSecret: string, now: number = Date.now()): string {
  const ts = now.toString(36);
  const mac = createHmac('sha256', appSecret).update(`threads-deletion|${ts}`).digest('hex').slice(0, 20);
  return `${ts}-${mac}`;
}

export function verifyThreadsDeletionCode(code: unknown, appSecret: string | null | undefined): boolean {
  if (typeof appSecret !== 'string' || appSecret === '' || typeof code !== 'string') return false;
  const m = /^([0-9a-z]{1,12})-([0-9a-f]{20})$/.exec(code);
  if (!m) return false;
  const expected = createHmac('sha256', appSecret).update(`threads-deletion|${m[1]}`).digest('hex').slice(0, 20);
  return timingSafeEqual(Buffer.from(m[2]), Buffer.from(expected));
}
