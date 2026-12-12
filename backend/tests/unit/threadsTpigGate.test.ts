/**
 * TH-01 TPIG fix (CT 2026-12-11, PR #525 CI): Threads' own OAuth goes through THE central integration-agreement gate,
 * BEHAVIOURAL (the matrix rows in tpigGateEntryPointMatrix.test.ts pin the call order; this proves the effect).
 *
 *   - start route       : gate before the provider redirect;
 *   - callback          : gate before the Threads app credentials / token exchange;
 *   - persistThreadsConnection (the persistence seam, it saves via setToken): gate before ANY social_accounts read
 *     or write - the backstop the matrix scan "no ungated caller" requires, like dualWriteSocialAccount.
 *
 * The central gate (governanceService) runs for real; only the ledger read, the catalogue, the session, the OAuth
 * state codec, the Threads app config read, the database and `fetch` are doubled.
 */
import {
  ORG, USER, ALL_REQUESTED_SCOPES, approvedCatalogue, ledgerAccepting, mockReq, mockRes, setTpigMode,
} from '../helpers/tpigGateHarness';

jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('@/config', () => ({ config: { DEV_USER_ID: '', NODE_ENV: 'test', OAUTH_STATE_HMAC_KEY: 'th01-tpig-test' } }));
jest.mock('../../services/supabaseAuthService', () => ({
  getSupabaseUserFromRequest: jest.fn(async () => ({ user: { id: '33333333-3333-4333-8333-333333333333' }, error: null })),
}));
jest.mock('../../services/userContextService', () => ({ enforceCompanyAccess: jest.fn(async () => true) }));
jest.mock('../../auth/oauthState', () => ({ encodeOAuthState: jest.fn(() => 'STATE'), decodeOAuthState: jest.fn() }));
jest.mock('../../security/TenantGuard', () => ({ assertTenantAccess: jest.fn(async () => ({ ok: true })) }));
jest.mock('../../auth/getCanonicalOAuthRedirectUri', () => ({
  getCanonicalOAuthRedirectUri: (p: string) => `http://localhost:3000/api/auth/${p}/callback`,
}));
jest.mock('../../auth/oauthTelemetry', () => ({ logOAuthEvent: jest.fn(), safeHost: () => 'localhost' }));
jest.mock('../../services/platformOauthConfigService', () => ({ getPlatformOAuthConfig: jest.fn() }));
jest.mock('../../auth/tokenStore', () => ({
  setToken: jest.fn(async () => undefined),
  encryptTokenColumns: jest.fn(() => ({ access_token: 'enc' })),
}));
jest.mock('../../auth/oauthScopePersistence', () => ({ persistGrantedScopes: jest.fn(async () => ({ persisted: true })) }));
jest.mock('../../db/supabaseClient', () => ({
  supabase: { from: jest.fn(() => { throw new Error('database touched'); }), rpc: jest.fn() },
}));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: jest.fn(() => { throw new Error('database touched'); }),
  ownedDbRpc: jest.fn(),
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
const gov = require('../../services/tpig/governanceService');
const { decodeOAuthState } = require('../../auth/oauthState');
const { getPlatformOAuthConfig } = require('../../services/platformOauthConfigService');
const { setToken } = require('../../auth/tokenStore');
const { supabase } = require('../../db/supabaseClient');
const { LEDGER_UNREADABLE } = jest.requireActual('../../services/tpig/integrationAgreementLedger');
const threadsOAuthService = require('../../services/threadsOAuthService');
const { persistThreadsConnection, THREADS_OAUTH_SCOPES } = threadsOAuthService;
const startHandler = require('../../../pages/api/auth/threads').default;
const callbackHandler = require('../../../pages/api/auth/threads/callback').default;
/* eslint-enable @typescript-eslint/no-var-requires */

const fetchMock = jest.fn(async () => { throw new Error('provider contacted'); });
beforeAll(() => { (global as any).fetch = fetchMock; });
afterAll(() => setTpigMode(undefined));

const CAT = approvedCatalogue();
/** An acceptance that covers the scopes the Threads start route requests. */
const THREADS_ACCEPTED_SCOPES = [...ALL_REQUESTED_SCOPES, ...THREADS_OAUTH_SCOPES];
let assertSpy: jest.SpyInstance;

beforeEach(() => {
  assertSpy = jest.spyOn(gov, 'assertIntegrationAgreement');
  setTpigMode(undefined);
  ledger.readTpigRows.mockReset();
  catalogue.getAgreementCatalogue.mockReset();
  catalogue.getAgreementCatalogue.mockReturnValue(CAT);
  (getPlatformOAuthConfig as jest.Mock).mockReset();
  (getPlatformOAuthConfig as jest.Mock).mockResolvedValue({ platform: 'threads', client_id: 'th-app-id', client_secret: 'th-secret', enabled: true });
  (decodeOAuthState as jest.Mock).mockReturnValue({ valid: true, companyId: ORG, userId: USER, returnTo: '/back', provider: 'threads' });
  fetchMock.mockClear();
});

const gateCalls = () => assertSpy.mock.calls.map((a: any[]) => a[0]);
const THREADS_GATE = { organizationId: ORG, providerKey: 'social:threads', entryPoint: 'oauth:threads' };
const refusal = (res: any) => {
  const u = new URL(String(res.redirectUrl), 'http://x.test');
  return { host: u.hostname, path: u.pathname, code: u.searchParams.get('code'), provider: u.searchParams.get('provider') };
};

// ── persistence seam ─────────────────────────────────────────────────────────────────────────────────────────────
describe('persistThreadsConnection: the central gate runs before any social_accounts read or write', () => {
  const connection = {
    accessToken: 'tok', expiresAt: '2027-02-01T00:00:00.000Z', threadsUserId: '1789', username: 'acme', name: 'Acme',
    avatarUrl: null, grantedScopes: ['threads_basic'],
  };
  const persist = (companyId: string | null = ORG) => persistThreadsConnection({ userId: USER, companyId, connection });

  it('mode unset: unchanged - reaches the database, the ledger is never read; the gate is called with social:threads', async () => {
    await expect(persist()).rejects.toThrow('database touched');
    expect(supabase.from).toHaveBeenCalledWith('social_accounts');
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
    expect(gateCalls()).toEqual([{ ...THREADS_GATE, requestedScopes: ['threads_basic'] }]); // G F1: the granted scopes
  });

  it('enforce, no acceptance: throws the central refusal; no read, no write, no token saved', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    await expect(persist()).rejects.toBeInstanceOf(gov.TpigAgreementRequired);
    expect(supabase.from).not.toHaveBeenCalled();
    expect(setToken).not.toHaveBeenCalled();
  });

  it('enforce, accepted (covering the granted Threads scopes): reaches the database (failing control for the refusal above)', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['social:threads'], THREADS_ACCEPTED_SCOPES));
    await expect(persist()).rejects.toThrow('database touched');
    expect(supabase.from).toHaveBeenCalledWith('social_accounts');
  });

  // P1b C3 - INVERTED (CT decision A: ONE social acceptance covers every social provider, reversing D-5 for social).
  // OLD: "enforce, Instagram accepted but NOT Threads: refused (an Instagram acceptance never covers Threads)".
  // NEW: the umbrella accepted (via Instagram) covers Threads when its scopes cover Threads; without the threads_*
  // scopes it is refused for SCOPE (not because Instagram != Threads); with no social acceptance it is required.
  it('enforce, the social umbrella accepted via Instagram WITH the Threads scopes: Threads is covered, reaches the database', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['social:instagram'], THREADS_ACCEPTED_SCOPES));
    await expect(persist()).rejects.toThrow('database touched');
    expect(supabase.from).toHaveBeenCalledWith('social_accounts');
  });
  it('enforce, the umbrella accepted via Instagram WITHOUT the threads_* scopes: refused scope_not_accepted (scope, not platform)', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['social:instagram', 'social:facebook']));
    await expect(persist()).rejects.toMatchObject({ decision: expect.objectContaining({ providerKey: 'social:threads', state: 'scope_not_accepted' }) });
    expect(supabase.from).not.toHaveBeenCalled();
  });
  it('enforce, no social acceptance (a crm acceptance only): refused required - another category never covers Threads', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['crm:hubspot'], THREADS_ACCEPTED_SCOPES));
    await expect(persist()).rejects.toMatchObject({ decision: expect.objectContaining({ providerKey: 'social:threads', state: 'required' }) });
    expect(supabase.from).not.toHaveBeenCalled();
  });
  it('RED CONTROL: the OLD per-provider expectation ("Instagram accepted -> Threads refused") now FAILS under the umbrella', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['social:instagram'], THREADS_ACCEPTED_SCOPES));
    const oldExpectation = expect(persist()).rejects.toMatchObject({ decision: expect.objectContaining({ providerKey: 'social:threads' }) });
    await expect(oldExpectation).rejects.toThrow();
  });

  it('G F1: enforce, a social:threads acceptance WITHOUT the threads_* scopes: refused scope_not_accepted at persist, nothing written', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['social:threads'])); // default snapshot: no threads_*
    await expect(persist()).rejects.toMatchObject({
      decision: expect.objectContaining({ providerKey: 'social:threads', state: 'scope_not_accepted', missingScopes: ['threads_basic'] }),
    });
    expect(supabase.from).not.toHaveBeenCalled();
    expect(setToken).not.toHaveBeenCalled();
  });

  it('enforce, ledger unreadable: throws "unreadable" (never "not accepted"); nothing touched', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockResolvedValue(LEDGER_UNREADABLE);
    await expect(persist()).rejects.toBeInstanceOf(gov.TpigAgreementUnreadable);
    expect(supabase.from).not.toHaveBeenCalled();
  });

  it('enforce, no company: closed (the gate is still asked; nothing touched)', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, 'all'));
    await expect(persist(null)).rejects.toBeDefined();
    expect(gateCalls()[0]).toMatchObject({ organizationId: null, providerKey: 'social:threads' });
    expect(supabase.from).not.toHaveBeenCalled();
  });

  // G N2: an empty requestedScopes makes the central decision skip its scope check, so persist must never reach the gate
  // (or any read/write) without the required Threads scopes. Enforce + a social:threads acceptance WITHOUT threads_*
  // scopes is the case the gate alone would let through with grantedScopes [].
  describe.each([
    ['grantedScopes []', [] as string[]],
    ['grantedScopes missing threads_basic', ['threads_manage_replies']],
  ])('G N2: %s', (_label, grantedScopes) => {
    it('throws THREADS_SCOPE_MISSING before the gate; ledger never read; nothing read, written or saved', async () => {
      setTpigMode('enforce');
      ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['social:threads'])); // no threads_* scopes accepted
      await expect(persistThreadsConnection({ userId: USER, companyId: ORG, connection: { ...connection, grantedScopes } }))
        .rejects.toMatchObject({ name: 'ThreadsOAuthError', code: 'THREADS_SCOPE_MISSING' });
      expect(gateCalls()).toEqual([]);
      expect(ledger.readTpigRows).not.toHaveBeenCalled();
      expect(supabase.from).not.toHaveBeenCalled();
      expect(setToken).not.toHaveBeenCalled();
    });
  });

  it('G N2 control: the required scope present (with extras) passes the guard and reaches the gate', async () => {
    await expect(persistThreadsConnection({ userId: USER, companyId: ORG,
      connection: { ...connection, grantedScopes: ['threads_basic', 'threads_manage_replies'] } })).rejects.toThrow('database touched');
    expect(gateCalls()).toEqual([{ ...THREADS_GATE, requestedScopes: ['threads_basic', 'threads_manage_replies'] }]);
  });
});

// ── start route ──────────────────────────────────────────────────────────────────────────────────────────────────
describe('start /api/auth/threads: the gate runs before the provider redirect', () => {
  const start = async () => {
    const res = mockRes();
    await startHandler(mockReq({ query: { companyId: ORG } }), res);
    return res;
  };

  it('mode unset: redirects to the Threads authorize URL; ledger never read; gate called with the requested scopes', async () => {
    const res = await start();
    expect(String(res.redirectUrl)).toMatch(/^https:\/\/threads\.com\/oauth\/authorize\?/);
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
    expect(gateCalls()).toEqual([{ ...THREADS_GATE, requestedScopes: THREADS_OAUTH_SCOPES }]);
  });

  it('enforce, no acceptance: same-origin refusal naming social:threads; no app config read, no provider redirect', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    const res = await start();
    expect(refusal(res)).toEqual({ host: 'x.test', path: '/social-platforms', code: 'INTEGRATION_AGREEMENT_REQUIRED', provider: 'social:threads' });
    expect(getPlatformOAuthConfig).not.toHaveBeenCalled();
  });

  it('enforce, accepted with the Threads scopes: proceeds to the authorize URL (control)', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['social:threads'], THREADS_ACCEPTED_SCOPES));
    const res = await start();
    expect(String(res.redirectUrl)).toMatch(/^https:\/\/threads\.com\/oauth\/authorize\?/);
  });

  it('G F2: enforce, a social:threads acceptance WITHOUT the threads_* scopes: refused scope_not_accepted naming them; no app config read', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['social:threads'])); // default snapshot: no threads_*
    const res = await start();
    const u = new URL(String(res.redirectUrl), 'http://x.test');
    expect([u.hostname, u.pathname, u.searchParams.get('code'), u.searchParams.get('provider'), u.searchParams.get('state')])
      .toEqual(['x.test', '/social-platforms', 'INTEGRATION_AGREEMENT_REQUIRED', 'social:threads', 'scope_not_accepted']);
    expect(u.searchParams.get('missing_scopes')).toBe(THREADS_OAUTH_SCOPES.join(' '));
    expect(getPlatformOAuthConfig).not.toHaveBeenCalled();
  });
});

// ── callback ─────────────────────────────────────────────────────────────────────────────────────────────────────
describe('callback /api/auth/threads/callback (invoked directly): the gate runs before credentials and token exchange', () => {
  const callback = async () => {
    const res = mockRes();
    await callbackHandler(mockReq({ query: { code: 'auth-code', state: 'STATE' } }), res);
    return res;
  };

  it('mode unset: proceeds to the Threads app credentials; ledger never read', async () => {
    await callback();
    expect(getPlatformOAuthConfig).toHaveBeenCalledWith('threads');
    expect(ledger.readTpigRows).not.toHaveBeenCalled();
    expect(gateCalls()[0]).toEqual(THREADS_GATE);
  });

  it('enforce, no acceptance: refused to its own error destination; no credentials, no fetch, no database, no token', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
    const res = await callback();
    expect(refusal(res)).toEqual({ host: 'x.test', path: '/back', code: 'INTEGRATION_AGREEMENT_REQUIRED', provider: 'social:threads' });
    expect(getPlatformOAuthConfig).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(supabase.from).not.toHaveBeenCalled();
    expect(setToken).not.toHaveBeenCalled();
  });

  it('enforce, accepted: proceeds to the credentials (control)', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['social:threads']));
    await callback();
    expect(getPlatformOAuthConfig).toHaveBeenCalledWith('threads');
  });

  it('enforce, ledger unreadable: INTEGRATION_AGREEMENT_UNREADABLE, nothing done', async () => {
    setTpigMode('enforce');
    ledger.readTpigRows.mockResolvedValue(LEDGER_UNREADABLE);
    const res = await callback();
    expect(refusal(res).code).toBe('INTEGRATION_AGREEMENT_UNREADABLE');
    expect(getPlatformOAuthConfig).not.toHaveBeenCalled();
  });

  // CT 2026-12-11 (2): the persistence backstop refuses only when the acceptance changes AFTER the callback gate
  // passed (revoked / unreadable mid-flow). The user then gets THE SAME agreement answer as the callback gate -
  // never a generic "connection failed" - and nothing is saved.
  describe('the persist gate refuses after the callback gate passed: the same agreement answer, nothing saved', () => {
    const connection = {
      accessToken: 'tok', expiresAt: '2027-02-01T00:00:00.000Z', threadsUserId: '1789', username: 'acme', name: 'Acme',
      avatarUrl: null, grantedScopes: ['threads_basic'],
    };
    /** The first ledger read (the callback gate) answers `first`; every later read (the persist gate) answers `then`. */
    const firstThen = (first: (...a: any[]) => Promise<unknown>, then: (...a: any[]) => Promise<unknown>) => {
      let n = 0;
      return (...a: any[]) => (n++ === 0 ? first(...a) : then(...a));
    };
    const accepted = ledgerAccepting(CAT, ['social:threads'], THREADS_ACCEPTED_SCOPES);

    it('revoked mid-flow: the redirect equals the callback gate\'s own INTEGRATION_AGREEMENT_REQUIRED redirect', async () => {
      setTpigMode('enforce');
      ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, []));
      const reference = await callback(); // the callback gate's own refusal
      expect(refusal(reference).code).toBe('INTEGRATION_AGREEMENT_REQUIRED');

      const done = jest.spyOn(threadsOAuthService, 'completeThreadsConnection').mockResolvedValue(connection);
      ledger.readTpigRows.mockImplementation(firstThen(accepted, ledgerAccepting(CAT, [])));
      const before = gateCalls().length; // the reference run's own gate call
      const res = await callback();
      expect(done).toHaveBeenCalledTimes(1); // the callback gate passed; the token exchange ran
      expect(gateCalls().slice(before)).toEqual([THREADS_GATE, { ...THREADS_GATE, requestedScopes: ['threads_basic'] }]); // ...and the persist gate is what refused
      expect(res.redirectUrl).toBe(reference.redirectUrl);
      expect(supabase.from).not.toHaveBeenCalled();
      expect(setToken).not.toHaveBeenCalled();
    });

    it('unreadable mid-flow: the redirect equals the callback gate\'s own INTEGRATION_AGREEMENT_UNREADABLE redirect', async () => {
      setTpigMode('enforce');
      ledger.readTpigRows.mockResolvedValue(LEDGER_UNREADABLE);
      const reference = await callback();
      expect(refusal(reference).code).toBe('INTEGRATION_AGREEMENT_UNREADABLE');

      jest.spyOn(threadsOAuthService, 'completeThreadsConnection').mockResolvedValue(connection);
      ledger.readTpigRows.mockImplementation(firstThen(accepted, async () => LEDGER_UNREADABLE));
      const res = await callback();
      expect(res.redirectUrl).toBe(reference.redirectUrl);
      expect(supabase.from).not.toHaveBeenCalled();
    });

    it('G F1: a scope-short acceptance at callback time: the persist gate refuses scope_not_accepted (redirect names the scope), nothing saved', async () => {
      setTpigMode('enforce');
      jest.spyOn(threadsOAuthService, 'completeThreadsConnection').mockResolvedValue(connection);
      ledger.readTpigRows.mockImplementation(ledgerAccepting(CAT, ['social:threads'])); // default snapshot: no threads_*
      const res = await callback();
      const u = new URL(String(res.redirectUrl), 'http://x.test');
      expect([u.pathname, u.searchParams.get('code'), u.searchParams.get('state'), u.searchParams.get('missing_scopes')])
        .toEqual(['/back', 'INTEGRATION_AGREEMENT_REQUIRED', 'scope_not_accepted', 'threads_basic']);
      expect(supabase.from).not.toHaveBeenCalled();
      expect(setToken).not.toHaveBeenCalled();
    });

    it('CONTROL: a non-TPIG save failure still answers the generic Threads failure (only TPIG refusals are mapped)', async () => {
      setTpigMode('enforce');
      jest.spyOn(threadsOAuthService, 'completeThreadsConnection').mockResolvedValue(connection);
      ledger.readTpigRows.mockImplementation(accepted);
      const res = await callback(); // both gates pass; the database double throws "database touched"
      expect(supabase.from).toHaveBeenCalledWith('social_accounts');
      const u = new URL(String(res.redirectUrl), 'http://x.test');
      expect([u.pathname, u.searchParams.get('code'), u.searchParams.get('error')]).toEqual(['/back', null, 'Threads connection failed']);
    });
  });
});

// ── CT 2026-12-11: the redirect answer has ONE home (redirectTpigRefusal); the callback adapter delegates to it ──────
describe('integrationGate: redirectIfNoIntegrationAgreement delegates to redirectTpigRefusal (one copy of the answer)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { readFileSync } = require('fs');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { join } = require('path');
  const SRC: string = readFileSync(join(process.cwd(), 'backend/services/tpig/integrationGate.ts'), 'utf8');
  const bodyOf = (src: string, fn: string): string => {
    const at = src.indexOf(`export async function ${fn}(`);
    if (at < 0) return '';
    const next = src.indexOf('\nexport ', at + 1);
    return src.slice(at, next < 0 ? src.length : next);
  };
  const delegates = (src: string): string | null => {
    const adapter = bodyOf(src, 'redirectIfNoIntegrationAgreement');
    if (!adapter) return 'adapter not found';
    if (!/catch \(e\) \{\s*if \(!redirectTpigRefusal\(res, toUrl, e\)\) throw e;\s*return true;\s*\}/.test(adapter)) return 'adapter does not delegate';
    if (/tpigErrorResponse\(|res\.redirect\(/.test(adapter)) return 'adapter builds its own answer';
    if ((src.match(/could not be verified - please try again/g) ?? []).length !== 1) return 'the message has more than one copy';
    return null;
  };

  it('pin: the adapter delegates and the answer exists once', () => {
    expect(delegates(SRC)).toBeNull();
    expect(SRC).toMatch(/export function redirectTpigRefusal\(/);
  });

  it('failing controls: an inlined copy, a dropped rethrow and a second message copy are each detected', () => {
    const inlined = SRC.replace('if (!redirectTpigRefusal(res, toUrl, e)) throw e;',
      'const answer = tpigErrorResponse(e); if (!answer) throw e; res.redirect(toUrl({}));');
    expect(delegates(inlined)).not.toBeNull();
    const swallowed = SRC.replace('if (!redirectTpigRefusal(res, toUrl, e)) throw e;', 'redirectTpigRefusal(res, toUrl, e);');
    expect(delegates(swallowed)).toBe('adapter does not delegate');
    expect(delegates(`${SRC}\nconst copy = 'could not be verified - please try again';`)).toBe('the message has more than one copy');
  });

  it('behaviour: a non-TPIG error is not answered (returns false, writes nothing)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { redirectTpigRefusal } = require('../../services/tpig/integrationGate');
    const res = mockRes();
    expect(redirectTpigRefusal(res, () => '/x', new Error('boom'))).toBe(false);
    expect(res.redirectUrl).toBeNull();
  });
});
