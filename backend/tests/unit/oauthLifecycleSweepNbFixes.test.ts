/**
 * CT G review of 4647a362c (2026-12-08), non-blocking findings, run through the REAL sweep:
 *   NB-1: step (4) re-derived each account's state WITHOUT the probe's last_live_check_status, so the
 *         probe's PROVIDER_REAUTH_REQUIRED was rewritten to CONNECTED on the next tick. Same class:
 *         refresh_status (refresh-core vocabulary) was cast straight into deriveConnectionState's
 *         'success'|'failed'|'requires_reconnect', so a refresh-detected reauth was erased too.
 *   NB-4: sweepMetaConnections overwrote an explicitly DISCONNECTED connection (deauthorized, or
 *         scrubbed by a Meta data-deletion request) with an expiry classification every tick.
 * In-memory DB (routeAuthHarness). Fixtures only.
 */
import { seed, rows } from '../helpers/routeAuthHarness';

jest.mock('../../db/supabaseClient', () => require('../helpers/routeAuthHarness').supabaseModule());
jest.mock('../../auth/tokenRefresh', () => ({
  refreshAllExpiringSocialAccounts: jest.fn(async () => ({ companies: 0, checked: 0, refreshed: 0, skipped: 0, errors: 0 })),
  REFRESH_BUFFER_MS: 15 * 60 * 1000,
}));
jest.mock('../../services/analyticsIntegrationService', () => ({
  getValidAccessTokenForIntegration: jest.fn(),
  TokenRefreshError: class extends Error {},
}));
jest.mock('../../services/logger', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../services/integrations/healthProbeService', () => ({
  runHealthProbeSweep: jest.fn(async () => ({ attempted: 0, ok: 0, states_written: 0, states_failed: 0 })),
}));

import { runOAuthLifecycleSweep, lastRefreshStatusOf } from '../../services/integrations/oauthLifecycleScheduler';

const inDays = (d: number) => new Date(Date.now() + d * 86400000).toISOString();
const acct = (id: string, extra: Record<string, unknown>) => ({
  id, is_active: true, access_token: 'enc', refresh_token: 'enc(r)', token_expires_at: inDays(30),
  refresh_status: null, connection_state: 'CONNECTED', last_live_check_status: null, last_live_check_at: null, ...extra,
});
const state = (table: string, id: string) => rows(table).find((r) => r.id === id)!.connection_state;

beforeEach(() => {
  seed({
    analytics_integrations: [],
    social_accounts: [
      acct('healthy', {}),
      acct('probe-401', { connection_state: 'PROVIDER_REAUTH_REQUIRED', last_live_check_status: 'unauthorised', last_live_check_at: new Date().toISOString() }),
      acct('refresh-reauth', { connection_state: 'PROVIDER_REAUTH_REQUIRED', refresh_status: 'PROVIDER_REAUTH_REQUIRED' }),
      acct('refresh-fatal', { connection_state: 'CONNECTED', refresh_status: 'REFRESH_FAILED_FATAL' }),
    ],
    meta_oauth_connections: [
      { id: 'mc-live', token_expires_at: inDays(-1), refresh_failed_at: null, connection_state: 'CONNECTED' },
      { id: 'mc-gone', token_expires_at: inDays(-1), refresh_failed_at: null, connection_state: 'DISCONNECTED' },
      { id: 'mc-null', token_expires_at: inDays(-1), refresh_failed_at: null, connection_state: null },
    ],
  });
});

describe('NB-1: the sweep keeps a reauth verdict', () => {
  it("CRITICAL: the probe's PROVIDER_REAUTH_REQUIRED survives the next tick", async () => {
    await runOAuthLifecycleSweep();
    expect(state('social_accounts', 'probe-401')).toBe('PROVIDER_REAUTH_REQUIRED');
  });
  it("CRITICAL: the refresh core's PROVIDER_REAUTH_REQUIRED / REFRESH_FAILED_FATAL are honoured", async () => {
    await runOAuthLifecycleSweep();
    expect(state('social_accounts', 'refresh-reauth')).toBe('PROVIDER_REAUTH_REQUIRED');
    expect(state('social_accounts', 'refresh-fatal')).toBe('PROVIDER_REAUTH_REQUIRED');
  });
  it('CONTROL: a healthy account stays CONNECTED (the step really ran)', async () => {
    rows('social_accounts').find((r) => r.id === 'healthy')!.connection_state = 'TOKEN_EXPIRED';
    await runOAuthLifecycleSweep();
    expect(state('social_accounts', 'healthy')).toBe('CONNECTED');
  });
  it('maps the refresh-core vocabulary', () => {
    expect(lastRefreshStatusOf('PROVIDER_REAUTH_REQUIRED')).toBe('requires_reconnect');
    expect(lastRefreshStatusOf('REFRESH_FAILED_FATAL')).toBe('requires_reconnect');
    expect(lastRefreshStatusOf('REFRESH_FAILED_RETRYABLE')).toBe('failed');
    expect(lastRefreshStatusOf('CONNECTED')).toBe('success');
    expect(lastRefreshStatusOf('TOKEN_EXPIRING')).toBeNull();
    expect(lastRefreshStatusOf(null)).toBeNull();
  });
});

describe('NB-4: sweepMetaConnections never overwrites DISCONNECTED', () => {
  it('CRITICAL: a DISCONNECTED connection stays DISCONNECTED', async () => {
    await runOAuthLifecycleSweep();
    expect(state('meta_oauth_connections', 'mc-gone')).toBe('DISCONNECTED');
  });
  it('CONTROL: expired connections that are not DISCONNECTED (including a NULL state) are still classified', async () => {
    await runOAuthLifecycleSweep();
    expect(state('meta_oauth_connections', 'mc-live')).toBe('PROVIDER_REAUTH_REQUIRED');
    expect(state('meta_oauth_connections', 'mc-null')).toBe('PROVIDER_REAUTH_REQUIRED');
  });
});
