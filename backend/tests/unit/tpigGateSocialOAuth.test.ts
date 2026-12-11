/**
 * TPIG Phase B, WS-C - categories 1 (social OAuth) and 2 (Community-AI connectors), BEHAVIOURAL.
 *
 * Every start route and every callback runs for real; the central gate (governanceService) runs for real. Only the
 * identity/session layer, the OAuth state codec, the credential resolver, the database and `fetch` are doubled, plus
 * the two TPIG inputs (ledger read + catalogue).
 *
 * Per entry point:
 *   - mode unset            -> today's behaviour (start: the same provider redirect with the same scope string;
 *                              callback: proceeds to the credential lookup) and the TPIG ledger/catalogue are NEVER read;
 *   - enforce, no acceptance -> 403 INTEGRATION_AGREEMENT_REQUIRED; no redirect, no credential lookup, no fetch,
 *                              no database touch, no token saved;
 *   - enforce, accepted      -> proceeds exactly as in mode unset;
 *   - enforce, unreadable    -> 503 INTEGRATION_AGREEMENT_UNREADABLE.
 * Callbacks are invoked DIRECTLY (no start route ran): the gate at the callback is what stops them.
 */
import {
  ORG, USER, approvedCatalogue, ledgerAccepting, mockReq, mockRes, setTpigMode,
} from '../helpers/tpigGateHarness';

jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('@/config', () => ({ config: { DEV_USER_ID: '', NODE_ENV: 'test', META_DEBUG: false, OAUTH_STATE_HMAC_KEY: 'tpig-ws-c-test' } }));
jest.mock('../../services/supabaseAuthService', () => ({
  getSupabaseUserFromRequest: jest.fn(async () => ({ user: { id: '33333333-3333-4333-8333-333333333333' }, error: null })),
}));
jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: jest.fn(async () => true) }));
jest.mock('../../auth/oauthCredentialResolver', () => ({ getOAuthCredentialsForPlatform: jest.fn() }));
jest.mock('../../auth/oauthState', () => ({ encodeOAuthState: jest.fn(() => 'STATE'), decodeOAuthState: jest.fn() }));
jest.mock('../../security/TenantGuard', () => ({ assertTenantAccess: jest.fn(async () => ({ ok: true })) }));
jest.mock('../../auth/getBaseUrl', () => ({ getBaseUrl: () => 'http://localhost:3000' }));
jest.mock('../../auth/oauthRedirectBase', () => ({ getOAuthRedirectBase: () => 'http://127.0.0.1:3000' }));
jest.mock('../../auth/getCanonicalOAuthRedirectUri', () => ({
  getCanonicalOAuthRedirectUri: (p: string) => `http://localhost:3000/api/auth/${p}/callback`,
}));
jest.mock('../../auth/oauthTelemetry', () => ({ logOAuthEvent: jest.fn(), safeHost: () => 'localhost' }));
jest.mock('../../services/platformTokenService', () => ({ saveToken: jest.fn(async () => undefined) }));
jest.mock('../../services/earnCreditsService', () => ({ checkAndGrantSetupCredits: jest.fn(async () => undefined) }));
jest.mock('../../db/supabaseClient', () => ({
  supabase: { from: jest.fn(() => { throw new Error('database touched'); }), rpc: jest.fn() },
}));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: jest.fn(() => { throw new Error('database touched'); }),
  ownedDbRpc: jest.fn(),
}));
jest.mock('../../../pages/api/community-ai/connectors/utils', () => ({
  requireManageConnectors: jest.fn(async () => ({ userId: '33333333-3333-4333-8333-333333333333' })),
  readConnectorOAuthState: jest.fn(() => ({
    ok: true, tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '11111111-1111-4111-8111-111111111111',
    returnTo: '/community-ai/connectors', stateUserId: '33333333-3333-4333-8333-333333333333',
  })),
  mintConnectorOAuthState: jest.fn(() => 'STATE'),
  getCommunityAiConnectorCallbackUrl: (p: string) => `http://localhost:3000/api/community-ai/connectors/${p}/callback`,
  withQuery: (p: string) => p,
  CONNECTOR_DEFAULT_RETURN: '/community-ai/connectors',
}));
jest.mock('../../services/tpig/integrationAgreementLedger', () => ({
  ...jest.requireActual('../../services/tpig/integrationAgreementLedger'),
  readTpigRows: jest.fn(),
}));
jest.mock('../../services/tpig/agreementCatalogue', () => {
  const actual = jest.requireActual('../../services/tpig/agreementCatalogue');
  return { ...actual, getAgreementCatalogue: jest.fn(() => actual.getAgreementCatalogue()) };
});

/* eslint-disable @typescript-eslint/no-var-requires */
const ledger = require('../../services/tpig/integrationAgreementLedger');
const catalogue = require('../../services/tpig/agreementCatalogue');
const { agreementKeyFor, resolveProvider } = catalogue;
const gov = require('../../services/tpig/governanceService');
const { getOAuthCredentialsForPlatform } = require('../../auth/oauthCredentialResolver');
const { decodeOAuthState } = require('../../auth/oauthState');
const { saveToken } = require('../../services/platformTokenService');
const { supabase } = require('../../db/supabaseClient');
const { ownedDbTable } = require('../../db/writeOwner');
const { LEDGER_UNREADABLE } = jest.requireActual('../../services/tpig/integrationAgreementLedger');
/* eslint-enable @typescript-eslint/no-var-requires */

const fetchMock = jest.fn(async () => { throw new Error('provider contacted'); });
beforeAll(() => { (global as any).fetch = fetchMock; });
afterAll(() => setTpigMode(undefined));

const CAT = approvedCatalogue();
// restoreMocks is on (jest.config.js): the pass-through spy is re-created before every test.
let assertSpy: jest.SpyInstance;

type Case = {
  name: string; mod: string; kind: 'start' | 'callback'; providers: string[];
  query?: Record<string, string>; flow?: string;
  /** start only: provider URL prefix + the exact scope literal the route sent before WS-C. */
  url?: string; scope?: string;
};
const CO = { companyId: ORG };
const TQ = { tenant_id: ORG, organization_id: ORG };
const FB = 'pages_show_list,pages_read_engagement,pages_manage_posts,pages_manage_engagement,business_management,public_profile';
const YT = 'openid email profile https://www.googleapis.com/auth/youtube https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.force-ssl';
const CASES: Case[] = [
  // ── 1. social OAuth starts (before the provider redirect) ──
  { name: 'start linkedin', mod: 'auth/linkedin', kind: 'start', providers: ['social:linkedin'], query: CO, url: 'https://www.linkedin.com/oauth/v2/authorization?', scope: 'openid profile email w_member_social' },
  { name: 'start x', mod: 'auth/x', kind: 'start', providers: ['social:x'], query: CO, url: 'https://twitter.com/i/oauth2/authorize?', scope: 'tweet.read tweet.write media.write users.read like.write follows.write offline.access' },
  { name: 'start youtube', mod: 'auth/youtube', kind: 'start', providers: ['social:youtube'], query: CO, url: 'https://accounts.google.com/o/oauth2/v2/auth?', scope: YT },
  { name: 'start instagram (+threads)', mod: 'auth/instagram', kind: 'start', providers: ['social:instagram', 'social:threads'], query: CO, url: 'https://www.facebook.com/v22.0/dialog/oauth?', scope: 'pages_show_list,pages_read_engagement,instagram_basic,instagram_manage_insights,instagram_content_publish,business_management' },
  { name: 'start facebook', mod: 'auth/facebook/index', kind: 'start', providers: ['social:facebook'], query: CO, url: 'https://www.facebook.com/v22.0/dialog/oauth?', scope: FB },
  { name: 'start pinterest', mod: 'auth/pinterest/index', kind: 'start', providers: ['social:pinterest'], query: CO, url: 'https://www.pinterest.com/oauth/?', scope: 'boards:read,pins:read,pins:write,user_accounts:read' },
  { name: 'start tiktok', mod: 'auth/tiktok/index', kind: 'start', providers: ['social:tiktok'], query: CO, url: 'https://www.tiktok.com/v2/auth/authorize?', scope: 'user.info.basic,video.list,video.upload' },
  // ── 1. social OAuth callbacks (before the token exchange / persistence), reached directly ──
  { name: 'callback linkedin', mod: 'auth/linkedin/callback', kind: 'callback', providers: ['social:linkedin'] },
  { name: 'callback x', mod: 'auth/x/callback', kind: 'callback', providers: ['social:x'] },
  { name: 'callback youtube', mod: 'auth/youtube/callback', kind: 'callback', providers: ['social:youtube'] },
  { name: 'callback instagram (+threads)', mod: 'auth/instagram/callback', kind: 'callback', providers: ['social:instagram', 'social:threads'] },
  { name: 'callback facebook', mod: 'auth/facebook/callback', kind: 'callback', providers: ['social:facebook'] },
  { name: 'callback pinterest', mod: 'auth/pinterest/callback', kind: 'callback', providers: ['social:pinterest'] },
  { name: 'callback tiktok', mod: 'auth/tiktok/callback', kind: 'callback', providers: ['social:tiktok'] },
  { name: 'callback spotify', mod: 'auth/spotify/callback', kind: 'callback', providers: ['social:spotify'] },
  // ── 2. community-ai connectors: starts ──
  { name: 'connector start linkedin', mod: 'community-ai/connectors/linkedin/auth', kind: 'start', providers: ['community:linkedin', 'social:linkedin'], query: TQ, url: 'https://www.linkedin.com/oauth/v2/authorization?', scope: 'openid profile email w_member_social' },
  { name: 'connector start x', mod: 'community-ai/connectors/x/auth', kind: 'start', providers: ['community:x', 'social:x'], query: TQ, url: 'https://twitter.com/i/oauth2/authorize?', scope: 'tweet.read tweet.write users.read like.write follows.write offline.access' },
  { name: 'connector start youtube', mod: 'community-ai/connectors/youtube/auth', kind: 'start', providers: ['community:youtube', 'social:youtube'], query: TQ, url: 'https://accounts.google.com/o/oauth2/v2/auth?', scope: YT },
  { name: 'connector start reddit', mod: 'community-ai/connectors/reddit/auth', kind: 'start', providers: ['community:reddit', 'social:reddit'], query: TQ, url: 'https://www.reddit.com/api/v1/authorize?', scope: 'identity read submit vote subscribe' },
  { name: 'connector start meta', mod: 'community-ai/connectors/meta/auth', kind: 'start', providers: ['community:meta', 'social:facebook'], query: TQ, url: 'https://www.facebook.com/v22.0/dialog/oauth?', scope: FB },
  // ── 2. community-ai connectors: callbacks (direct) ──
  { name: 'connector callback meta', mod: 'community-ai/connectors/meta/callback', kind: 'callback', providers: ['community:meta', 'social:facebook'] },
  { name: 'connector callback reddit', mod: 'community-ai/connectors/reddit/callback', kind: 'callback', providers: ['community:reddit', 'social:reddit'] },
  { name: 'connector callback linkedin', mod: 'community-ai/connectors/linkedin/callback', kind: 'callback', providers: ['community:linkedin', 'social:linkedin'] },
  // ── 2. the community-ai flow finishing on the SHARED social callbacks ──
  { name: 'shared callback linkedin (community flow)', mod: 'auth/linkedin/callback', kind: 'callback', flow: 'community-ai', providers: ['social:linkedin', 'community:linkedin'] },
  { name: 'shared callback x (community flow)', mod: 'auth/x/callback', kind: 'callback', flow: 'community-ai', providers: ['social:x', 'community:x'] },
  { name: 'shared callback youtube (community flow)', mod: 'auth/youtube/callback', kind: 'callback', flow: 'community-ai', providers: ['social:youtube', 'community:youtube'] },
];

async function run(c: Case) {
  (decodeOAuthState as jest.Mock).mockReturnValue({
    valid: true, companyId: ORG, userId: USER, returnTo: '/back', flow: c.flow, tenantId: c.flow ? ORG : undefined,
  });
  (getOAuthCredentialsForPlatform as jest.Mock).mockImplementation(async () =>
    c.kind === 'start' ? { client_id: 'cid', client_secret: 'csec', source: 'test' } : null);
  const handler = require(`../../../pages/api/${c.mod}`).default;
  const res = mockRes();
  await handler(mockReq({ query: { code: 'auth-code', state: 'STATE', ...(c.query ?? {}) } }), res);
  return res;
}

function expectProceeded(c: Case, res: any) {
  expect(res.body?.error).not.toBe('INTEGRATION_AGREEMENT_REQUIRED');
  expect(getOAuthCredentialsForPlatform).toHaveBeenCalled();
  if (c.kind === 'start') {
    expect(String(res.redirectUrl)).toContain(c.url);
    // Byte-for-byte the scope string the route sent before WS-C.
    expect(new URL(String(res.redirectUrl)).searchParams.get('scope')).toBe(c.scope);
  }
}
/**
 * The refusal answer: a START route answers the central JSON (403/503); a CALLBACK (SF-3) redirects to its own error
 * destination with the machine code and provider, like its other failures - never raw JSON.
 */
function expectRefused(c: Case, res: any, code: 'INTEGRATION_AGREEMENT_REQUIRED' | 'INTEGRATION_AGREEMENT_UNREADABLE', provider?: string) {
  // Starts AND callbacks are browser GETs: both redirect (SF-3) - starts to their error page, callbacks to errDest.
  {
    expect(res.statusCode).toBe(302);
    expect(res.body).toBeUndefined();
    const url = new URL(String(res.redirectUrl), 'http://x.test');
    const home = c.mod.startsWith('community-ai/') ? '/community-ai/connectors' : (c.kind === 'start' ? '/social-platforms' : '/back');
    if (!c.flow) expect(url.pathname).toBe(home);
    expect(url.hostname).toBe('x.test'); // same-origin path, never the provider
    expect(url.searchParams.get('code')).toBe(code);
    if (provider) expect(url.searchParams.get('provider')).toBe(provider);
    expect(url.searchParams.get('error')).toBeTruthy();
  }
}

function expectNothingDone(res: any) {
  expect(getOAuthCredentialsForPlatform).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(saveToken).not.toHaveBeenCalled();
  expect(supabase.from).not.toHaveBeenCalled();
  expect(ownedDbTable).not.toHaveBeenCalled();
}

beforeEach(() => {
  assertSpy = jest.spyOn(gov, 'assertIntegrationAgreement');
  setTpigMode(undefined);
  ledger.readTpigRows.mockReset();
  catalogue.getAgreementCatalogue.mockReset();
  catalogue.getAgreementCatalogue.mockReturnValue(CAT);
});

describe.each(CASES)('$name', (c) => {
  it('mode unset: behaves as today and the TPIG ledger/catalogue are never read', async () => {
    const res = await run(c);
    expectProceeded(c, res);
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
    expect(catalogue.getAgreementCatalogue).not.toHaveBeenCalled();
    // The central gate IS called with exactly this entry point's providers (and answers 'off').
    expect(assertSpy.mock.calls.map((a: any[]) => a[0].providerKey)).toEqual(c.providers);
    for (const a of assertSpy.mock.calls) expect((a as any[])[0].organizationId).toBe(ORG);
  });

  it('enforce, no acceptance: 403 INTEGRATION_AGREEMENT_REQUIRED and nothing is done', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    const res = await run(c);
    expectRefused(c, res, 'INTEGRATION_AGREEMENT_REQUIRED', c.providers[0]);
    expect(new URL(String(res.redirectUrl), 'http://x.test').searchParams.get('state')).toBe('required');
    expectNothingDone(res);
  });

  it('enforce, accepted: proceeds exactly as in mode unset (failing control for the refusal above)', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, 'all'));
    const res = await run(c);
    expectProceeded(c, res);
    expect(ledger.readTpigRows).toHaveBeenCalledTimes(c.providers.length);
  });

  if (c.providers.length > 1) {
    // P1b (CT decision A): providers decided under the SAME agreement key (the social umbrella: community:linkedin +
    // social:linkedin) are covered by ONE acceptance; providers under DIFFERENT keys each stay required.
    const keyOf = (k: string) => agreementKeyFor(CAT, resolveProvider(CAT, k)!);
    if (keyOf(c.providers[0]) === keyOf(c.providers[1])) {
      it('enforce, the shared umbrella accepted once (via the first provider): proceeds for both (P1b, one acceptance)', async () => {
        setTpigMode('enforce');
        ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, [c.providers[0]]));
        const res = await run(c);
        expectProceeded(c, res);
      });
      it('enforce, nothing accepted: refused (control - the umbrella is still required)', async () => {
        setTpigMode('enforce');
        ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['crm:hubspot']));
        const res = await run(c);
        expectRefused(c, res, 'INTEGRATION_AGREEMENT_REQUIRED', c.providers[0]);
        expectNothingDone(res);
      });
    } else {
      it('enforce, only the first provider accepted: refused naming the second (every provider is required)', async () => {
        setTpigMode('enforce');
        ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, [c.providers[0]]));
        const res = await run(c);
        expectRefused(c, res, 'INTEGRATION_AGREEMENT_REQUIRED', c.providers[1]);
        expectNothingDone(res);
      });
    }
  }

  it('enforce, ledger unreadable: 503 INTEGRATION_AGREEMENT_UNREADABLE (never "not accepted")', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockResolvedValue(LEDGER_UNREADABLE);
    const res = await run(c);
    expectRefused(c, res, 'INTEGRATION_AGREEMENT_UNREADABLE');
    expectNothingDone(res);
  });
});

// G S2 on P1b: the multi-provider branches above must never run zero cases silently. Today every two-provider route
// pairs providers under the SAME umbrella (social + community / Instagram + Threads), so the "every provider
// required" branch is exercised by a SYNTHETIC cross-key request through the same adapter the routes use.
describe('multi-provider coverage (G S2): branch counts are pinned; the cross-key rule is exercised', () => {
  const keyOf = (k: string) => agreementKeyFor(CAT, resolveProvider(CAT, k)!);
  const multi = CASES.filter((c) => c.providers.length > 1);
  it('13 two-provider routes share the social umbrella; 0 pair different agreement keys (update this pin when a route changes)', () => {
    expect(multi.filter((c) => keyOf(c.providers[0]) === keyOf(c.providers[1])).length).toBe(13);
    expect(multi.filter((c) => keyOf(c.providers[0]) !== keyOf(c.providers[1])).length).toBe(0);
  });
  it('SYNTHETIC [social:x, crm:hubspot]: social accepted, crm not -> refused naming crm:hubspot (every key is required)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { assertIntegrationAgreements } = require('../../services/tpig/integrationGate');
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['social:x']));
    const e = await assertIntegrationAgreements([
      { organizationId: ORG, providerKey: 'social:x' }, { organizationId: ORG, providerKey: 'crm:hubspot' },
    ]).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(gov.TpigAgreementRequired);
    expect((e as { decision: { providerKey: string; state: string } }).decision).toMatchObject({ providerKey: 'crm:hubspot', state: 'required' });
  });
  it('CONTROL: both accepted -> passes', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { assertIntegrationAgreements } = require('../../services/tpig/integrationGate');
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['social:x', 'crm:hubspot']));
    await expect(assertIntegrationAgreements([
      { organizationId: ORG, providerKey: 'social:x' }, { organizationId: ORG, providerKey: 'crm:hubspot' },
    ])).resolves.toBeUndefined();
  });
});

describe('scopes: the start route passes the scopes it requests', () => {
  it('an acceptance that does not cover a requested scope is refused with missingScopes', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, 'all', ['openid', 'profile', 'email']));
    const res = await run(CASES[0]);
    const u = new URL(String(res.redirectUrl), 'http://x.test');
    expect([u.pathname, u.searchParams.get('state'), u.searchParams.get('missing_scopes')]).toEqual(['/social-platforms', 'scope_not_accepted', 'w_member_social']);
  });
  it('observe mode: decides and logs, never blocks', async () => {
    setTpigMode('observe');
    const info = jest.spyOn(console, 'info').mockImplementation(() => undefined);
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    const res = await run(CASES[0]);
    expectProceeded(CASES[0], res);
    expect(ledger.readTpigRows).toHaveBeenCalled();
    info.mockRestore();
  });
});

describe('persistence backstops (shared seams)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { dualWriteSocialAccount } = require('../../auth/tokenStore');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { syncInstagramAndThreadsFromMeta } = require('../../services/metaDerivedAccountsService');
  const dw = (companyId: string) => dualWriteSocialAccount({
    userId: USER, companyId, platform: 'twitter', platformUserId: 'p1', accountName: 'n', token: { access_token: 'at' },
  });

  it('dualWriteSocialAccount, enforce + no acceptance: throws the central refusal before any read/write (never swallowed)', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    await expect(dw(ORG)).rejects.toBeInstanceOf(gov.TpigAgreementRequired);
    expect(ownedDbTable).not.toHaveBeenCalled();
    // 'twitter' (legacy spelling) is gated as social:x
    expect(assertSpy.mock.calls[0][0]).toMatchObject({ organizationId: ORG, providerKey: 'social:x' });
  });
  it('dualWriteSocialAccount, enforce + accepted: reaches the database (control)', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, 'all'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await dw(ORG);
    expect(ownedDbTable).toHaveBeenCalled();
    warn.mockRestore();
  });
  it('dualWriteSocialAccount, mode unset: unchanged (reaches the database, ledger never read)', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await dw(ORG);
    expect(ownedDbTable).toHaveBeenCalled();
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  const sync = () => syncInstagramAndThreadsFromMeta({ userId: USER, companyId: ORG, accessToken: 't', expiresAt: '2030-01-01T00:00:00Z', permissions: [] });
  // P1b NAMED SEMANTIC CHANGE (CT decision A, reverses D-5 for social): this used to accept social:instagram ONLY and
  // expect Threads refused. Under the umbrella an Instagram acceptance IS the social acceptance, so Threads is covered.
  // The refusal is now driven by having NO social acceptance (only a crm one: cross-category never opens social).
  it('syncInstagramAndThreadsFromMeta, enforce + no social acceptance (crm only): refused before Meta is called', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['crm:hubspot']));
    await expect(sync()).rejects.toMatchObject({ decision: expect.objectContaining({ state: 'required' }) });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('syncInstagramAndThreadsFromMeta, enforce + the umbrella accepted via Instagram: Threads is covered, Meta is called (P1b)', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['social:instagram']));
    await expect(sync()).rejects.toThrow('provider contacted');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('syncInstagramAndThreadsFromMeta, mode unset / enforce accepted: Meta is called (controls)', async () => {
    await expect(sync()).rejects.toThrow('provider contacted');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, 'all'));
    await expect(sync()).rejects.toThrow('provider contacted');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
