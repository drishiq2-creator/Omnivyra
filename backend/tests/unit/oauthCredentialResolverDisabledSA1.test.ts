/**
 * SA-1 / G-15: Super Admin `enabled = false` was read and ignored, so a disabled
 * platform kept accepting new connections and refreshing tokens, and fell through
 * to the env fallback. A disabled platform now resolves NO credentials. Fixtures only.
 */
let mockRow: { client_id: string; client_secret: string; enabled: boolean } | null = null;
jest.mock('../../services/platformOauthConfigService', () => ({
  getPlatformOAuthConfig: jest.fn(async () => (mockRow ? { platform: 'facebook', auth_url: null, token_url: null, scopes: [], ...mockRow } : null)),
}));
jest.mock('@/config', () => ({ config: {} }), { virtual: true });

import { getOAuthCredentialsForPlatform } from '../../auth/oauthCredentialResolver';

const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; });

describe('Super Admin enabled flag', () => {
  it('CONTROL: an enabled row resolves its credentials', async () => {
    mockRow = { client_id: 'cid', client_secret: 'sec', enabled: true };
    await expect(getOAuthCredentialsForPlatform('facebook')).resolves.toMatchObject({ client_id: 'cid', source: 'platform_config' });
  });

  it('CRITICAL: a disabled row resolves nothing, for every platform mapped to it', async () => {
    mockRow = { client_id: 'cid', client_secret: 'sec', enabled: false };
    for (const p of ['facebook', 'instagram', 'meta']) await expect(getOAuthCredentialsForPlatform(p)).resolves.toBeNull();
  });

  it('CRITICAL: a disabled row does not fall through to the env fallback', async () => {
    mockRow = { client_id: 'cid', client_secret: 'sec', enabled: false };
    process.env.FACEBOOK_CLIENT_ID = 'env-cid';
    process.env.FACEBOOK_CLIENT_SECRET = 'env-sec';
    await expect(getOAuthCredentialsForPlatform('facebook')).resolves.toBeNull();
  });

  it('CONTROL: with no row at all, the env fallback still works (migration path unchanged)', async () => {
    mockRow = null;
    process.env.FACEBOOK_CLIENT_ID = 'env-cid';
    process.env.FACEBOOK_CLIENT_SECRET = 'env-sec';
    await expect(getOAuthCredentialsForPlatform('facebook')).resolves.toMatchObject({ client_id: 'env-cid', source: 'env' });
  });
});
