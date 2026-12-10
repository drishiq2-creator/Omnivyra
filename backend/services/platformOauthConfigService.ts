/**
 * Platform OAuth Config Service
 *
 * Resolves global OAuth credentials from platform_oauth_configs table.
 * Super Admin configures once; all tenant OAuth flows use this.
 *
 * Resolution order: platform_oauth_configs → .env fallback
 * No company_id — global config only (SaaS Layer 1).
 */

import { supabase } from '../db/supabaseClient';
import { decryptCredential } from '../auth/credentialEncryption';

export type PlatformOAuthConfig = {
  platform: string;
  client_id: string;
  client_secret: string;
  auth_url: string | null;
  token_url: string | null;
  scopes: string[];
  enabled: boolean;
};

/**
 * The platform_oauth_configs row could not be read or its credentials could not be decrypted (G pass a BL-2).
 * This is NOT "not configured": callers must not fall back to the env credentials (that skipped the Super Admin
 * disabled check, SA-1 / B-3, during a DB error). Routes answer 503.
 */
export class PlatformOAuthConfigUnreadableError extends Error {
  readonly code = 'OAUTH_CONFIG_UNREADABLE';
  constructor(platform: string, why: 'read' | 'decrypt') {
    super(`platform_oauth_configs ${why} failed for ${platform}`);
    this.name = 'PlatformOAuthConfigUnreadableError';
  }
}

/**
 * Get OAuth credentials for a platform from platform_oauth_configs.
 * Returns null ONLY when the platform has no row / no stored credentials (env fallback applies); a disabled row is
 * returned with enabled:false and no credentials. THROWS PlatformOAuthConfigUnreadableError when the row cannot be
 * read or decrypted (never "not configured").
 */
export async function getPlatformOAuthConfig(
  platform: string,
  /** ONLY for the Meta privacy callbacks (deauthorize / data deletion): read the credentials of a DISABLED row
   *  too (enabled stays false in the result). Owner 2026-12-09: privacy requests are honoured even when the
   *  integration is disabled. Every other caller omits this and gets no credentials for a disabled platform. */
  opts: { includeDisabledForPrivacyCallback?: boolean } = {},
): Promise<PlatformOAuthConfig | null> {
  const raw = platform.toLowerCase();
  // Meta (facebook app) covers facebook + instagram + whatsapp; Threads is derived from Instagram.
  const dbPlatform =
    raw === 'twitter' ? 'x' :
    raw === 'meta' || raw === 'whatsapp' || raw === 'instagram' || raw === 'threads' ? 'facebook' :
    raw;

  const { data, error } = await supabase
    .from('platform_oauth_configs')
    .select('platform, oauth_client_id_encrypted, oauth_client_secret_encrypted, oauth_authorize_url, oauth_token_url, oauth_scopes, enabled')
    .eq('platform', dbPlatform)
    .maybeSingle();

  if (error) throw new PlatformOAuthConfigUnreadableError(dbPlatform, 'read');
  if (!data) return null;

  // B-3 (CT G review, 2026-12-08): `enabled` is read FIRST. A disabled row used to return null
  // when its secret was missing or failed to decrypt, and null means "not configured here", so
  // the resolver fell through to the env credentials: a platform a Super Admin switched off kept
  // connecting and refreshing. A disabled platform is now reported as disabled, with no credentials.
  const disabled = (data as { enabled?: boolean }).enabled === false;
  if (disabled && !opts.includeDisabledForPrivacyCallback) {
    return {
      platform: (data as { platform: string }).platform,
      client_id: '',
      client_secret: '',
      auth_url: null,
      token_url: null,
      scopes: [],
      enabled: false,
    };
  }

  const encId = (data as { oauth_client_id_encrypted?: string }).oauth_client_id_encrypted;
  const encSecret = (data as { oauth_client_secret_encrypted?: string }).oauth_client_secret_encrypted;

  if (!encId || !encSecret) return null;

  // A stored credential that does not decrypt is unreadable, not absent (G pass a BL-2).
  let client_id: string;
  let client_secret: string;
  try {
    client_id = decryptCredential(encId);
    client_secret = decryptCredential(encSecret);
  } catch (e) {
    console.warn('[platformOauthConfigService] Decrypt failed:', (e as Error)?.name ?? 'Error');
    throw new PlatformOAuthConfigUnreadableError(dbPlatform, 'decrypt');
  }
  if (!client_id || !client_secret) throw new PlatformOAuthConfigUnreadableError(dbPlatform, 'decrypt');

  const scopes = (data as { oauth_scopes?: string[] }).oauth_scopes ?? [];
  return {
    platform: (data as { platform: string }).platform,
    client_id,
    client_secret,
    auth_url: (data as { oauth_authorize_url?: string | null }).oauth_authorize_url ?? null,
    token_url: (data as { oauth_token_url?: string | null }).oauth_token_url ?? null,
    scopes: Array.isArray(scopes) ? scopes : [],
    enabled: (data as { enabled?: boolean }).enabled !== false,
  };
}

/**
 * Get list of platforms with valid OAuth config (enabled + has credentials).
 * Used by Connect Accounts page to show available platforms.
 */
export async function getEnabledPlatformsWithOAuth(): Promise<string[]> {
  const { data, error } = await supabase
    .from('platform_oauth_configs')
    .select('platform')
    .eq('enabled', true)
    .not('oauth_client_id_encrypted', 'is', null)
    .not('oauth_client_secret_encrypted', 'is', null);

  if (error) return [];
  return (data ?? []).map((r: { platform: string }) => r.platform);
}
