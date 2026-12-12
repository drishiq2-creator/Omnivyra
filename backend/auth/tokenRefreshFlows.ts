/** Part 2/2 of tokenRefresh.ts — verbatim split (barrel preserved; importers unchanged). */
import { ownedDbTable } from '../db/writeOwner';
/**
 * Token Refresh Service
 * 
 * Handles OAuth token refresh for all social media platforms.
 * 
 * Each platform has different refresh token endpoints and requirements.
 * This service provides platform-specific refresh implementations.
 * 
 * Environment Variables (required for each platform):
 * - LINKEDIN_CLIENT_ID, LINKEDIN_CLIENT_SECRET
 * - TWITTER_CLIENT_ID, TWITTER_CLIENT_SECRET
 * - FACEBOOK_APP_ID, FACEBOOK_APP_SECRET
 * - YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET
 * - INSTAGRAM_APP_ID, INSTAGRAM_APP_SECRET (uses Facebook)
 */

import axios from 'axios';
import { OAUTH_REFRESH_TIMEOUT_MS, noteRefreshFailure, runWithRefreshNote, REFRESH_TIMEOUT_ERROR } from './oauthRefreshTimeout';
import { getToken, setToken, markSocialAccountNeedsReauth, TokenObject } from './tokenStore';
import { supabase } from '../db/supabaseClient';
import { config } from '@/config';
import { getOAuthCredentialsForPlatform } from './oauthCredentialResolver';
import { PlatformOAuthConfigUnreadableError } from '../services/platformOauthConfigService';
import { withRefreshLock } from './refreshLock';
import { buildXRefreshLockKey } from './refreshAccountResolver';
// SEC91-B6: never log raw AxiosErrors / provider bodies (they carry client secrets / tokens).
import { describeProviderError } from './safeErrorLog';

import { refreshLinkedInToken, refreshTwitterTokenIfNeeded, refreshTwitterToken, refreshFacebookToken, refreshInstagramToken, refreshYouTubeToken, refreshThreadsToken, RefreshStateUnknownError } from './tokenRefreshCore';
import { recordRefreshOutcome, redactCredentials, type RefreshOutcomeStatus } from './tokenRefreshCore';

export async function refreshSpotifyToken(
  socialAccountId: string,
  currentToken: TokenObject
): Promise<TokenObject | null> {
  if (!currentToken.refresh_token) {
    console.error('❌ No refresh token available for Spotify account:', socialAccountId);
    return null;
  }

  // Resolve via the same single source of truth used by the foreground OAuth
  // callbacks: DB-stored platform_oauth_configs first, then env fallback.
  // Reading process.env directly here would silently skip credentials added
  // via the Super Admin UI, leaving the cron refresh job returning null.
  const credentials = await getOAuthCredentialsForPlatform('spotify');
  const clientId = credentials?.client_id;
  const clientSecret = credentials?.client_secret;

  if (!clientId || !clientSecret) {
    console.error('❌ Spotify credentials not configured');
    return null;
  }

  try {
    const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const response = await axios.post(
      'https://accounts.spotify.com/api/token',
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: currentToken.refresh_token,
      }),
      {
        timeout: OAUTH_REFRESH_TIMEOUT_MS,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${credentials}`,
        },
      }
    );

    if (!response.data.access_token) {
      console.error('❌ Spotify refresh: No access token in response');
      return null;
    }

    const expiresIn = response.data.expires_in || 3600; // Default 1 hour
    const newToken: TokenObject = {
      access_token: response.data.access_token,
      refresh_token: response.data.refresh_token || currentToken.refresh_token,
      expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
      token_type: response.data.token_type || 'Bearer',
    };

    await setToken(socialAccountId, newToken);

    console.log('✅ Spotify token refreshed successfully');
    return newToken;
  } catch (error: any) {
    noteRefreshFailure(socialAccountId, error); // D2: a timeout never counts toward the reauth ceiling
    const errorDetails = describeProviderError(error, { secrets: [currentToken.refresh_token, currentToken.access_token] });
    console.error('❌ Spotify token refresh error:', errorDetails);
    return null;
  }
}

/**
 * Refresh token for TikTok
 * 
 * TikTok OAuth 2.0 refresh token flow
 */
export async function refreshTikTokToken(
  socialAccountId: string,
  currentToken: TokenObject
): Promise<TokenObject | null> {
  if (!currentToken.refresh_token) {
    console.error('❌ No refresh token available for TikTok account:', socialAccountId);
    return null;
  }

  // Resolve via the same single source of truth used by the foreground OAuth
  // callbacks (DB-stored platform_oauth_configs → env fallback). Direct
  // process.env reads here would silently skip Super-Admin-configured
  // credentials and let tokens drift to expiry.
  const credentials = await getOAuthCredentialsForPlatform('tiktok');
  const clientKey = credentials?.client_id;
  const clientSecret = credentials?.client_secret;

  if (!clientKey || !clientSecret) {
    console.error('❌ TikTok credentials not configured');
    return null;
  }

  try {
    const response = await axios.post(
      'https://open.tiktokapis.com/v2/oauth/token/',
      new URLSearchParams({
        client_key: clientKey,
        client_secret: clientSecret,
        grant_type: 'refresh_token',
        refresh_token: currentToken.refresh_token,
      }),
      {
        timeout: OAUTH_REFRESH_TIMEOUT_MS,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      }
    );

    if (!response.data.data?.access_token) {
      console.error('❌ TikTok refresh: No access token in response');
      return null;
    }

    const tokenData = response.data.data;
    const expiresIn = tokenData.expires_in || 7200; // Default 2 hours
    const newToken: TokenObject = {
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token || currentToken.refresh_token,
      expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
      token_type: tokenData.token_type || 'Bearer',
    };

    await setToken(socialAccountId, newToken);

    console.log('✅ TikTok token refreshed successfully');
    return newToken;
  } catch (error: any) {
    noteRefreshFailure(socialAccountId, error); // D2: a timeout never counts toward the reauth ceiling
    const errorDetails = describeProviderError(error, { secrets: [currentToken.refresh_token, currentToken.access_token] });
    console.error('❌ TikTok token refresh error:', errorDetails);
    
    if (error.response?.status === 400 || error.response?.status === 401) {
      console.error('⚠️ Refresh token may be invalid or expired - user needs to reconnect');
    }
    
    return null;
  }
}

/**
 * Refresh token for Reddit
 *
 * Reddit OAuth2: POST to /api/v1/access_token with grant_type=refresh_token.
 * Uses Basic auth (client_id:client_secret). Reddit may not return new refresh_token.
 */
export async function refreshRedditToken(
  socialAccountId: string,
  currentToken: TokenObject
): Promise<TokenObject | null> {
  if (!currentToken.refresh_token) {
    console.error('❌ No refresh token available for Reddit account:', socialAccountId);
    return null;
  }

  // Resolve via the same single source of truth used by the foreground OAuth
  // callbacks (DB-stored platform_oauth_configs → env fallback).
  const credentials = await getOAuthCredentialsForPlatform('reddit');
  const clientId = credentials?.client_id;
  const clientSecret = credentials?.client_secret;

  if (!clientId || !clientSecret) {
    console.error('❌ Reddit credentials not configured');
    return null;
  }

  try {
    const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const response = await axios.post(
      'https://www.reddit.com/api/v1/access_token',
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: currentToken.refresh_token,
      }),
      {
        timeout: OAUTH_REFRESH_TIMEOUT_MS,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${credentials}`,
          'User-Agent': 'virality/1.0',
        },
      }
    );

    if (!response.data.access_token) {
      console.error('❌ Reddit refresh: No access token in response');
      return null;
    }

    const expiresIn = response.data.expires_in || 3600; // Default 1 hour
    const newToken: TokenObject = {
      access_token: response.data.access_token,
      refresh_token: response.data.refresh_token || currentToken.refresh_token,
      expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
      token_type: response.data.token_type || 'Bearer',
    };

    await setToken(socialAccountId, newToken);

    console.log('✅ Reddit token refreshed successfully');
    return newToken;
  } catch (error: any) {
    noteRefreshFailure(socialAccountId, error); // D2: a timeout never counts toward the reauth ceiling
    const errorDetails = describeProviderError(error, { secrets: [currentToken.refresh_token, currentToken.access_token] });
    console.error('❌ Reddit token refresh error:', errorDetails);

    if (error.response?.status === 400 || error.response?.status === 401) {
      console.error('⚠️ Refresh token may be invalid or expired - user needs to reconnect');
    }

    return null;
  }
}

/**
 * Refresh token for Pinterest
 * 
 * Pinterest OAuth 2.0 refresh token flow
 */
export async function refreshPinterestToken(
  socialAccountId: string,
  currentToken: TokenObject
): Promise<TokenObject | null> {
  if (!currentToken.refresh_token) {
    console.error('❌ No refresh token available for Pinterest account:', socialAccountId);
    return null;
  }

  // Resolve via the same single source of truth used by the foreground OAuth
  // callbacks (DB-stored platform_oauth_configs → env fallback). The resolver
  // maps 'pinterest' → PINTEREST_APP_ID/PINTEREST_APP_SECRET internally.
  const credentials = await getOAuthCredentialsForPlatform('pinterest');
  const appId = credentials?.client_id;
  const appSecret = credentials?.client_secret;

  if (!appId || !appSecret) {
    console.error('❌ Pinterest credentials not configured');
    return null;
  }

  try {
    const credentials = Buffer.from(`${appId}:${appSecret}`).toString('base64');

    const response = await axios.post(
      'https://api.pinterest.com/v5/oauth/token',
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: currentToken.refresh_token,
      }),
      {
        timeout: OAUTH_REFRESH_TIMEOUT_MS,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${credentials}`,
        },
      }
    );

    if (!response.data.access_token) {
      console.error('❌ Pinterest refresh: No access token in response');
      return null;
    }

    const expiresIn = response.data.expires_in || 2592000; // Default 30 days
    const newToken: TokenObject = {
      access_token: response.data.access_token,
      refresh_token: response.data.refresh_token || currentToken.refresh_token,
      expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
      token_type: response.data.token_type || 'Bearer',
    };

    await setToken(socialAccountId, newToken);

    console.log('✅ Pinterest token refreshed successfully');
    return newToken;
  } catch (error: any) {
    noteRefreshFailure(socialAccountId, error); // D2: a timeout never counts toward the reauth ceiling
    const errorDetails = describeProviderError(error, { secrets: [currentToken.refresh_token, currentToken.access_token] });
    console.error('❌ Pinterest token refresh error:', errorDetails);
    
    if (error.response?.status === 400 || error.response?.status === 401) {
      console.error('⚠️ Refresh token may be invalid or expired - user needs to reconnect');
    }
    
    return null;
  }
}

/**
 * Generic token refresh function that routes to platform-specific implementation
 */
/**
 * Platforms that actually implement a refresh, and how. X is deliberately
 * absent: refreshTwitterToken delegates to refreshTwitterTokenIfNeeded, which
 * records its own outcome under the refresh lock, so routing it through the
 * wrapper below would double-write the same lifecycle row.
 */
/**
 * Telemetry is ADDITIVE: recording an outcome must never be able to fail a
 * refresh. The recorder already swallows its own database errors, but the call
 * itself sits in the refresh hot path, so it is wrapped here too — a missing or
 * broken recorder degrades to "no telemetry", never to "the token did not
 * refresh".
 */
async function safeRecord(
  accountId: string,
  status: RefreshOutcomeStatus,
  error: string | null,
): Promise<void> {
  try {
    await recordRefreshOutcome(accountId, status, error);
  } catch (err) {
    console.warn('[tokenRefresh] refresh telemetry failed (non-fatal):', (err as Error)?.message);
  }
}

const PLATFORM_REFRESHERS: Record<string, (id: string, t: TokenObject) => Promise<TokenObject | null>> = {
  linkedin: refreshLinkedInToken,
  facebook: refreshFacebookToken,
  instagram: refreshInstagramToken,
  threads: refreshThreadsToken, // TH-01: Threads tokens refresh via th_refresh_token, never fb_exchange_token
  youtube: refreshYouTubeToken,
  tiktok: refreshTikTokToken,
  spotify: refreshSpotifyToken,
  pinterest: refreshPinterestToken,
  reddit: refreshRedditToken,
};

/**
 * Generic token refresh function that routes to platform-specific implementation.
 *
 * This is also THE shared lifecycle-telemetry boundary. Before, only X recorded
 * refresh bookkeeping — its recorder was called from inside
 * refreshTwitterTokenIfNeeded, and every other platform's refresher simply
 * returned a token or null and wrote nothing. YouTube showed the consequence:
 * its token demonstrably rotated in production while
 * last_refresh_attempt_at / last_successful_refresh_at stayed null, so a
 * healthy platform was indistinguishable from one that had never been tried.
 *
 * Recording here rather than in nine refreshers keeps ONE mechanism: every
 * platform in PLATFORM_REFRESHERS inherits identical bookkeeping, and no
 * platform-specific recorder exists.
 */
export async function refreshPlatformToken(
  platform: string,
  socialAccountId: string,
  currentToken: TokenObject
): Promise<TokenObject | null> {
  const platformLower = platform.toLowerCase();

  console.log(`🔄 Attempting to refresh ${platformLower} token for account ${socialAccountId}`);

  // X records its own outcome inside the refresh lock — delegate untouched.
  if (platformLower === 'twitter' || platformLower === 'x') {
    return refreshTwitterToken(socialAccountId, currentToken);
  }

  const refresher = PLATFORM_REFRESHERS[platformLower];
  if (!refresher) {
    // No refresh capability for this platform (e.g. whatsapp, blog). Nothing was
    // attempted, so nothing is recorded — an unrefreshable account must not
    // accumulate attempt history it never had.
    console.warn(`⚠️ Token refresh not implemented for platform: ${platform}`);
    return null;
  }

  // No refresh token is NOT a failure: there is nothing to rotate, and the
  // account may be perfectly healthy (LinkedIn and Facebook long-lived tokens
  // carry none). Recorded as a skip so it can never park the account.
  if (!currentToken.refresh_token && platformLower !== 'threads') { // TH-01: Threads has none; its access token IS refreshed
    await safeRecord(socialAccountId, 'skipped', null);
    return null;
  }

  try {
    // This call's own note (AsyncLocalStorage): an overlapping refresh of the same
    // account can neither read nor set it.
    const { result: refreshed, timedOut } = await runWithRefreshNote(() => refresher(socialAccountId, currentToken));
    if (refreshed) {
      await safeRecord(socialAccountId, 'success', null);
      return refreshed;
    }
    if (timedOut) {
      // D2 policy: recorded as a timeout, which never consumes the reauth ceiling.
      await safeRecord(socialAccountId, 'failed', REFRESH_TIMEOUT_ERROR);
      return null;
    }
    // The refresher swallowed its own provider error and returned null, so the
    // terminal signal is not visible here. Transient is the SAFE reading: it
    // never parks a live account on one bad response, and bounded retries still
    // park it at the ceiling if it never recovers.
    await safeRecord(socialAccountId, 'failed', 'refresh_returned_no_token');
    return null;
  } catch (err: unknown) {
    // G pass (a) round 2 B-1: the app's OWN OAuth config could not be read. That says nothing about this account's
    // token: nothing is recorded (no 'failed', no retry count), and the throw reaches the caller, which must not
    // park (the sweep counts an error; publish fails 'temporarily unavailable'). Returning null here read as
    // "provider rejected" and parked every account near expiry on one read blip. TH-01: RefreshStateUnknownError too (defer).
    if (err instanceof PlatformOAuthConfigUnreadableError || err instanceof RefreshStateUnknownError) throw err;
    // Reported as 'failed' WITH the provider text: the recorder's existing state
    // machine is what classifies terminal from transient (invalid_grant ->
    // PROVIDER_REAUTH_REQUIRED, invalid_client -> fatal, everything else ->
    // bounded retry). Re-deriving that here would duplicate a proven decision
    // and let the two copies drift.
    const raw = err instanceof Error ? err.message : String(err);
    // Providers sometimes echo the offending token back in the error body, and
    // this string is persisted. Scrub the values we know are secret first.
    const message = (typeof redactCredentials === 'function'
      ? redactCredentials(raw, [currentToken.access_token, currentToken.refresh_token])
      : raw).slice(0, 300);
    await safeRecord(socialAccountId, 'failed', message);
    return null;
  }
}

/**
 * Unified refresh buffer — both the social_accounts and connector refresh
 * paths use this so the two never disagree about which tokens are "near
 * expiry" and need rotation. 15 minutes is tight enough that rotated tokens
 * stay fresh well past most request windows, and loose enough that the
 * 10-minute cron tick catches tokens before they expire.
 */
export const REFRESH_BUFFER_MS = 15 * 60 * 1000;

/**
 * A read this refresh flow depends on did not succeed.
 *
 * Distinct from "the read succeeded and matched nothing": callers must be able
 * to tell an outage from an idle company, and `{checked:0,...}` cannot say
 * which. Thrown rather than folded into the summary because every caller of
 * these flows already treats a throw as visible failure —
 * refreshAllExpiringSocialAccounts counts it (errors++ per company),
 * runSocialAccountTokenRefreshJob logs and returns errors:1,
 * /api/social-accounts/refresh-tokens answers 500, the oauth lifecycle sweep
 * logs oauth_lifecycle_social_sweep_failed, and /api/social-accounts/status
 * warns and falls through to reporting stale state. Returning a sentinel in the
 * summary instead would have required changing a shape four callers destructure.
 */
export class TokenRefreshQueryError extends Error {
  readonly table: string;

  constructor(table: string, detail: string) {
    super(`[tokenRefresh] read of ${table} failed: ${detail}`);
    this.name = 'TokenRefreshQueryError';
    this.table = table;
  }
}

/**
 * Collapse a PostgREST result into rows, or throw.
 *
 * The three states this refresh path can be in are modelled explicitly:
 *
 *   A. success with rows      -> the rows
 *   B. success with zero rows -> [] (legitimate; the caller returns its normal
 *                                zero-work summary, exactly as before)
 *   C. the query failed       -> TokenRefreshQueryError
 *
 * B and C were previously indistinguishable. Every call site here destructured
 * `{ data }` and discarded `error`, so `data` came back null on failure, `?? []`
 * turned that into zero rows, and a database outage was reported as "nothing to
 * do". The cron caller only logs when refreshed>0 || errors>0, so such a run was
 * completely silent — no token refreshed, and no trace that none had been.
 *
 * `data: null` with no error is also treated as C, not B: PostgREST's select
 * response is a union where a successful read always carries an array, so an
 * absent array is an unknown state, and the only unknown state that must never
 * be guessed is this one. A legitimately empty read is `[]`.
 */
function unwrapRows<T>(
  table: string,
  result: { data: T[] | null; error?: { message?: string | null } | null } | null | undefined,
): T[] {
  if (!result) {
    throw new TokenRefreshQueryError(table, 'no result returned');
  }
  if (result.error) {
    throw new TokenRefreshQueryError(table, String(result.error.message ?? result.error).slice(0, 300));
  }
  if (!Array.isArray(result.data)) {
    throw new TokenRefreshQueryError(table, 'query reported no error but returned no rows array');
  }
  return result.data;
}

/**
 * Refresh all social_accounts rows for a company whose token expires within bufferMs.
 *
 * Used on dashboard load and by cron so short-lived access tokens (e.g. X — 2h)
 * don't appear "Token Expired" between user sessions. Per-account failures are
 * swallowed (fire-and-forget at the caller level); accounts without a stored
 * refresh_token are skipped — the user must reconnect once to seed it.
 *
 * Per-ACCOUNT failure stays inside the summary (errors++). A failure of the two
 * reads this flow is built on does not: it throws TokenRefreshQueryError,
 * because there is no accounts list to summarise and a zero-work summary would
 * claim there was no work. A company with no active members, or no
 * near-expiry accounts, still returns the zero-work summary as before.
 */
export async function refreshExpiringSocialAccountsForCompany(
  companyId: string,
  bufferMs: number = REFRESH_BUFFER_MS
): Promise<{ checked: number; refreshed: number; skipped: number; errors: number }> {
  const summary = { checked: 0, refreshed: 0, skipped: 0, errors: 0 };

  const roleRows = unwrapRows<{ user_id: string }>(
    'user_company_roles',
    await ownedDbTable('user_company_roles')
      .select('user_id')
      .eq('company_id', companyId)
      .eq('status', 'active'),
  );
  const userIds = roleRows.map((r: { user_id: string }) => r.user_id).filter(Boolean);
  // Reached only when the read SUCCEEDED and the company genuinely has no
  // active members — unchanged zero-work behaviour, no error raised.
  if (userIds.length === 0) return summary;

  const cutoffIso = new Date(Date.now() + bufferMs).toISOString();
  const accounts = unwrapRows<{ id: string; platform: string }>(
    'social_accounts',
    await ownedDbTable('social_accounts')
      .select('id, platform, token_expires_at, refresh_token')
      .in('user_id', userIds)
      .eq('is_active', true)
      .or(`company_id.eq.${companyId},company_id.is.null`)
      .lt('token_expires_at', cutoffIso),
  ).concat(await threadsEarlyRenewalAccounts(companyId, userIds, cutoffIso, summary)); // TH-01: Threads renews at <7d (helper below)

  summary.checked = accounts.length;

  await Promise.all(
    accounts.map(async (acc: { id: string; platform: string }) => {
      try {
        const token = await getToken(acc.id);
        if (!token?.access_token) {
          summary.skipped++;
          return;
        }

        if (acc.platform === 'x' || acc.platform === 'twitter') {
          const refreshed = await refreshTwitterTokenIfNeeded({
            account_id: acc.id,
            access_token: token.access_token,
            refresh_token: token.refresh_token ?? null,
            token_expires_at: token.expires_at ?? null,
          });

          if (refreshed.status === 'refreshed') {
            summary.refreshed++;
          } else if (refreshed.status === 'refresh_failed') {
            summary.errors++;
          } else if (refreshed.status === 'requires_reconnect') {
            // TERMINAL. The provider has rejected the refresh credential; no
            // number of retries can change that.
            //
            // This previously fell into `skipped`, alongside `still_valid`. The
            // caller only logs when refreshed>0 || errors>0, so a permanently
            // dead account produced a completely silent run — and kept doing so
            // every ten minutes. Production found @omnivyra at
            // refresh_retry_count = 4097 with
            // last_refresh_error = "invalid_request: Value passed for the token
            // was invalid", refresh_status already PROVIDER_REAUTH_REQUIRED, and
            // is_active still true.
            //
            // The diagnosis was right and simply never acted on. Park the
            // account so the retry loop ends, platform health stops reporting it
            // as connected, and campaigns stop allocating slots to it. Counted
            // as an error so the run is no longer silent.
            summary.errors++;
            await markSocialAccountNeedsReauth(
              acc.id,
              `${acc.platform} refresh: provider requires reconnect`,
            );
          } else {
            summary.skipped++;
          }
        } else {
          if (!token.refresh_token && String(acc.platform).toLowerCase() !== 'threads') { // TH-01: Threads has none; its token is refreshed itself
            // Nothing to attempt — this platform's credential is not refreshable
            // (LinkedIn/Facebook issue long-lived tokens and no refresh token).
            // Not an error, and NOT grounds to park: the access token may still
            // be perfectly valid.
            summary.skipped++;
            return;
          }
          const refreshed = await refreshPlatformToken(acc.platform, acc.id, token);
          if (refreshed?.access_token) {
            summary.refreshed++;
          } else {
            // Nothing came back. That alone says nothing about the credential: refreshPlatformToken returns null for a
            // provider timeout, a 5xx and an unreadable answer as well as for a rejection. Parking on every null
            // (TH-01 B1 / PL-273) disconnected a healthy account on one timeout minutes before expiry; the next tick
            // never selected it again (is_active rows only), and an expired Threads token can never be refreshed.
            // So: counted always, parked ONLY when the shared recorder has classified this outcome as terminal.
            summary.errors++;
            if (await refreshRejectedDefinitively(acc.id)) {
              await markSocialAccountNeedsReauth(acc.id, `${acc.platform} refresh: the provider rejected the credential`);
            }
          }
        }
      } catch (err: any) {
        summary.errors++;
        console.warn(`[refreshExpiringSocialAccountsForCompany] ${acc.platform} ${acc.id}:`, err?.message);
      }
    })
  );

  return summary;
}

/**
 * TH-01 B1 (PL-273): after a refresh that returned nothing, has the shared recorder classified the outcome as
 * TERMINAL? refresh_status = PROVIDER_REAUTH_REQUIRED is written only for requires_reconnect, an invalid_grant
 * rejection, or retries exhausted at the ceiling (recordRefreshOutcomeInner). A timeout, a 5xx below the ceiling and
 * an invalid_client (our app's configuration, not the account) are not terminal for the account.
 *
 * The recorder's state machine is reused, not re-derived here. A status that cannot be read is NOT a rejection:
 * false (the account is counted and retried next tick, never parked on an unknown).
 *
 * Known limit: a refresher that swallows the provider's rejection and returns null (e.g. YouTube's invalid_grant) is
 * recorded as transient, so that account parks at the retry ceiling (4 sweeps), not on the first tick; the recorder
 * itself parks it then (is_active=false).
 */
async function refreshRejectedDefinitively(accountId: string): Promise<boolean> {
  try {
    const { data, error } = await ownedDbTable('social_accounts')
      .select('refresh_status')
      .eq('id', accountId)
      .maybeSingle();
    if (error) return false;
    return (data as { refresh_status?: string | null } | null)?.refresh_status === 'PROVIDER_REAUTH_REQUIRED';
  } catch {
    return false;
  }
}

/** TH-01: a Threads token is renewed once fewer than this remain (CT GO 2026-12-12). */
export const THREADS_EARLY_RENEWAL_MS = 7 * 24 * 60 * 60 * 1000;
/** Meta refuses th_refresh_token for a token younger than 24 hours. */
export const THREADS_MIN_TOKEN_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * TH-01: the Threads accounts the sweep renews EARLY - expiring after the 15-minute cutoff (those are already in the
 * main read) but within THREADS_EARLY_RENEWAL_MS, and at least THREADS_MIN_TOKEN_AGE_MS old.
 *
 * Why early: Meta refreshes only an unexpired Threads token, so one that expires can never be renewed and the account
 * must reconnect. The 15-minute window gave a Threads account one or two attempts; 7 days gives it hundreds.
 *
 * Token age: the last renewal is last_successful_refresh_at. A token never renewed by the sweep came from the connect
 * callback, which stores only the 60-day long-lived token, so with fewer than 7 days left it is at least 53 days old.
 *
 * The read uses the main read's filter chain with a wider cutoff; the platform and the 15-minute exclusion are
 * applied here. A row whose expiry cannot be read is left out (it cannot be placed in either window).
 *
 * A failed read is counted (summary.errors++) and logged, and the 15-minute sweep of every platform still runs:
 * throwing here would stop every other platform's renewal over a Threads-only read.
 */
async function threadsEarlyRenewalAccounts(
  companyId: string,
  userIds: string[],
  cutoffIso: string,
  summary: { errors: number },
): Promise<Array<{ id: string; platform: string }>> {
  const now = Date.now();
  const cutoffMs = Date.parse(cutoffIso);
  let rows: Array<{ id: string; platform: string; token_expires_at?: string | null; last_successful_refresh_at?: string | null }>;
  try {
    rows = unwrapRows(
      'social_accounts',
      await ownedDbTable('social_accounts')
        .select('id, platform, token_expires_at, last_successful_refresh_at')
        .in('user_id', userIds)
        .eq('is_active', true)
        .or(`company_id.eq.${companyId},company_id.is.null`)
        .lt('token_expires_at', new Date(now + THREADS_EARLY_RENEWAL_MS).toISOString()),
    );
  } catch (err: any) {
    summary.errors++;
    console.warn('[refreshExpiringSocialAccountsForCompany] threads early-renewal read failed:', err?.message);
    return [];
  }
  return rows
    .filter((r) => {
      if (String(r.platform).toLowerCase() !== 'threads') return false;
      const expiresAt = Date.parse(String(r.token_expires_at ?? ''));
      if (!Number.isFinite(expiresAt) || expiresAt < cutoffMs) return false;
      const lastRenewed = Date.parse(String(r.last_successful_refresh_at ?? ''));
      return !(Number.isFinite(lastRenewed) && now - lastRenewed < THREADS_MIN_TOKEN_AGE_MS);
    })
    .map((r) => ({ id: r.id, platform: r.platform }));
}

/**
 * Refresh expiring tokens across ALL companies. Intended for the cron loop —
 * pairs with the connector cron job so social_accounts and
 * community_ai_platform_tokens are kept fresh on the same cadence.
 *
 * Iterates active companies and calls refreshExpiringSocialAccountsForCompany
 * for each. setToken's mirror to community_ai_platform_tokens (added in
 * tokenStore.ts) keeps the connector table in sync as a side effect, so the
 * two refresh paths cannot drift on the X refresh_token.
 */
export async function refreshAllExpiringSocialAccounts(
  bufferMs: number = REFRESH_BUFFER_MS,
): Promise<{ companies: number; checked: number; refreshed: number; skipped: number; errors: number }> {
  const totals = { companies: 0, checked: 0, refreshed: 0, skipped: 0, errors: 0 };

  // Same three-state contract as the per-company flow. Without it the cron's
  // OWN entry point stays silent on an outage: a failed companies read became
  // zero companies, and {companies:0, refreshed:0, errors:0} is exactly what a
  // quiet, healthy tick looks like. runSocialAccountTokenRefreshJob and the
  // oauth lifecycle sweep both already catch and report a throw.
  const companies = unwrapRows<{ id: string }>(
    'companies',
    await ownedDbTable('companies').select('id').eq('status', 'active'),
  );
  totals.companies = companies.length;

  for (const c of companies) {
    try {
      const summary = await refreshExpiringSocialAccountsForCompany(c.id, bufferMs);
      totals.checked += summary.checked;
      totals.refreshed += summary.refreshed;
      totals.skipped += summary.skipped;
      totals.errors += summary.errors;
    } catch (err: any) {
      totals.errors++;
      console.warn(`[refreshAllExpiringSocialAccounts] company ${c.id}:`, err?.message);
    }
  }

  return totals;
}

