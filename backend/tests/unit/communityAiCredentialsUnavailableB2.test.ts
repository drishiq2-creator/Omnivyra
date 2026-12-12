/**
 * G pass (a) round 3 B-2 + round 4 BL-1 (2026-12-09): a token that cannot be READ is never "not connected".
 * Round 3: an unreadable OAuth config escaped refreshPlatformToken; getToken now keeps an UNEXPIRED token and throws
 * TokenTemporarilyUnavailableError for an expired one; the executor's mode probe / API run turn a throw into the
 * pre-send 'credentials' gate (never browser, never PLATFORM_NOT_CONNECTED).
 * Round 4: getToken still answered NULL (= not connected) on READ failures: user_company_roles / social_accounts
 * lookups, the token row read, a decrypt failure, an unreadable TPIG agreement. Each now throws TokenStoreReadError;
 * only a real EMPTY read answers null. Real platformTokenService / executor contracts; the DB answers (per read),
 * the decryptor, the TPIG decision and the refresh are fixtures.
 */
export {};

type Row = Record<string, any>;
let tokenRow: Row | null = null;
let refreshThrowsConfigUnreadable = false;
let refreshThrowsStateUnknown = false;
/** Which read fails (one at a time): the DB answers an error for it. */
let failRead: null | 'user_company_roles' | 'social_accounts:list' | 'social_accounts:token' = null;
/** Round 5: the postgrest-js blank-404 shape {status 204, data null, error null} for one read. */
let blank404: null | 'user_company_roles' | 'social_accounts:list' | 'social_accounts:token' = null;
let members: Row[] = [{ user_id: 'u-1' }];
let accounts: Row[] = [{ id: 'sa-1' }];
let tpigUnreadable = false;

jest.mock('@/config', () => ({ config: {} }), { virtual: true });
jest.mock('../../services/tpig/integrationGate', () => ({
  integrationUseDecision: jest.fn(async () => (tpigUnreadable
    ? { use: false, code: 'TPIG_AGREEMENT_UNREADABLE', reason: 'TPIG_AGREEMENT_UNREADABLE:community:linkedin' }
    : { use: true })),
  communityProviderKey: (p: string) => `community:${p}`,
}));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const b: any = { select: () => b, eq: () => b, in: () => b, or: () => b, order: () => b, limit: () => b, not: () => b };
    const singleAnswer = () => (table === 'social_accounts' && failRead === 'social_accounts:token'
      ? { data: null, error: { message: 'read failed' }, status: 500 }
      : table === 'social_accounts' && blank404 === 'social_accounts:token'
        ? { data: null, error: null, status: 204 }
        : { data: tokenRow, error: null, status: 200 });
    b.maybeSingle = async () => singleAnswer();
    // Round 5: present so a code path using .single() fails on BEHAVIOUR, never on a missing-method TypeError.
    b.single = async () => singleAnswer();
    b.then = (ok: any, ko: any) => Promise.resolve(
      table === 'user_company_roles'
        ? (failRead === 'user_company_roles' ? { data: null, error: { message: 'read failed' }, status: 500 }
          : blank404 === 'user_company_roles' ? { data: null, error: null, status: 204 } : { data: members, error: null, status: 200 })
        : table === 'social_accounts'
          ? (failRead === 'social_accounts:list' ? { data: null, error: { message: 'read failed' }, status: 500 }
            : blank404 === 'social_accounts:list' ? { data: null, error: null, status: 204 } : { data: accounts, error: null, status: 200 })
          : { data: [], error: null, status: 200 },
    ).then(ok, ko);
    return b;
  },
}));
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('../../auth/encryptionKeyRing', () => ({
  ...jest.requireActual('../../auth/encryptionKeyRing'),
  decryptWithKeyRing: (v: string) => { if (v === 'UNDECRYPTABLE') throw new Error('bad key'); return v.replace(/^enc:/, ''); },
}));
jest.mock('../../auth/tokenRefresh', () => ({
  refreshPlatformToken: async () => {
    if (refreshThrowsConfigUnreadable) {
      const { PlatformOAuthConfigUnreadableError } = jest.requireActual('../../services/platformOauthConfigService');
      throw new PlatformOAuthConfigUnreadableError('linkedin', 'read');
    }
    if (refreshThrowsStateUnknown) throw Object.assign(new Error('unknown'), { name: 'RefreshStateUnknownError' });
    return { access_token: 'refreshed', expires_at: new Date(Date.now() + 3_600_000).toISOString() };
  },
}));

import { getToken, TokenTemporarilyUnavailableError, TokenStoreReadError } from '../../services/platformTokenService';

const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
const row = (over: Row = {}) => ({ access_token: 'enc:still-valid', refresh_token: 'enc:r', token_expires_at: inMinutes(3), is_active: true, ...over });

beforeEach(() => {
  refreshThrowsConfigUnreadable = false; refreshThrowsStateUnknown = false;
  failRead = null; blank404 = null; tpigUnreadable = false;
  members = [{ user_id: 'u-1' }]; accounts = [{ id: 'sa-1' }];
  tokenRow = row();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('round 3: getToken across an OAuth config blip / an unknown refresh state', () => {
  it('CRITICAL: config blip + an UNEXPIRED token -> the existing token is returned (the action proceeds)', async () => {
    refreshThrowsConfigUnreadable = true;
    await expect(getToken('t', 'org-1', 'linkedin')).resolves.toMatchObject({ access_token: 'still-valid', social_account_id: 'sa-1' });
  });
  it('CRITICAL: config blip + an EXPIRED token -> TokenTemporarilyUnavailableError, never null', async () => {
    tokenRow = row({ token_expires_at: inMinutes(-10) });
    refreshThrowsConfigUnreadable = true;
    await expect(getToken('t', 'org-1', 'linkedin')).rejects.toBeInstanceOf(TokenTemporarilyUnavailableError);
  });
  it('round 4 NB-f: RefreshStateUnknownError + expired -> TokenTemporarilyUnavailableError naming the cause', async () => {
    tokenRow = row({ token_expires_at: inMinutes(-10) });
    refreshThrowsStateUnknown = true;
    await expect(getToken('t', 'org-1', 'linkedin')).rejects.toThrow(/refresh state unknown/);
  });
  it('CONTROL: a readable config refreshes as before', async () => {
    await expect(getToken('t', 'org-1', 'linkedin')).resolves.toMatchObject({ access_token: 'refreshed' });
  });
});

describe('round 4 BL-1: every READ failure throws (callers defer); only a real empty read is null', () => {
  it.each([
    ['the member read (user_company_roles)', () => { failRead = 'user_company_roles'; }, 'members'],
    ['the account lookup (social_accounts)', () => { failRead = 'social_accounts:list'; }, 'accounts'],
    ['the token row read', () => { failRead = 'social_accounts:token'; }, 'token_row'],
    ['a token that does not decrypt', () => { tokenRow = row({ access_token: 'UNDECRYPTABLE' }); }, 'token_decrypt'],
    ['an unreadable TPIG agreement', () => { tpigUnreadable = true; }, 'tpig_agreement'],
    // Round 5 BL-1 residual: the blank-404 shape (204, data null, error null) is a read failure, not "none".
    ['the member read answers a blank 404 (204)', () => { blank404 = 'user_company_roles'; }, 'members'],
    ['the account lookup answers a blank 404 (204)', () => { blank404 = 'social_accounts:list'; }, 'accounts'],
    ['the token row read answers a blank 404 (204)', () => { blank404 = 'social_accounts:token'; }, 'token_row'],
  ] as const)('CRITICAL: %s fails -> TokenStoreReadError, never null', async (_label, arrange, what) => {
    arrange();
    const p = getToken('t', 'org-1', 'linkedin');
    await expect(p).rejects.toBeInstanceOf(TokenStoreReadError);
    await expect(getToken('t', 'org-1', 'linkedin')).rejects.toMatchObject({ what });
  });
  it.each([
    ['no active member', () => { members = []; }],
    ['no connected account', () => { accounts = []; }],
    ['no token row', () => { tokenRow = null; }],
    ['a row with no stored access token', () => { tokenRow = row({ access_token: null }); }],
  ] as const)('CONTROL (real empty read): %s -> null (= not connected)', async (_label, arrange) => {
    arrange();
    await expect(getToken('t', 'org-1', 'linkedin')).resolves.toBeNull();
  });
});

describe('executor contracts: a token read that could not answer is never browser / PLATFORM_NOT_CONNECTED', () => {
  const load = () => {
    let mod: any;
    jest.isolateModules(() => {
      jest.doMock('../../services/platformTokenService', () => ({
        getToken: jest.fn(async () => { const e = new Error('read failed'); e.name = 'TokenStoreReadError'; throw e; }),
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
  });
});
