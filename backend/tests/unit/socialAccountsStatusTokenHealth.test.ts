/**
 * WP F2 (SH-6 surfacing): /api/social-accounts/status adds one normalised `token_health` word next to the raw
 * refresh_status, whose stored values are the upper-case CHECK set written by recordRefreshOutcome. 'retrying' is still
 * connected; only the provider's verdict (or exhausted retries) reads 'reconnect_required'. Raw refresh_status is
 * unchanged (additive field).
 */
export {};

type Row = Record<string, any>;
const mockRows: { social_accounts: Row[] } = { social_accounts: [] };
const mockUser: { id: string | null } = { id: null };

jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: any) => h }));
jest.mock('../../services/supabaseAuthService', () => ({
  getSupabaseUserFromRequest: async () => ({ user: mockUser.id ? { id: mockUser.id } : null }),
}));
jest.mock('../../services/rbacService', () => ({
  getUserRole: async () => ({ role: 'COMPANY_ADMIN' }),
  isPlatformSuperAdmin: async () => false,
}));
jest.mock('../../auth/tokenRefresh', () => ({ refreshExpiringSocialAccountsForCompany: jest.fn(async () => undefined) }));
jest.mock('../../auth/oauthCredentialResolver', () => ({ getOAuthCredentialsForPlatform: async () => null }));
jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: (table: string) => {
      const preds: Array<(r: Row) => boolean> = [];
      const c: any = {
        select: () => c,
        eq: (k: string, v: unknown) => { preds.push((r) => r[k] === v); return c; },
        is: (k: string, v: unknown) => { preds.push((r) => r[k] === v); return c; },
        not: () => c,
        then: (res: any, rej: any) => Promise.resolve({
          data: table === 'social_accounts' ? mockRows.social_accounts.filter((r) => preds.every((p) => p(r))) : [],
          error: null,
        }).then(res, rej),
      };
      return c;
    },
  },
}));

/* eslint-disable @typescript-eslint/no-var-requires */
const statusRoute = require('../../../pages/api/social-accounts/status');
/* eslint-enable @typescript-eslint/no-var-requires */
const handler = statusRoute.default;

const CO_A = '11111111-1111-4111-8111-111111111111';
const CO_B = '22222222-2222-4222-8222-222222222222';
const acct = (over: Row): Row => ({
  id: 'sa-A', platform: 'youtube', user_id: 'u-1', company_id: CO_A, is_active: true, access_token: 'at-A',
  token_expires_at: '2099-01-01T00:00:00.000Z', platform_user_id: 'yt-1', account_name: 'A', username: 'a', refresh_status: 'CONNECTED', ...over,
});

async function call(companyId: string) {
  let body: any;
  const res: any = { status: () => res, json: (b: unknown) => { body = b; return res; } };
  await handler({ method: 'GET', query: { companyId }, headers: {} }, res);
  return body;
}
const yt = (body: any) => body.accounts.find((a: any) => a.platform_key === 'youtube');

beforeEach(() => {
  mockUser.id = 'u-1';
  mockRows.social_accounts = [];
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('F2 /api/social-accounts/status token_health', () => {
  it.each([
    ['CONNECTED', 'ok'],
    ['REFRESH_FAILED_RETRYABLE', 'retrying'],
    ['TOKEN_EXPIRED', 'retrying'],
    ['PROVIDER_REAUTH_REQUIRED', 'reconnect_required'],
    ['REFRESH_FAILED_FATAL', 'operator_attention'],
    ['something-new', 'unknown'],
  ])('stored %s -> token_health %s (raw refresh_status kept)', async (stored, health) => {
    mockRows.social_accounts = [acct({ refresh_status: stored })];
    const row = yt(await call(CO_A));
    expect(row.connected).toBe(true); // scenario exists: the account row reached the response
    expect(row.refresh_status).toBe(stored);
    expect(row.token_health).toBe(health);
  });

  it('no account / null refresh_status -> unknown, never ok', async () => {
    mockRows.social_accounts = [acct({ refresh_status: null })];
    expect(yt(await call(CO_A)).token_health).toBe('unknown');
    mockRows.social_accounts = [];
    expect(yt(await call(CO_A)).token_health).toBe('unknown');
  });

  it('tenant: company B\'s rejected account never colours company A\'s health, and vice versa (paired)', async () => {
    mockRows.social_accounts = [
      acct({ id: 'sa-A', company_id: CO_A, refresh_status: 'CONNECTED' }),
      acct({ id: 'sa-B', company_id: CO_B, refresh_status: 'PROVIDER_REAUTH_REQUIRED' }),
    ];
    const a = yt(await call(CO_A));
    expect(a.social_account_id).toBe('sa-A');
    expect(a.token_health).toBe('ok');
    const b = yt(await call(CO_B));
    expect(b.social_account_id).toBe('sa-B');
    expect(b.token_health).toBe('reconnect_required');
  });
});
