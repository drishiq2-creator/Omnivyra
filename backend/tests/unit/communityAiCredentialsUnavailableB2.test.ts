/**
 * G pass (a) round 3 B-2 (2026-12-09): since round 2 an unreadable OAuth config THROWS out of refreshPlatformToken
 * (so nothing is parked). platformTokenService.getToken let it escape, and every Community-AI caller read ANY throw as
 * "not connected": the scheduler failed the action + notified, the executor answered PLATFORM_NOT_CONNECTED, and the
 * mode probe silently fell back to 'browser'.
 * Now: an UNEXPIRED token is used as before; an EXPIRED one is TokenTemporarilyUnavailableError; the mode probe and the
 * API run turn a token read that could not answer into the pre-send 'credentials' gate (never browser, never
 * PLATFORM_NOT_CONNECTED). Real platformTokenService / executor contracts; DB, token store and refresh are fixtures.
 */
export {};

type Row = Record<string, any>;
let storedToken: Row | null = null;
let refreshThrowsConfigUnreadable = false;

jest.mock('@/config', () => ({ config: {} }), { virtual: true });
jest.mock('../../services/tpig/integrationGate', () => ({
  integrationUseDecision: jest.fn(async () => ({ use: true })),
  communityProviderKey: (p: string) => `community:${p}`,
}));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const b: any = { select: () => b, eq: () => b, in: () => b, or: () => b, order: () => b, limit: () => b, not: () => b };
    b.then = (ok: any, ko: any) => Promise.resolve(
      table === 'user_company_roles' ? { data: [{ user_id: 'u-1' }], error: null }
        : table === 'social_accounts' ? { data: [{ id: 'sa-1' }], error: null }
          : { data: [], error: null },
    ).then(ok, ko);
    return b;
  },
}));
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('../../auth/tokenStore', () => ({
  ...jest.requireActual('../../auth/tokenStore'),
  getToken: async () => storedToken,
}));
jest.mock('../../auth/tokenRefresh', () => ({
  refreshPlatformToken: async () => {
    if (refreshThrowsConfigUnreadable) {
      const { PlatformOAuthConfigUnreadableError } = jest.requireActual('../../services/platformOauthConfigService');
      throw new PlatformOAuthConfigUnreadableError('linkedin', 'read');
    }
    return { access_token: 'refreshed', expires_at: new Date(Date.now() + 3_600_000).toISOString() };
  },
}));

import { getToken, TokenTemporarilyUnavailableError } from '../../services/platformTokenService';

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

beforeEach(() => {
  refreshThrowsConfigUnreadable = false;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('platformTokenService.getToken across an OAuth config blip', () => {
  it('CRITICAL: config blip + an UNEXPIRED token (inside the refresh window) -> the existing token is returned (the action proceeds)', async () => {
    storedToken = { access_token: 'still-valid', refresh_token: 'r', expires_at: inMinutes(3) };
    refreshThrowsConfigUnreadable = true;
    await expect(getToken('t', 'org-1', 'linkedin')).resolves.toMatchObject({ access_token: 'still-valid', social_account_id: 'sa-1' });
  });
  it('CRITICAL: config blip + an EXPIRED token -> TokenTemporarilyUnavailableError (callers defer), never null ("not connected")', async () => {
    storedToken = { access_token: 'dead', refresh_token: 'r', expires_at: inMinutes(-10) };
    refreshThrowsConfigUnreadable = true;
    await expect(getToken('t', 'org-1', 'linkedin')).rejects.toBeInstanceOf(TokenTemporarilyUnavailableError);
  });
  it('CONTROL: a readable config refreshes as before', async () => {
    storedToken = { access_token: 'old', refresh_token: 'r', expires_at: inMinutes(3) };
    await expect(getToken('t', 'org-1', 'linkedin')).resolves.toMatchObject({ access_token: 'refreshed' });
  });
});

describe('executor contracts: a token read that could not answer is never browser / PLATFORM_NOT_CONNECTED', () => {
  const load = () => {
    let mod: any;
    jest.isolateModules(() => {
      jest.doMock('../../services/platformTokenService', () => ({
        getToken: jest.fn(async () => { const e = new Error('expired'); e.name = 'TokenTemporarilyUnavailableError'; throw e; }),
      }));
      jest.doMock('../../services/rpaWorker/rpaWorkerService', () => ({ executeRpaTask: jest.fn() }));
      jest.doMock('../../services/platformConnectors/linkedinConnector', () => ({ executeAction: jest.fn(async () => ({ success: true })) }), { virtual: false });
      mod = require('../../services/communityAiActionExecutorContracts');
    });
    return mod;
  };
  const action = { id: 'a1', tenant_id: 't', organization_id: 'org-1', platform: 'linkedin', action_type: 'like', target_id: 'urn:li:share:1', suggested_text: null, execution_mode: null } as any;

  it('CRITICAL: the mode probe throws CredentialsUnavailableError (it used to return "browser")', async () => {
    const { resolveExecutionMode, CredentialsUnavailableError } = load();
    await expect(resolveExecutionMode(action)).rejects.toBeInstanceOf(CredentialsUnavailableError);
  });
  it('CRITICAL: the API run answers the non-terminal credentials gate (it used to be PLATFORM_NOT_CONNECTED failed)', async () => {
    const { runApiExecution } = load();
    const r = await runApiExecution({ ...action, execution_mode: 'api' });
    expect(r).toMatchObject({ ok: false, status: 'blocked', reason: 'CREDENTIALS_UNAVAILABLE', response: { pre_send_unavailable: 'credentials' } });
    expect(r.error).not.toBe('PLATFORM_NOT_CONNECTED');
  });
});
