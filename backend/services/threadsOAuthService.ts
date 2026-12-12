/**
 * Threads OAuth connect flow (TH-01, assigned by CT-38 2026-12-09).
 *
 * WHY: Threads accounts used to be derived from the Instagram/Facebook connect,
 * storing a Facebook token and Facebook scopes on platform='threads' rows. The
 * Threads API only accepts Threads user tokens from the Threads authorization
 * window, so every Threads operation would have failed auth. This is the real
 * flow. (Retiring the FB-token derivation is SOCIAL-3E's change, shipped together.)
 *
 * Provider facts, developers.facebook.com/documentation/threads (read 2026-12-09):
 *   - authorize: https://threads.com/oauth/authorize?client_id=<Threads App ID>&redirect_uri&scope (comma list)&response_type=code&state
 *   - the returned code has "#_" appended, which is not part of the code;
 *   - code -> short-lived token: POST graph.threads.net/oauth/access_token
 *     (client_id, client_secret, code, grant_type=authorization_code, redirect_uri);
 *     user_id comes back as a JSON NUMBER that can lose precision -> read as text;
 *   - short -> long-lived (60 days): GET /access_token?grant_type=th_exchange_token&client_secret&access_token;
 *   - the token response does not list granted scopes: /v1.0/debug_token
 *     (access_token = app token "TH|<app id>|<secret>", input_token = user token)
 *     returns data.scopes / is_valid / user_id / expires_at.
 *
 * Credentials: ONLY a platform_oauth_configs row of platform 'threads' that is
 * enabled (the Threads App ID/secret differ from the Facebook app's). No env
 * fallback. A row that resolves to the facebook config (the current alias in
 * platformOauthConfigService) is refused, never used.
 *
 * Nothing here logs a token, a code or a secret.
 */
import { getPlatformOAuthConfig } from './platformOauthConfigService';
import { summarizeProviderBody } from '../auth/safeErrorLog';

export const THREADS_OAUTH_SCOPES: readonly string[] = [
  'threads_basic',
  'threads_content_publish',
  'threads_read_replies',
  'threads_manage_replies',
];
/** Without these the connection is useless; the callback refuses to save it. */
export const THREADS_REQUIRED_SCOPES: readonly string[] = ['threads_basic'];

export const THREADS_AUTHORIZE_URL = 'https://threads.com/oauth/authorize';
export const THREADS_GRAPH = 'https://graph.threads.net';
const REQUEST_TIMEOUT_MS = 15_000;

export class ThreadsOAuthError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ThreadsOAuthError';
    this.code = code;
  }
}

export type ThreadsAppCredentials = { clientId: string; clientSecret: string };

export type ThreadsCredentialResolution =
  | { ok: true; credentials: ThreadsAppCredentials }
  | { ok: false; code: 'THREADS_APP_NOT_CONFIGURED' | 'THREADS_APP_DISABLED' | 'THREADS_APP_SHARES_FACEBOOK_CONFIG' | 'THREADS_APP_CONFIG_UNREADABLE' };

export async function resolveThreadsAppCredentials(): Promise<ThreadsCredentialResolution> {
  let cfg;
  try {
    cfg = await getPlatformOAuthConfig('threads');
  } catch {
    // CT G NB-2: a config READ failure (social-fix: PlatformOAuthConfigUnreadableError) is
    // "unreadable", never "not configured". Caught generically so this compiles on origin/main,
    // where that class does not exist yet; TH01-SEAMS.md S5.
    return { ok: false, code: 'THREADS_APP_CONFIG_UNREADABLE' };
  }
  if (!cfg) return { ok: false, code: 'THREADS_APP_NOT_CONFIGURED' };
  if (cfg.platform !== 'threads') return { ok: false, code: 'THREADS_APP_SHARES_FACEBOOK_CONFIG' };
  // CT G N-5: a disabled row comes back with blank credentials (B-3), so `enabled` is checked
  // before the credentials: a Super-Admin-disabled Threads app says DISABLED, not NOT_CONFIGURED.
  if (!cfg.enabled) return { ok: false, code: 'THREADS_APP_DISABLED' };
  if (!cfg.client_id || !cfg.client_secret || cfg.client_id.includes('your_')) {
    return { ok: false, code: 'THREADS_APP_NOT_CONFIGURED' };
  }
  return { ok: true, credentials: { clientId: cfg.client_id, clientSecret: cfg.client_secret } };
}

export function buildThreadsAuthorizeUrl(input: { clientId: string; redirectUri: string; state: string }): string {
  const params = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    scope: THREADS_OAUTH_SCOPES.join(','),
    response_type: 'code',
    state: input.state,
  });
  return `${THREADS_AUTHORIZE_URL}?${params.toString()}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

/** OAuth state provider discriminator for this flow (signed; the callback refuses any other). */
export const THREADS_STATE_PROVIDER = 'threads';

/** Strip the "#_" Meta appends to the code (docs), plus surrounding whitespace. */
export function cleanThreadsCode(code: string): string {
  return code.trim().replace(/#_$/, '');
}

/** Read a numeric-or-string id field from RAW JSON text without float precision loss. */
export function idFromRawJson(raw: string, field: string): string | null {
  const m = new RegExp(`"${field}"\\s*:\\s*"?(\\d{1,30})"?`).exec(raw);
  return m ? m[1] : null;
}

/** Remove known secret values (app secret, tokens) from provider-echoed text before it reaches a message. */
function scrub(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('[REDACTED]');
  return out;
}

async function call(url: string, init: RequestInit, step: string, secrets: readonly string[] = []): Promise<{ raw: string; body: any }> {
  let res: Response;
  try {
    // ssrf-ok: fixed Threads hosts only
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (e: any) {
    // CT G NB-6: a transport error message can carry the request URL (query: secret, token).
    const detail = scrub(String(e?.message ?? e), secrets).slice(0, 120);
    throw new ThreadsOAuthError(`THREADS_${step}_UNREACHABLE`, `Threads ${step.toLowerCase()} request failed: ${detail}`);
  }
  const raw = await res.text().catch(() => '');
  let body: any = null;
  try {
    body = raw ? JSON.parse(raw) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const detail = scrub(summarizeProviderBody(scrub(String(body?.error_message ?? body?.error?.message ?? raw), secrets), { max: 160 }), secrets);
    throw new ThreadsOAuthError(`THREADS_${step}_FAILED`, `Threads ${step.toLowerCase()} failed (${res.status})${detail ? `: ${detail}` : ''}`);
  }
  return { raw, body };
}

export async function exchangeThreadsCode(input: { code: string; redirectUri: string; credentials: ThreadsAppCredentials }) {
  const { raw, body } = await call(`${THREADS_GRAPH}/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: input.credentials.clientId,
      client_secret: input.credentials.clientSecret,
      code: cleanThreadsCode(input.code),
      grant_type: 'authorization_code',
      redirect_uri: input.redirectUri,
    }).toString(),
  }, 'CODE_EXCHANGE', [input.credentials.clientSecret, input.code]);
  const accessToken = typeof body?.access_token === 'string' ? body.access_token : '';
  if (!accessToken) throw new ThreadsOAuthError('THREADS_CODE_EXCHANGE_FAILED', 'Threads returned no access token');
  return { shortLivedToken: accessToken, userId: idFromRawJson(raw, 'user_id') };
}

export async function exchangeThreadsLongLivedToken(input: { shortLivedToken: string; credentials: ThreadsAppCredentials; now?: number }) {
  const q = new URLSearchParams({ grant_type: 'th_exchange_token', client_secret: input.credentials.clientSecret, access_token: input.shortLivedToken });
  const { body } = await call(`${THREADS_GRAPH}/access_token?${q}`, { method: 'GET' }, 'LONG_LIVED_EXCHANGE', [input.credentials.clientSecret, input.shortLivedToken]);
  const accessToken = typeof body?.access_token === 'string' ? body.access_token : '';
  const expiresIn = Number(body?.expires_in);
  if (!accessToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new ThreadsOAuthError('THREADS_LONG_LIVED_EXCHANGE_FAILED', 'Threads long-lived token response incomplete');
  }
  return { accessToken, expiresAt: new Date((input.now ?? Date.now()) + expiresIn * 1000).toISOString() };
}

export async function inspectThreadsToken(input: { token: string; credentials: ThreadsAppCredentials }) {
  const q = new URLSearchParams({
    access_token: `TH|${input.credentials.clientId}|${input.credentials.clientSecret}`,
    input_token: input.token,
  });
  const { raw, body } = await call(`${THREADS_GRAPH}/v1.0/debug_token?${q}`, { method: 'GET' }, 'TOKEN_INSPECTION', [input.credentials.clientSecret, input.token]);
  const data = body?.data;
  if (!data || typeof data !== 'object') throw new ThreadsOAuthError('THREADS_TOKEN_INSPECTION_FAILED', 'Threads token inspection returned no data');
  const scopes: string[] | null = Array.isArray(data.scopes)
    ? (data.scopes as unknown[]).filter((s): s is string => typeof s === 'string' && s.length > 0)
    : null;
  return { isValid: data.is_valid === true, scopes, userId: idFromRawJson(raw, 'user_id') };
}

export async function fetchThreadsProfile(token: string) {
  const q = new URLSearchParams({ fields: 'id,username,name,threads_profile_picture_url' });
  const { raw, body } = await call(`${THREADS_GRAPH}/v1.0/me?${q}`, { method: 'GET', headers: { Authorization: `Bearer ${token}` } }, 'PROFILE', [token]);
  const id = idFromRawJson(raw, 'id');
  if (!id) throw new ThreadsOAuthError('THREADS_PROFILE_FAILED', 'Threads profile has no id');
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return { id, username: str(body?.username), name: str(body?.name), avatarUrl: str(body?.threads_profile_picture_url) };
}

export type ThreadsConnection = {
  accessToken: string;
  expiresAt: string;
  threadsUserId: string;
  username: string | null;
  name: string | null;
  avatarUrl: string | null;
  grantedScopes: string[];
};

/**
 * code -> verified long-lived Threads connection. Refuses (ThreadsOAuthError) when:
 * the token is not valid, its granted scopes cannot be read, threads_basic is not
 * granted, or the token's user differs from the profile's.
 */
export async function completeThreadsConnection(input: { code: string; redirectUri: string; credentials: ThreadsAppCredentials }): Promise<ThreadsConnection> {
  const short = await exchangeThreadsCode(input);
  const long = await exchangeThreadsLongLivedToken({ shortLivedToken: short.shortLivedToken, credentials: input.credentials });
  const inspection = await inspectThreadsToken({ token: long.accessToken, credentials: input.credentials });
  if (!inspection.isValid) throw new ThreadsOAuthError('THREADS_TOKEN_INVALID', 'Threads reports the new token as invalid');
  if (!inspection.scopes) throw new ThreadsOAuthError('THREADS_SCOPES_UNREADABLE', 'Could not verify which Threads permissions were granted');
  const missing = THREADS_REQUIRED_SCOPES.filter((s) => !inspection.scopes!.includes(s));
  if (missing.length) throw new ThreadsOAuthError('THREADS_SCOPE_MISSING', `Threads permission not granted: ${missing.join(', ')}`);
  const profile = await fetchThreadsProfile(long.accessToken);
  for (const other of [short.userId, inspection.userId]) {
    if (other && other !== profile.id) throw new ThreadsOAuthError('THREADS_IDENTITY_MISMATCH', 'Threads token and profile name different users');
  }
  return {
    accessToken: long.accessToken,
    expiresAt: long.expiresAt,
    threadsUserId: profile.id,
    username: profile.username,
    name: profile.name,
    avatarUrl: profile.avatarUrl,
    grantedScopes: [...new Set(inspection.scopes)].sort(),
  };
}

/**
 * Upsert the platform='threads' social account for the SESSION user in a company
 * the caller has already verified access to; store the token encrypted and the
 * REAL granted threads_* scopes. Returns the account id.
 */
export async function persistThreadsConnection(input: {
  userId: string;
  companyId: string | null;
  connection: ThreadsConnection;
}): Promise<string> {
  const { supabase } = await import('../db/supabaseClient');
  const { setToken } = await import('../auth/tokenStore');
  const { persistGrantedScopes } = await import('../auth/oauthScopePersistence');
  const c = input.connection;
  // G N2: never reach the gate (or any read/write) without the required Threads scopes - an empty requestedScopes
  // makes the central decision skip its scope check. Before the gate and before any read.
  const missingRequired = THREADS_REQUIRED_SCOPES.filter((s) => !(c.grantedScopes ?? []).includes(s));
  if (missingRequired.length) {
    throw new ThreadsOAuthError('THREADS_SCOPE_MISSING', `Threads permission not granted: ${missingRequired.join(', ')}`);
  }
  // CT G NB-5: a company id that is not a UUID is refused, never silently saved as "no company".
  if (input.companyId !== null && !isUuid(input.companyId)) {
    throw new ThreadsOAuthError('THREADS_INVALID_COMPANY', 'The company for this connection is not valid');
  }
  const companyId = input.companyId;
  // TPIG: THE central integration-agreement gate for this company, BEFORE any read or write of the account or token
  // (the persistence backstop, like dualWriteSocialAccount; the callback also gates before the token exchange).
  // Mode 'off' (default) returns before any read; in 'enforce' a closed decision throws the central refusal.
  // G F1: requestedScopes = the scopes ACTUALLY being established (granted), so an acceptance that does not cover them
  // is refused here even if it changed after the start route's scope check (the callback gate asks no scopes).
  const { assertIntegrationAgreements } = await import('./tpig/integrationGate');
  await assertIntegrationAgreements([{
    organizationId: companyId, providerKey: 'social:threads', entryPoint: 'oauth:threads', requestedScopes: c.grantedScopes,
  }]);
  const now = new Date().toISOString();

  let q = supabase
    .from('social_accounts')
    .select('id')
    .eq('user_id', input.userId)
    .eq('platform', 'threads')
    .eq('platform_user_id', c.threadsUserId);
  q = companyId ? q.eq('company_id', companyId) : q.is('company_id', null);
  const { data: existing, error: readError } = await q.maybeSingle();
  if (readError) throw new ThreadsOAuthError('THREADS_ACCOUNT_SAVE_FAILED', `Could not read the Threads account: ${readError.message}`);

  const fields = {
    account_name: c.name || (c.username ? `@${c.username}` : 'Threads'),
    username: c.username,
    is_active: true,
    token_expires_at: c.expiresAt,
    last_sync_at: now,
    updated_at: now,
  };

  let accountId: string;
  if (existing?.id) {
    accountId = existing.id as string;
    const { error } = await supabase.from('social_accounts').update(fields).eq('id', accountId);
    if (error) throw new ThreadsOAuthError('THREADS_ACCOUNT_SAVE_FAILED', `Could not update the Threads account: ${error.message}`);
  } else {
    const { encryptTokenColumns } = await import('../auth/tokenStore');
    const enc = encryptTokenColumns({ access_token: c.accessToken, expires_at: c.expiresAt, token_type: 'Bearer' });
    const { data, error } = await supabase
      .from('social_accounts')
      .insert({ ...fields, user_id: input.userId, company_id: companyId, platform: 'threads', platform_user_id: c.threadsUserId, access_token: enc.access_token, refresh_token: null })
      .select('id')
      .single();
    if (error || !data?.id) throw new ThreadsOAuthError('THREADS_ACCOUNT_SAVE_FAILED', `Could not create the Threads account: ${error?.message ?? 'no id'}`);
    accountId = data.id as string;
  }
  // Threads has no refresh token: the long-lived token itself is refreshed (th_refresh_token).
  await setToken(accountId, { access_token: c.accessToken, expires_at: c.expiresAt, token_type: 'Bearer' });
  // CT G NB-3: the granted scopes are what every Threads operation checks; if they were not
  // saved the connection is not usable as stated, so the connect fails (the user retries).
  const scopes = await persistGrantedScopes({ socialAccountId: accountId, platform: 'threads', grantedScopes: c.grantedScopes });
  if (!scopes.persisted) {
    // CT G N-4: the row already holds the new token (setToken marks it CONNECTED). Park it as
    // needs-reconnect so it never looks connected with unsaved (or stale) scopes; the next
    // connect upserts the same row. If even that write fails, say so.
    // CT N4-a: a null error is not an answer (a blank 404 or 0 matched rows also give error:null);
    // only exactly one returned row proves the park happened.
    const { data: parked, error: parkError } = await supabase
      .from('social_accounts')
      .update({ is_active: false, connection_state: 'PROVIDER_REAUTH_REQUIRED', last_provider_error: 'threads_scopes_not_saved', updated_at: new Date().toISOString() })
      .eq('id', accountId)
      .select('id');
    const parkProven = !parkError && Array.isArray(parked) && parked.length === 1;
    throw new ThreadsOAuthError(
      'THREADS_ACCOUNT_SAVE_FAILED',
      parkProven
        ? 'Could not save the Threads permissions; the account is marked for reconnection, please connect again'
        : 'Could not save the Threads permissions, and the account could not be marked for reconnection; please connect again',
    );
  }
  return accountId;
}
