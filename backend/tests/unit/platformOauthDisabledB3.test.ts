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

// Owner decision 2026-12-09 (confirmed to CT): Meta deauthorize / data-deletion requests are honoured even when
// Facebook is DISABLED. Only the privacy-callback resolver reads a disabled row's secret; nothing else does.
import { getMetaAppSecretForPrivacyCallback } from '../../auth/oauthCredentialResolver';

describe('privacy callbacks: a disabled Facebook row still verifies Meta privacy requests', () => {
  const fb = { platform: 'facebook', oauth_authorize_url: null, oauth_token_url: null, oauth_scopes: [] };

  it('CRITICAL: disabled row with stored credentials -> the privacy resolver returns ITS secret', async () => {
    row = { ...fb, enabled: false, oauth_client_id_encrypted: 'enc:db-fid', oauth_client_secret_encrypted: 'enc:db-fsec' };
    expect(await getMetaAppSecretForPrivacyCallback()).toBe('db-fsec');
  });

  it('CRITICAL: ...while every other caller still gets NO credentials for the disabled row (B-3 intact)', async () => {
    row = { ...fb, enabled: false, oauth_client_id_encrypted: 'enc:db-fid', oauth_client_secret_encrypted: 'enc:db-fsec' };
    expect(await getOAuthCredentialsForPlatform('facebook')).toBeNull();
    expect(await getOAuthCredentialsForPlatform('instagram')).toBeNull();
  });

  it('disabled row with no stored secret -> the env Meta secret still verifies privacy requests', async () => {
    row = { ...fb, enabled: false, oauth_client_id_encrypted: null, oauth_client_secret_encrypted: null };
    expect(await getMetaAppSecretForPrivacyCallback()).toBe('env-fsec');
  });

  it('CONTROL: enabled row -> same secret as the normal resolver', async () => {
    row = { ...fb, enabled: true, oauth_client_id_encrypted: 'enc:db-fid', oauth_client_secret_encrypted: 'enc:db-fsec' };
    expect(await getMetaAppSecretForPrivacyCallback()).toBe('db-fsec');
    expect((await getOAuthCredentialsForPlatform('facebook'))?.client_secret).toBe('db-fsec');
  });

  it('the three Meta privacy routes use the privacy resolver, and only they do', () => {
    const root = path.join(__dirname, '../../..');
    for (const r of ['pages/api/meta/deauthorize.ts', 'pages/api/meta/data-deletion.ts', 'pages/api/meta/data-deletion-status.ts']) {
      const src = fs.readFileSync(path.join(root, r), 'utf8');
      expect(src).toMatch(/getMetaAppSecretForPrivacyCallback\(\)/);
      expect(src).not.toMatch(/getOAuthCredentialsForPlatform/);
    }
  });

  it('no OTHER file calls the privacy resolver or passes includeDisabledForPrivacyCallback', () => {
    const root = path.join(__dirname, '../../..');
    const allowed = new Set([
      'pages/api/meta/deauthorize.ts', 'pages/api/meta/data-deletion.ts', 'pages/api/meta/data-deletion-status.ts',
      'backend/auth/oauthCredentialResolver.ts', 'backend/services/platformOauthConfigService.ts',
      // TH-01 5c (CT condition A, 2026-12-10): the Threads privacy callbacks read the config with
      // includeDisabledForPrivacyCallback, like the Meta ones above.
      'backend/services/threadsUserDataService.ts',
    ]);
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== 'tests') walk(rel); continue; }
        if (!/\.(ts|tsx)$/.test(e.name) || allowed.has(rel)) continue;
        const src = fs.readFileSync(path.join(root, rel), 'utf8');
        if (/getMetaAppSecretForPrivacyCallback|includeDisabledForPrivacyCallback/.test(src)) offenders.push(rel);
      }
    };
    for (const d of ['pages', 'backend', 'lib']) walk(d);
    expect(offenders).toEqual([]);
  });
});
