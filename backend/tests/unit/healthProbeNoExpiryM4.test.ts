/**
 * G-01 / CT mutation M4 ("probe-no-expiry-dropped"): a Meta Page token derived from a long-lived user
 * token has NO expiry (token_expires_at null), so it never matches `token_expires_at > now`. The
 * health probe's second (no-expiry) read is the only scheduled check that notices such a token being
 * revoked. Dropping that half left metaTokenLifecycleG01 green; this runs the REAL sweep and goes red.
 * In-memory DB (routeAuthHarness); the provider is a fetch fixture. Fixtures only.
 */
import { seed, rows } from '../helpers/routeAuthHarness';

jest.mock('../../db/supabaseClient', () => require('../helpers/routeAuthHarness').supabaseModule());
jest.mock('../../services/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../auth/tokenStore', () => ({
  getToken: jest.fn(async (id: string) => ({ access_token: `tok-${id}` })),
}));

import { runHealthProbeSweep } from '../../services/integrations/healthProbeService';

const realFetch = global.fetch;
// Graph answers a revoked token with HTTP 400 + error.code 190 (G-16).
const revoked = new Set(['tok-page-noexp', 'tok-page-dated']);
beforeEach(() => {
  (global as any).fetch = jest.fn(async (_url: string, init: any) => {
    const tok = String(init?.headers?.Authorization ?? '').replace('Bearer ', '');
    if (revoked.has(tok)) return { ok: false, status: 400, json: async () => ({ error: { code: 190, message: 'revoked' } }) };
    return { ok: true, status: 200, json: async () => ({ id: '1' }) };
  });
  seed({
    social_accounts: [
      { id: 'page-noexp', platform: 'facebook', is_active: true, connection_state: 'CONNECTED', token_expires_at: null, refresh_token: null, refresh_status: null, last_live_check_at: null },
      { id: 'page-dated', platform: 'facebook', is_active: true, connection_state: 'CONNECTED', token_expires_at: new Date(Date.now() + 30 * 86400000).toISOString(), refresh_token: null, refresh_status: null, last_live_check_at: null },
    ],
  });
});
afterAll(() => { (global as any).fetch = realFetch; });

const row = (id: string) => rows('social_accounts').find((r) => r.id === id)!;

describe('M4: the health probe covers tokens with no expiry', () => {
  it('CRITICAL: a revoked Page token with NO expiry is probed and marked PROVIDER_REAUTH_REQUIRED', async () => {
    await runHealthProbeSweep();
    expect(row('page-noexp')).toMatchObject({ last_live_check_status: 'unauthorised', connection_state: 'PROVIDER_REAUTH_REQUIRED' });
  });
  it('CONTROL: the dated half is probed too (the sweep really ran)', async () => {
    await runHealthProbeSweep();
    expect(row('page-dated')).toMatchObject({ last_live_check_status: 'unauthorised', connection_state: 'PROVIDER_REAUTH_REQUIRED' });
  });
  it('a scrubbed / disconnected row (is_active false) is never probed', async () => {
    rows('social_accounts').push({ id: 'scrubbed', platform: 'facebook', is_active: false, connection_state: 'DISCONNECTED', token_expires_at: null, access_token: '', refresh_token: null, refresh_status: null, last_live_check_at: null });
    await runHealthProbeSweep();
    expect(row('scrubbed')).toMatchObject({ connection_state: 'DISCONNECTED', last_live_check_at: null });
  });
});
