/**
 * TH-01 B-1 (CT G review 2026-12-10): the Threads privacy secret, read through the REAL
 * getPlatformOAuthConfig against a mocked platform_oauth_configs row (not a mocked function).
 *
 * PENDING ON S5 (TH01-SEAMS.md): on origin/main 'threads' is aliased to the 'facebook' row and
 * the privacy option (social-fix dc0387c9e) is absent, so a real Threads row is never returned
 * and the privacy callbacks answer 503. The two cases that need S5 are `it.failing`: they pass
 * while the defect exists and turn RED the moment S5 lands, which is the signal to flip them to
 * `it` (TH-01 does that in the S5 ship commit). The control cases run as plain tests now.
 */
import { seed } from '../helpers/routeAuthHarness';

jest.mock('../../db/supabaseClient', () => require('../helpers/routeAuthHarness').supabaseModule());
jest.mock('../../db/writeOwner', () => require('../helpers/routeAuthHarness').writeOwnerModule());
jest.mock('../../auth/credentialEncryption', () => ({
  decryptCredential: (v: string) => (typeof v === 'string' && v.startsWith('enc:') ? v.slice(4) : null),
}));

import { getThreadsAppSecretForPrivacyCallback } from '../../services/threadsUserDataService';

const row = (platform: string, enabled: boolean, secret: string) => ({
  platform,
  enabled,
  oauth_client_id_encrypted: `enc:${platform}-app-id`,
  oauth_client_secret_encrypted: `enc:${secret}`,
  oauth_authorize_url: null,
  oauth_token_url: null,
  oauth_scopes: [],
});

describe('Threads privacy secret through the real platformOauthConfigService', () => {
  it.failing('pending S5 (flip to it when S5 lands): an ENABLED threads row yields the Threads secret', async () => {
    seed({ platform_oauth_configs: [row('threads', true, 'threads-secret'), row('facebook', true, 'facebook-secret')] });
    expect(await getThreadsAppSecretForPrivacyCallback()).toEqual({ ok: true, secret: 'threads-secret' });
  });

  it.failing('pending S5 (flip to it when S5 lands): a DISABLED threads row still yields the Threads secret (privacy always honoured)', async () => {
    seed({ platform_oauth_configs: [row('threads', false, 'threads-secret'), row('facebook', true, 'facebook-secret')] });
    expect(await getThreadsAppSecretForPrivacyCallback()).toEqual({ ok: true, secret: 'threads-secret' });
  });

  it('CONTROL (now and after S5): the Facebook secret is never used to verify Threads requests', async () => {
    seed({ platform_oauth_configs: [row('facebook', true, 'facebook-secret')] });
    const r = await getThreadsAppSecretForPrivacyCallback();
    expect(r).not.toEqual(expect.objectContaining({ secret: 'facebook-secret' }));
    expect(r.ok).toBe(false);
  });

  it('CONTROL: no rows at all -> not configured (the route answers 503, Meta retries)', async () => {
    seed({ platform_oauth_configs: [] });
    expect(await getThreadsAppSecretForPrivacyCallback()).toEqual({ ok: false, reason: 'not_configured' });
  });
});
