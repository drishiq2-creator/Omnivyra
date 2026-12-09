import { ownedDbTable } from '../db/writeOwner';
/**
 * Platform Token Service
 *
 * After the consolidation: `social_accounts` is the SINGLE source of truth for
 * OAuth tokens. `community_ai_platform_tokens` stores ONLY metadata
 * (tenant_id, organization_id, connected_by_user_id, platform, scopes,
 * timestamps) so we can answer "did this org connect platform X via the
 * community-AI flow, and who clicked the button?" without the dual-table
 * drift that previously corrupted X refresh_tokens.
 *
 * All token reads in this module fan out to `tokenStore.getToken(socialAccountId)`
 * after resolving (organization_id, platform) → social_accounts.id. Refresh
 * is handled in tokenStore/tokenRefresh; this module no longer mints,
 * rotates, or persists access tokens.
 */

import { supabase } from '../db/supabaseClient';
import { isTokenExpiringSoon, type TokenObject } from '../auth/tokenStore';
import { decryptWithKeyRing } from '../auth/encryptionKeyRing';
import { refreshPlatformToken } from '../auth/tokenRefresh';
import { PlatformOAuthConfigUnreadableError } from './platformOauthConfigService';

/**
 * G pass (a) round 3 B-2: the token is EXPIRED and could not be refreshed because the app's OAuth config could not be
 * read. Says nothing about the account: callers DEFER (release, retry later), never "not connected" / failed /
 * browser fallback.
 */
export class TokenTemporarilyUnavailableError extends Error {
  readonly code = 'TOKEN_TEMPORARILY_UNAVAILABLE';
  /** Round 4 NB-e: the message names the actual cause. */
  constructor(platform: string, cause: 'oauth_config_unreadable' | 'refresh_state_unknown' = 'oauth_config_unreadable') {
    super(`${platform} token expired and could not be refreshed (${cause === 'refresh_state_unknown' ? 'refresh state unknown' : 'OAuth config unreadable'})`);
    this.name = 'TokenTemporarilyUnavailableError';
  }
}

/**
 * G pass (a) round 4 BL-1: a READ in the token path failed (user_company_roles / social_accounts read error, a
 * token that does not decrypt, an unreadable TPIG agreement). It is NOT "no token": callers DEFER. Only a real empty
 * read (no member, no account, no stored access token) answers null = not connected.
 */
export class TokenStoreReadError extends Error {
  readonly code = 'TOKEN_STORE_UNREADABLE';
  constructor(readonly what: 'members' | 'accounts' | 'token_row' | 'token_decrypt' | 'tpig_agreement') {
    super(`token path read failed: ${what}`);
    this.name = 'TokenStoreReadError';
  }
}

export { isTransientTokenPathError } from './tokenPathErrors';

/**
 * Round 4 BL-1: this module's own token read (tokenStore.getToken is shared and answers null on a read OR decrypt
 * failure). null ONLY for no row / no stored access token; a read error or a decrypt failure THROWS.
 */
/**
 * G pass (a) round 5 BL-1 residual: postgrest-js answers a blank 404 as {status 204, data null, error null} (and a 404
 * with an array body as {status 200, data []}). Neither is "no row" / "no member". Local copies of the Assignment A
 * okMaybeSingle / okList pattern (the branches have not merged): a single-row read is absent ONLY for status 200 +
 * data null; a list read is a list ONLY for status 200 + an array. Anything else throws TokenStoreReadError.
 */
// Known residual (round 6 NB-5 / NB-6): postgrest-js turns a 404 WITH a JSON-array body into {status 200, data []},
// which cannot be told apart from a real empty list (a list read then answers "none"; a single-row read still throws
// on the array), and a 200 with an empty body only comes from a misbehaving server. Both are accepted as-is here.
type TokenReadAnswer = { data: unknown; error: unknown; status?: number };
function okSingleRow(answer: TokenReadAnswer, what: TokenStoreReadError['what']): Record<string, any> | null {
  if (answer.error || answer.status !== 200 || Array.isArray(answer.data)) throw new TokenStoreReadError(what);
  return (answer.data ?? null) as Record<string, any> | null;
}
function okRows(answer: TokenReadAnswer, what: TokenStoreReadError['what']): Array<Record<string, any>> {
  if (answer.error || answer.status !== 200 || !Array.isArray(answer.data)) throw new TokenStoreReadError(what);
  return answer.data as Array<Record<string, any>>;
}

async function readConnectorToken(accountId: string): Promise<TokenObject | null> {
  const answer = await ownedDbTable('social_accounts')
    .select('access_token, refresh_token, token_expires_at, is_active')
    .eq('id', accountId)
    .maybeSingle();
  const data = okSingleRow(answer as TokenReadAnswer, 'token_row');
  if (!data || !data.access_token) return null;
  try {
    return {
      access_token: decryptWithKeyRing(data.access_token),
      refresh_token: data.refresh_token ? decryptWithKeyRing(data.refresh_token) : undefined,
      expires_at: data.token_expires_at || undefined,
      token_type: 'Bearer',
      is_active: data.is_active !== false,
    };
  } catch {
    throw new TokenStoreReadError('token_decrypt');
  }
}
import { normalizePlatform } from '../constants/platforms';
import { communityProviderKey, integrationUseDecision } from './tpig/integrationGate';

type TokenInput = {
  /** Accepted for back-compat with OAuth callbacks but no longer persisted
   *  in this table. The canonical store is social_accounts via setToken. */
  access_token?: string;
  refresh_token?: string | null;
  expires_at?: string | null;
  /** Owner of the connection — drives community-AI disconnect authority. */
  connected_by_user_id?: string | null;
  /** OAuth scopes granted, if the callback knows them. Stored verbatim. */
  scopes?: string[] | null;
};

const PLATFORM_ALIASES: Record<string, string[]> = {
  x: ['x', 'twitter'],
  twitter: ['twitter', 'x'],
};

/**
 * Resolve the canonical social_accounts row id for an (organization, platform)
 * pair. Returns the most recently updated active row (handles legacy
 * duplicates). Used by every token-read entry point in this module.
 */
async function resolveSocialAccountIdForOrg(
  organizationId: string,
  platform: string,
): Promise<string | null> {
  const platformsToMatch = PLATFORM_ALIASES[platform] ?? [platform];

  const rolesAnswer = await ownedDbTable('user_company_roles')
    .select('user_id')
    .eq('company_id', organizationId)
    .eq('status', 'active');
  // Round 4 BL-1 / round 5: a failed read (error, a blank-404 204, a non-list) is not "no member" / "no account".
  const roleRows = okRows(rolesAnswer as TokenReadAnswer, 'members');
  const userIds = roleRows.map((r) => r.user_id as string).filter(Boolean);
  if (userIds.length === 0) return null;

  const rowsAnswer = await ownedDbTable('social_accounts')
    .select('id')
    .in('user_id', userIds)
    .eq('is_active', true)
    .in('platform', platformsToMatch)
    .or(`company_id.eq.${organizationId},company_id.is.null`)
    .order('updated_at', { ascending: false })
    .limit(1);
  const rows = okRows(rowsAnswer as TokenReadAnswer, 'accounts');

  return rows[0]?.id ?? null;
}

/**
 * Persist or update connector metadata for an organization+platform.
 *
 * IMPORTANT: this function NO LONGER stores access_token / refresh_token /
 * expires_at. Those columns have been dropped from community_ai_platform_tokens
 * and tokens live exclusively in social_accounts (written by tokenStore.setToken
 * during the OAuth callback). Token fields on the input are accepted for
 * back-compat with existing callers but ignored.
 */
export const saveToken = async (
  tenant_id: string,
  organization_id: string,
  platform: string,
  tokenData: TokenInput,
) => {
  const normalized = normalizePlatform(platform);
  const payload: Record<string, unknown> = {
    tenant_id,
    organization_id,
    platform: normalized,
    updated_at: new Date().toISOString(),
  };
  if (tokenData.connected_by_user_id != null) {
    payload.connected_by_user_id = tokenData.connected_by_user_id;
  }
  if (tokenData.scopes != null) {
    payload.scopes = tokenData.scopes;
  }

  const { data: existing, error: lookupError } = await ownedDbTable('community_ai_platform_tokens')
    .select('id')
    .eq('tenant_id', tenant_id)
    .eq('organization_id', organization_id)
    .eq('platform', normalized)
    .limit(1);

  if (lookupError) {
    throw new Error(`Failed to lookup connector metadata: ${lookupError.message}`);
  }

  if (existing && existing.length > 0) {
    const { data, error } = await ownedDbTable('community_ai_platform_tokens')
      .update(payload)
      .eq('id', existing[0].id)
      .eq('tenant_id', tenant_id)
      .eq('organization_id', organization_id)
      .select('*')
      .limit(1);
    if (error) {
      throw new Error(`Failed to update connector metadata: ${error.message}`);
    }
    return data?.[0] || null;
  }

  const { data, error } = await ownedDbTable('community_ai_platform_tokens')
    .insert({ ...payload, created_at: new Date().toISOString() })
    .select('*')
    .limit(1);
  if (error) {
    throw new Error(`Failed to insert connector metadata: ${error.message}`);
  }
  return data?.[0] || null;
};

/**
 * Read tokens for an (org, platform) connection. Sources tokens from
 * social_accounts via tokenStore; refreshes in-flight if near expiry. Returns
 * the same shape callers expected from the old dual-table getToken so this
 * change is transparent to communityAiActionExecutor / communityAiScheduler
 * etc.
 */
export const getToken = async (
  tenant_id: string,
  organization_id: string,
  platform: string,
) => {
  const normalized = normalizePlatform(platform);

  // TPIG (Phase B, WS-C) USE gate for every Community-AI connector USE (action executor, scheduler, Reddit listening):
  // the connector agreement for the organization (community:<platform>, Meta platforms -> community:meta) must be in
  // force (THE central gate). A refusal answers "no token" (callers' existing not-connected path), reason logged.
  // Mode 'off' (default): reads nothing.
  const tpigUse = await integrationUseDecision({ organizationId: organization_id, providerKey: communityProviderKey(normalized) ?? '' });
  if (tpigUse.use === false) {
    console.warn('[platformTokenService] connector token withheld', { platform: normalized, reason: tpigUse.reason });
    // Round 4 BL-1: an UNREADABLE agreement is not a refusal (callers defer); a refusal stays "no token".
    if (tpigUse.code === 'TPIG_AGREEMENT_UNREADABLE') throw new TokenStoreReadError('tpig_agreement');
    return null;
  }

  const accountId = await resolveSocialAccountIdForOrg(organization_id, normalized);
  if (!accountId) return null;

  let tokenObj = await readConnectorToken(accountId);
  if (!tokenObj?.access_token) return null;

  if (isTokenExpiringSoon(tokenObj, 5)) {
    let refreshed: Awaited<ReturnType<typeof refreshPlatformToken>> = null;
    try {
      refreshed = await refreshPlatformToken(normalized, accountId, tokenObj);
    } catch (err) {
      // G pass (a) round 3 B-2: since round 2 the refresh rethrows an unreadable OAuth config (it never parks). Here
      // that must not become "not connected": a still-unexpired token is used as before (the parent behaviour); an
      // EXPIRED one is temporarily unavailable (callers defer). Any other error propagates (callers defer on a throw).
      // Round 3 N2: an X refresh whose state is unknown (RefreshStateUnknownError) is treated the same way.
      const stateUnknown = (err as { name?: unknown } | null)?.name === 'RefreshStateUnknownError';
      if (!(err instanceof PlatformOAuthConfigUnreadableError) && !stateUnknown) throw err;
      const cause = stateUnknown ? 'refresh_state_unknown' : 'oauth_config_unreadable';
      const expiresMs = tokenObj.expires_at ? Date.parse(String(tokenObj.expires_at)) : NaN;
      if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) throw new TokenTemporarilyUnavailableError(normalized, cause);
      // Round 4 NB-e: the log names the actual cause.
      console.warn('[platformTokenService] refresh skipped; using the unexpired token', { platform: normalized, cause });
    }
    if (refreshed?.access_token) {
      tokenObj = refreshed;
    }
  }

  return {
    access_token: tokenObj.access_token,
    refresh_token: tokenObj.refresh_token ?? null,
    expires_at: tokenObj.expires_at ?? null,
    tenant_id,
    organization_id,
    platform: normalized,
    /** The social account that owns this token (G (c) N-4). */
    social_account_id: accountId,
  };
};

/**
 * List platforms an org has connected. Sources from social_accounts only —
 * the connector metadata table no longer holds tokens, so an authoritative
 * "connected" check has to look where the tokens actually live.
 */
export async function getPlatformsWithTokensForOrg(
  organization_id: string,
): Promise<string[]> {
  const userIds = await activeOrgUserIds(organization_id);
  if (userIds.length === 0) return [];

  const { data: saRows, error } = await ownedDbTable('social_accounts')
    .select('platform')
    .in('user_id', userIds)
    .eq('is_active', true)
    .or(`company_id.eq.${organization_id},company_id.is.null`)
    .not('access_token', 'is', null);
  // UAT-001: a failed read is not "no platforms connected" - throw so callers answer an error, not an empty list.
  if (error) throw new Error(`social_accounts read failed: ${error.message}`);
  return platformSet(saRows);
}

/**
 * List platforms that have an active social_accounts row for users in the org.
 * This intentionally does not require access_token to be present: Company Admin
 * can surface browser-extension or cookie/session backed platforms that do not
 * have a first-party API token available to the engagement center.
 */
export async function getPlatformsWithActiveSocialAccountsForOrg(
  organization_id: string,
): Promise<string[]> {
  const userIds = await activeOrgUserIds(organization_id);
  if (userIds.length === 0) return [];

  const { data: saRows, error } = await ownedDbTable('social_accounts')
    .select('platform')
    .in('user_id', userIds)
    .eq('is_active', true)
    .or(`company_id.eq.${organization_id},company_id.is.null`)
    .not('platform_user_id', 'like', 'planning_%');
  if (error) throw new Error(`social_accounts read failed: ${error.message}`);
  return platformSet(saRows);
}

/** connection_state values that mean the provider has rejected the stored credential: only a user reconnect fixes them. */
export const RECONNECT_REQUIRED_STATES: readonly string[] = ['PROVIDER_REAUTH_REQUIRED', 'TOKEN_EXPIRED'];

export type ReconnectReason = 'parked' | 'provider_reauth';

/**
 * GAP-ENG-01 (CT, 2026-12-09): the reconnect signal, per platform, for an org.
 * A platform NEEDS RECONNECT when no account on it is healthy AND at least one account is either
 *   - 'parked':          is_active=false with the credential still stored (UAT-001, below), or
 *   - 'provider_reauth': is_active=true but connection_state in RECONNECT_REQUIRED_STATES.
 * The second case is what production Facebook/Instagram look like (is_active=true +
 * PROVIDER_REAUTH_REQUIRED): before, they counted as "connected" and were never flagged.
 * A platform where another org user still has a healthy account is not flagged.
 */
export async function getReconnectHealthForOrg(
  organization_id: string,
): Promise<{ needsReconnect: Record<string, ReconnectReason>; healthyPlatforms: string[] }> {
  const userIds = await activeOrgUserIds(organization_id);
  if (userIds.length === 0) return { needsReconnect: {}, healthyPlatforms: [] };

  const [active, parked] = await Promise.all([
    ownedDbTable('social_accounts')
      .select('platform, connection_state')
      .in('user_id', userIds)
      .eq('is_active', true)
      .or(`company_id.eq.${organization_id},company_id.is.null`)
      .not('platform_user_id', 'like', 'planning_%'),
    ownedDbTable('social_accounts')
      .select('platform')
      .in('user_id', userIds)
      .eq('is_active', false)
      .or(`company_id.eq.${organization_id},company_id.is.null`)
      .not('access_token', 'is', null)
      .not('platform_user_id', 'like', 'planning_%')
      // G pass (a) NB-b: a row scrubbed by a Meta data-deletion request keeps access_token '' (not null) and is a
      // deletion record, never "needs reconnect".
      .not('platform_user_id', 'like', 'deleted-%'),
  ]);
  if (active.error) throw new Error(`social_accounts read failed: ${active.error.message}`);
  if (parked.error) throw new Error(`social_accounts read failed: ${parked.error.message}`);

  const healthy = new Set<string>();
  const reauth = new Set<string>();
  for (const r of (active.data ?? []) as Array<{ platform?: string | null; connection_state?: string | null }>) {
    if (!r.platform) continue;
    const p = normalizePlatform(r.platform);
    if (RECONNECT_REQUIRED_STATES.includes(String(r.connection_state ?? ''))) reauth.add(p);
    else healthy.add(p);
  }
  const needsReconnect: Record<string, ReconnectReason> = {};
  for (const p of platformSet(parked.data)) if (!healthy.has(p)) needsReconnect[p] = 'parked';
  for (const p of reauth) if (!healthy.has(p)) needsReconnect[p] = 'provider_reauth';
  return { needsReconnect, healthyPlatforms: Array.from(healthy).sort() };
}

/**
 * UAT-001: platforms whose account was PARKED for reconnection - markSocialAccountNeedsReauth sets is_active=false
 * and keeps the stored credential, whereas a user disconnect (DELETE /api/accounts/[platform]) also clears
 * access_token. So "inactive + credential still stored" is exactly "needs reconnect", never "user disconnected".
 * Callers subtract the active platforms (another user of the org may still have that platform connected).
 */
export async function getPlatformsNeedingReconnectForOrg(
  organization_id: string,
): Promise<string[]> {
  // GAP-ENG-01: same predicate as getReconnectHealthForOrg (parked OR active-but-reauth, no healthy account).
  const { needsReconnect } = await getReconnectHealthForOrg(organization_id);
  return Object.keys(needsReconnect).sort();
}

async function activeOrgUserIds(organization_id: string): Promise<string[]> {
  const { data: roleRows, error } = await ownedDbTable('user_company_roles')
    .select('user_id')
    .eq('company_id', organization_id)
    .eq('status', 'active');
  if (error) throw new Error(`user_company_roles read failed: ${error.message}`);
  return (roleRows ?? []).map((r: { user_id: string }) => r.user_id).filter(Boolean);
}

function platformSet(rows: Array<{ platform?: string | null }> | null): string[] {
  const platforms = new Set<string>();
  for (const r of rows ?? []) {
    if (r.platform) platforms.add(normalizePlatform(r.platform));
  }
  return Array.from(platforms).sort();
}

/**
 * Owner-based disconnect authority — preserved as metadata column on
 * community_ai_platform_tokens.
 */
export async function getConnectorConnectedByUserId(
  tenant_id: string,
  organization_id: string,
  platform: string,
): Promise<string | null> {
  const normalized = normalizePlatform(platform);
  const { data, error } = await ownedDbTable('community_ai_platform_tokens')
    .select('connected_by_user_id')
    .eq('tenant_id', tenant_id)
    .eq('organization_id', organization_id)
    .eq('platform', normalized)
    .maybeSingle();
  if (error || !data) return null;
  return (data as { connected_by_user_id?: string | null }).connected_by_user_id ?? null;
}

/**
 * Disconnect a community-AI connector. Tokens themselves live in
 * social_accounts and are revoked through the standard social-platforms
 * disconnect flow; here we delete the metadata row that records "this org
 * connected this platform via the community-AI flow."
 */
export const revokeToken = async (
  tenant_id: string,
  organization_id: string,
  platform: string,
) => {
  const normalized = normalizePlatform(platform);
  const { data, error } = await ownedDbTable('community_ai_platform_tokens')
    .delete()
    .eq('tenant_id', tenant_id)
    .eq('organization_id', organization_id)
    .eq('platform', normalized)
    .select('*')
    .limit(1);
  if (error) {
    throw new Error(`Failed to delete connector metadata: ${error.message}`);
  }
  return data?.[0] || null;
};
