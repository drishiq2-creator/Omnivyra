/**
 * WP F2 (SH-6 surfacing): /api/social-accounts/status adds one normalised `token_health` word next to the raw
 * refresh_status, whose stored values are the upper-case CHECK set written by recordRefreshOutcome. 'retrying' is still
 * connected; only the provider's verdict (or exhausted retries) reads 'reconnect_required'. Raw refresh_status is
 * unchanged (additive field).
 */
export {};

type Row = Record<string, any>;
const mockRows: { social_accounts: Row[] } = { social_accounts: [] };
const mockUser: { id: string | null; role: string } = { id: null, role: 'COMPANY_ADMIN' };

jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: any) => h }));
jest.mock('../../services/supabaseAuthService', () => ({
  getSupabaseUserFromRequest: async () => ({ user: mockUser.id ? { id: mockUser.id } : null }),
}));
jest.mock('../../services/rbacService', () => ({
  getUserRole: async () => ({ role: mockUser.role }),
  isPlatformSuperAdmin: async () => false,
}));
jest.mock('../../auth/tokenRefresh', () => ({ refreshExpiringSocialAccountsForCompany: jest.fn(async () => undefined) }));
jest.mock('../../auth/oauthCredentialResolver', () => ({ getOAuthCredentialsForPlatform: async () => null }));
jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: (table: string) => {
      const preds: Array<(r: Row) => boolean> = [];
      let sort: { col: string; asc: boolean } | null = null;
      const c: any = {
        order: (col: string, o?: { ascending?: boolean }) => { sort = { col, asc: o?.ascending !== false }; return c; },
        select: () => c,
        eq: (k: string, v: unknown) => { preds.push((r) => r[k] === v); return c; },
        is: (k: string, v: unknown) => { preds.push((r) => r[k] === v); return c; },
        not: () => c,
        then: (res: any, rej: any) => Promise.resolve({
          data: table === 'social_accounts'
            ? (() => {
              const out = mockRows.social_accounts.filter((r) => preds.every((p) => p(r)));
              const srt = sort;
              if (srt) out.sort((x, y) => (String(x[srt.col]) < String(y[srt.col]) ? -1 : String(x[srt.col]) > String(y[srt.col]) ? 1 : 0) * (srt.asc ? 1 : -1));
              return out;
            })()
            : [],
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
  mockUser.role = 'COMPANY_ADMIN';
  mockRows.social_accounts = [];
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('F2 /api/social-accounts/status token_health', () => {
  it.each([
    ['CONNECTED', 'ok'],
    ['REFRESH_FAILED_RETRYABLE', 'retrying'],
    ['TOKEN_EXPIRED', 'retrying'],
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

  it('tenant: company B\'s failing account never colours company A\'s health, and vice versa (paired)', async () => {
    mockRows.social_accounts = [
      acct({ id: 'sa-A', company_id: CO_A, refresh_status: 'CONNECTED' }),
      acct({ id: 'sa-B', company_id: CO_B, refresh_status: 'REFRESH_FAILED_FATAL' }),
    ];
    const a = yt(await call(CO_A));
    expect(a.social_account_id).toBe('sa-A');
    expect(a.token_health).toBe('ok');
    const b = yt(await call(CO_B));
    expect(b.social_account_id).toBe('sa-B');
    expect(b.token_health).toBe('operator_attention');
  });

  // A PARKED account is inactive (recordRefreshOutcome sets is_active=false with PROVIDER_REAUTH_REQUIRED), so it is
  // never an active row. This route loads an inactive row only for Threads; that row must carry its health.
  // Threads is listed only for SUPER_ADMIN callers (HIDE_FROM_COMPANY_ADMIN).
  const threads = (body: any) => body.accounts.find((a: any) => a.platform_key === 'threads');
  it('a parked (inactive) Threads account reads reconnect_required, not unknown', async () => {
    mockUser.role = 'SUPER_ADMIN';
    mockRows.social_accounts = [acct({ id: 'sa-th-A', platform: 'threads', is_active: false, refresh_status: 'PROVIDER_REAUTH_REQUIRED' })];
    const row = threads(await call(CO_A));
    expect(row.connection_status).toBe('disconnected'); // scenario exists: the inactive row reached the response
    expect(row.social_account_id).toBe('sa-th-A');
    expect(row.token_health).toBe('reconnect_required');
  });
  it('tenant: company B\'s parked Threads row never reaches company A (paired)', async () => {
    mockUser.role = 'SUPER_ADMIN';
    mockRows.social_accounts = [acct({ id: 'sa-th-B', platform: 'threads', company_id: CO_B, is_active: false, refresh_status: 'PROVIDER_REAUTH_REQUIRED' })];
    const a = threads(await call(CO_A));
    expect(a.social_account_id).toBeNull();
    expect(a.token_health).toBe('unknown');
    const b = threads(await call(CO_B));
    expect(b.social_account_id).toBe('sa-th-B');
    expect(b.token_health).toBe('reconnect_required');
  });
  it('tokenHealth maps PROVIDER_REAUTH_REQUIRED to reconnect_required (pure mapping)', () => {
    expect(statusRoute.tokenHealth('PROVIDER_REAUTH_REQUIRED')).toBe('reconnect_required');
  });

  describe('parked accounts on ANY platform (inactive read is platform-generic, company-scoped like the active read)', () => {
    it('a parked (inactive) YouTube row in company A reads reconnect_required, not unknown', async () => {
      mockRows.social_accounts = [acct({ id: 'sa-yt-parked', is_active: false, refresh_status: 'PROVIDER_REAUTH_REQUIRED' })];
      const row = yt(await call(CO_A));
      expect(row.connected).toBe(false); // scenario exists: no active row, only the parked one
      expect(row.token_health).toBe('reconnect_required');
    });
    it('a parked (inactive) LinkedIn row reads its real health on the user-scoped path (no company id)', async () => {
      mockRows.social_accounts = [acct({ id: 'sa-li-parked', platform: 'linkedin', company_id: null, is_active: false, refresh_status: 'REFRESH_FAILED_FATAL' })];
      const row = (await call('not-a-uuid')).accounts.find((a: any) => a.platform_key === 'linkedin');
      expect(row.connected).toBe(false);
      expect(row.token_health).toBe('operator_attention');
    });
    it("tenant: company A never receives company B's parked row; B receives its own (paired)", async () => {
      mockRows.social_accounts = [acct({ id: 'sa-yt-B', company_id: CO_B, is_active: false, refresh_status: 'PROVIDER_REAUTH_REQUIRED' })];
      const a = yt(await call(CO_A));
      expect(a.token_health).toBe('unknown');
      expect(a.social_account_id).toBeNull();
      expect(JSON.stringify(a)).not.toContain('sa-yt-B');
      const b = yt(await call(CO_B));
      expect(b.token_health).toBe('reconnect_required');
    });
    it('control: an ACTIVE row still wins over a parked one, and non-Threads display fields are unchanged', async () => {
      mockRows.social_accounts = [
        acct({ id: 'sa-yt-live', refresh_status: 'REFRESH_FAILED_FATAL' }),
        acct({ id: 'sa-yt-old', is_active: false, refresh_status: 'PROVIDER_REAUTH_REQUIRED' }),
      ];
      const live = yt(await call(CO_A));
      expect(live).toMatchObject({ connected: true, connection_status: 'connected', social_account_id: 'sa-yt-live', token_health: 'operator_attention' });
      mockRows.social_accounts = [acct({ id: 'sa-yt-old', is_active: false, refresh_status: 'PROVIDER_REAUTH_REQUIRED' })];
      // Only Threads ever reported 'disconnected' from an inactive row; other platforms keep 'not_connected'.
      expect(yt(await call(CO_A))).toMatchObject({ connection_status: 'not_connected', social_account_id: null, account_name: null });
    });
  });

  describe('newest parked row wins (inactive read ordered by updated_at desc)', () => {
    const older = { id: 'sa-yt-old', is_active: false, refresh_status: 'PROVIDER_REAUTH_REQUIRED', updated_at: '2026-01-01T00:00:00Z' };
    const newer = { id: 'sa-yt-new', is_active: false, refresh_status: 'REFRESH_FAILED_FATAL', updated_at: '2026-06-01T00:00:00Z' };
    it('two parked rows on one platform, OLDER stored first: the newest one decides token_health', async () => {
      mockRows.social_accounts = [acct(older), acct(newer)];
      expect(yt(await call(CO_A)).token_health).toBe('operator_attention');
    });
    it('same on the user-scoped (no company) path', async () => {
      mockRows.social_accounts = [acct({ ...older, company_id: null }), acct({ ...newer, company_id: null })];
      expect(yt(await call('not-a-uuid')).token_health).toBe('operator_attention');
    });
    it('control: newest stored first already -> unchanged answer', async () => {
      mockRows.social_accounts = [acct(newer), acct(older)];
      expect(yt(await call(CO_A)).token_health).toBe('operator_attention');
    });
    it("tenant: company B's NEWER parked row never wins for company A (paired)", async () => {
      mockRows.social_accounts = [acct(older), acct({ ...newer, id: 'sa-yt-B', company_id: CO_B })];
      expect(yt(await call(CO_A)).token_health).toBe('reconnect_required');
      expect(yt(await call(CO_B)).token_health).toBe('operator_attention');
    });
  });
});
