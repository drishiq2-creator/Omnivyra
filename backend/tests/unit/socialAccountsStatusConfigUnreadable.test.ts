/**
 * G pass (a) round 2 NB-2 (2026-12-09): GET /api/social-accounts/status dropped the platform_oauth_configs read
 * error and turned a resolver throw into null (`.catch(() => null)`), so an unreadable config showed as "not
 * configured" ("Setup required" / "Not available"). Now such a platform carries oauth_config_unreadable:true and the
 * UI says the status could not be read. Unauthenticated caller (no account queries); DB / resolver are fixtures.
 */
let configsError: { message: string } | null = null;
let resolverThrows = false;

jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../services/supabaseAuthService', () => ({ getSupabaseUserFromRequest: jest.fn(async () => ({ user: null })) }));
jest.mock('../../services/rbacService', () => ({ getUserRole: jest.fn(), isPlatformSuperAdmin: jest.fn(async () => false) }));
jest.mock('../../auth/tokenRefresh', () => ({ refreshExpiringSocialAccountsForCompany: jest.fn() }));
jest.mock('../../auth/oauthCredentialResolver', () => ({
  getOAuthCredentialsForPlatform: jest.fn(async () => {
    if (resolverThrows) throw new Error('platform_oauth_configs read failed');
    return null; // genuinely not configured
  }),
}));
jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    from: () => {
      const b: any = { select: () => b, eq: () => b, is: () => b, not: () => b };
      b.then = (ok: any, ko: any) => Promise.resolve({ data: configsError ? null : [], error: configsError }).then(ok, ko);
      return b;
    },
  },
}));

import handler from '../../../pages/api/social-accounts/status';

const saved = { ...process.env };
async function status() {
  const res: any = { statusCode: 0, body: undefined };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (p: any) => { res.body = p; return res; };
  await handler({ method: 'GET', query: {}, headers: {} } as never, res);
  return res;
}
const byKey = (body: any) => Object.fromEntries((body.accounts as any[]).map((a) => [a.platform_key, a]));

beforeEach(() => {
  configsError = null; resolverThrows = false;
  process.env = { ...saved };
  for (const k of ['LINKEDIN_CLIENT_ID', 'TWITTER_CLIENT_ID', 'X_CLIENT_ID', 'YOUTUBE_CLIENT_ID', 'GOOGLE_CLIENT_ID']) delete process.env[k];
});
afterAll(() => { process.env = saved; });

describe('NB-2: status says "could not be read", never "not configured", on a read failure', () => {
  it('CRITICAL: the platform_oauth_configs read fails -> unconfigured platforms are flagged oauth_config_unreadable', async () => {
    configsError = { message: 'timeout' };
    const r = await status();
    expect(r.statusCode).toBe(200);
    expect(byKey(r.body).linkedin).toMatchObject({ oauth_configured: false, oauth_config_unreadable: true });
  });
  it('CRITICAL: the resolver throws for a platform -> that platform is flagged unreadable', async () => {
    resolverThrows = true;
    const r = await status();
    expect(byKey(r.body).linkedin).toMatchObject({ oauth_configured: false, oauth_config_unreadable: true });
  });
  it('CONTROL: a readable "no config" is not configured and NOT flagged unreadable', async () => {
    const r = await status();
    expect(byKey(r.body).linkedin).toMatchObject({ oauth_configured: false, oauth_config_unreadable: false });
  });
});
