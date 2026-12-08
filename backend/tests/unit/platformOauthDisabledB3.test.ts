/**
 * B-3 (CT G review of 4647a362c, 2026-12-08): a Super Admin-DISABLED platform must resolve no
 * credentials on EVERY path, with no env fallback. SA-1 fixed the resolver, but the config service
 * returned null (= "no row") before it read `enabled` whenever the secret was missing or failed to
 * decrypt, and the resolver then fell through to env. This runs the REAL config service + resolver
 * (only the DB row and the decryptor are fixtures), and the refresh callers no longer add their own
 * `|| config.X_CLIENT_ID` fallback.
 */
import * as fs from 'fs';
import * as path from 'path';

let row: Record<string, unknown> | null = null;
let decryptThrows = false;
jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }),
    }),
  },
}));
jest.mock('../../auth/credentialEncryption', () => ({
  decryptCredential: (v: string) => {
    if (decryptThrows) throw new Error('bad key');
    return v.replace(/^enc:/, '');
  },
}));
jest.mock('@/config', () => ({ config: {} }), { virtual: true });

import { getOAuthCredentialsForPlatform } from '../../auth/oauthCredentialResolver';

const saved = { ...process.env };
beforeEach(() => {
  decryptThrows = false;
  process.env = { ...saved, X_CLIENT_ID: 'env-cid', X_CLIENT_SECRET: 'env-sec', FACEBOOK_CLIENT_ID: 'env-fid', FACEBOOK_CLIENT_SECRET: 'env-fsec' };
});
afterAll(() => { process.env = saved; });

const base = { platform: 'x', oauth_authorize_url: null, oauth_token_url: null, oauth_scopes: [] };

describe('B-3: a disabled platform has no credentials on any path', () => {
  it('CONTROL: an enabled row with credentials resolves them from the platform config', async () => {
    row = { ...base, oauth_client_id_encrypted: 'enc:cid', oauth_client_secret_encrypted: 'enc:sec', enabled: true };
    await expect(getOAuthCredentialsForPlatform('x')).resolves.toMatchObject({ client_id: 'cid', source: 'platform_config' });
  });

  it('CONTROL: no row at all still falls back to env (migration path unchanged)', async () => {
    row = null;
    await expect(getOAuthCredentialsForPlatform('x')).resolves.toMatchObject({ client_id: 'env-cid', source: 'env' });
  });

  it('CRITICAL: disabled row WITHOUT a stored secret -> null, not the env credentials', async () => {
    row = { ...base, oauth_client_id_encrypted: 'enc:cid', oauth_client_secret_encrypted: null, enabled: false };
    await expect(getOAuthCredentialsForPlatform('x')).resolves.toBeNull();
    await expect(getOAuthCredentialsForPlatform('twitter')).resolves.toBeNull();
  });

  it('CRITICAL: disabled row whose secret fails to decrypt -> null, not the env credentials', async () => {
    row = { ...base, platform: 'facebook', oauth_client_id_encrypted: 'enc:cid', oauth_client_secret_encrypted: 'enc:sec', enabled: false };
    decryptThrows = true;
    for (const p of ['facebook', 'instagram', 'threads', 'whatsapp']) await expect(getOAuthCredentialsForPlatform(p)).resolves.toBeNull();
  });

  it('CRITICAL: disabled row with valid credentials -> null', async () => {
    row = { ...base, oauth_client_id_encrypted: 'enc:cid', oauth_client_secret_encrypted: 'enc:sec', enabled: false };
    await expect(getOAuthCredentialsForPlatform('x')).resolves.toBeNull();
  });

  it('PIN: the token refresh callers add no env fallback of their own', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../auth/tokenRefreshCore.ts'), 'utf8');
    // Key the scan on the class of fallback (any env-sourced client id/secret after the resolver), not one instance.
    expect(src).not.toMatch(/credentials\?\.client_(id|secret)\s*\|\|/);
    expect(src).not.toMatch(/(config|process\.env)\.[A-Z_]*(CLIENT|APP)_(ID|SECRET)/);
  });
});
