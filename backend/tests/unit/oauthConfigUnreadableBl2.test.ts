/**
 * G pass (a) BL-2 (2026-12-09): platform_oauth_configs read error, or a stored credential that does not decrypt,
 * returned null ("not configured"), so the resolver fell back to the env credentials and the Super Admin disabled
 * check (SA-1 / B-3) was SKIPPED during a DB error; the 503 branches of the Meta privacy routes were unreachable.
 * Now: unreadable THROWS (PlatformOAuthConfigUnreadableError), the resolvers rethrow and never use env, and the
 * routes answer 503. Runs the REAL config service + resolver; only the DB answer and the decryptor are fixtures.
 */
let answer: { data: Record<string, unknown> | null; error: { message: string } | null } = { data: null, error: null };
let decryptThrows = false;
jest.mock('../../db/supabaseClient', () => ({
  supabase: { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => answer }) }) }) },
}));
jest.mock('../../auth/credentialEncryption', () => ({
  decryptCredential: (v: string) => {
    if (decryptThrows) throw new Error('bad key');
    return v.replace(/^enc:/, '');
  },
}));
jest.mock('@/config', () => ({ config: {}, getValidatedConfig: () => ({}) }), { virtual: true });
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
const mockDeauthorize = jest.fn(async () => ({}));
const mockDelete = jest.fn(async () => ({}));
jest.mock('../../services/metaUserDataService', () => ({
  ...jest.requireActual('../../services/metaUserDataService'),
  deauthorizeMetaUser: (...a: unknown[]) => mockDeauthorize(...(a as [])),
  deleteMetaUserData: (...a: unknown[]) => mockDelete(...(a as [])),
}));

import { getOAuthCredentialsForPlatform, getMetaAppSecretForPrivacyCallback } from '../../auth/oauthCredentialResolver';
import { PlatformOAuthConfigUnreadableError } from '../../services/platformOauthConfigService';
import deauthorize from '../../../pages/api/meta/deauthorize';
import dataDeletion from '../../../pages/api/meta/data-deletion';
import deletionStatus from '../../../pages/api/meta/data-deletion-status';

const saved = { ...process.env };
beforeEach(() => {
  decryptThrows = false;
  answer = { data: null, error: null };
  mockDeauthorize.mockClear(); mockDelete.mockClear();
  process.env = { ...saved, X_CLIENT_ID: 'env-cid', X_CLIENT_SECRET: 'env-sec', FACEBOOK_CLIENT_ID: 'env-fid', FACEBOOK_CLIENT_SECRET: 'env-fsec' };
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => { process.env = saved; });

const row = (over: Record<string, unknown> = {}) => ({ platform: 'facebook', oauth_authorize_url: null, oauth_token_url: null, oauth_scopes: [], oauth_client_id_encrypted: 'enc:db-fid', oauth_client_secret_encrypted: 'enc:db-fsec', enabled: true, ...over });

function call(handler: any, req: Record<string, unknown>) {
  return new Promise<{ status: number; body: unknown }>((resolve) => {
    const res: any = {
      statusCode: 200, setHeader: () => undefined,
      status: (c: number) => { res.statusCode = c; return res; },
      json: (b: unknown) => { resolve({ status: res.statusCode, body: b }); return res; },
      send: (b: unknown) => { resolve({ status: res.statusCode, body: b }); return res; },
    };
    void handler({ headers: {}, query: {}, ...req }, res);
  });
}

describe('BL-2: an unreadable OAuth config is never "not configured"', () => {
  it('CRITICAL: a DB read error throws; the env credentials are NOT used', async () => {
    answer = { data: null, error: { message: 'connection reset' } };
    for (const p of ['x', 'twitter', 'facebook', 'instagram']) {
      await expect(getOAuthCredentialsForPlatform(p)).rejects.toBeInstanceOf(PlatformOAuthConfigUnreadableError);
    }
  });
  it('CRITICAL: an enabled row whose credentials do not decrypt throws (not env)', async () => {
    answer = { data: row(), error: null };
    decryptThrows = true;
    await expect(getOAuthCredentialsForPlatform('facebook')).rejects.toBeInstanceOf(PlatformOAuthConfigUnreadableError);
  });
  it('CRITICAL (round 2 NB-5): stored credentials that decrypt to EMPTY are unreadable (throw), not env', async () => {
    answer = { data: row({ oauth_client_secret_encrypted: 'enc:' }), error: null }; // decrypts to ''
    await expect(getOAuthCredentialsForPlatform('facebook')).rejects.toBeInstanceOf(PlatformOAuthConfigUnreadableError);
  });
  it('CRITICAL: the privacy resolver also throws on a read error (never the env secret)', async () => {
    answer = { data: null, error: { message: 'timeout' } };
    await expect(getMetaAppSecretForPrivacyCallback()).rejects.toBeInstanceOf(PlatformOAuthConfigUnreadableError);
  });
  it('CRITICAL: a DISABLED row is never resolved via env (B-3 intact), even when its secret does not decrypt', async () => {
    answer = { data: row({ enabled: false }), error: null };
    decryptThrows = true;
    await expect(getOAuthCredentialsForPlatform('facebook')).resolves.toBeNull();
  });
  it('CONTROL: no row at all still uses env (migration path); a readable row uses the DB', async () => {
    answer = { data: null, error: null };
    await expect(getOAuthCredentialsForPlatform('x')).resolves.toMatchObject({ source: 'env', client_id: 'env-cid' });
    answer = { data: row(), error: null };
    await expect(getOAuthCredentialsForPlatform('facebook')).resolves.toMatchObject({ source: 'platform_config', client_id: 'db-fid' });
  });
});

describe('BL-2: the Meta privacy routes answer 503 on an unreadable config (Meta retries), touching nothing', () => {
  beforeEach(() => { answer = { data: null, error: { message: 'connection reset' } }; });
  it('CRITICAL: /api/meta/deauthorize -> 503, nothing deauthorised', async () => {
    const r = await call(deauthorize, { method: 'POST', body: { signed_request: 'x.y' } });
    expect(r.status).toBe(503);
    expect(mockDeauthorize).not.toHaveBeenCalled();
  });
  it('CRITICAL: /api/meta/data-deletion -> 503, nothing deleted', async () => {
    const r = await call(dataDeletion, { method: 'POST', body: { signed_request: 'x.y' } });
    expect(r.status).toBe(503);
    expect(mockDelete).not.toHaveBeenCalled();
  });
  it('CRITICAL: /api/meta/data-deletion-status -> 503 "temporarily unavailable", never "not recognised"', async () => {
    const r = await call(deletionStatus, { method: 'GET', query: { code: 'abc' } });
    expect(r.status).toBe(503);
    expect(String(r.body)).toMatch(/Temporarily unavailable/);
  });
});
