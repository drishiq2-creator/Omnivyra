/**
 * Review2 (second independent review) of the D2 tenant session store.
 *
 * S3-5: wipeRpaSession / markRpaSessionReauthRequired are fenced on the row version
 * the caller observed (restoreRpaSession().version = updated_at): a worker that
 * restored an old session cannot wipe a fresh login made meanwhile. Driven through
 * the REAL Playwright runner (login wall) as well as the store.
 *
 * S3-6: store audits set company_id only when the organization is a companies row
 * (audit_events.company_id FK), as the migration's scrub audit does.
 *
 * S3-4: /api/rpa/auth/save-session and /complete take provider_account_id
 * FROM THE CLIENT. Login stays disabled (RPA_LOGIN_DISABLED, owner #17), but the
 * store must already refuse, fail closed:
 *   - binding a provider account that another organization holds (non-revoked);
 *   - overwriting, within the organization, a row bound by a DIFFERENT user unless
 *     the caller has the org admin role (COMPANY_ADMIN / SUPER_ADMIN);
 *   - an unreadable binding state.
 * The REAL store + binding over an in-memory rpa_sessions fake; the route test
 * lifts the login block in the test only (the production constant stays true).
 */
// A module, not a global script: its declarations must not merge with other script-mode test files (tsc).
export {};

const mockConfig = { ENCRYPTION_KEY: 'c'.repeat(64), ENCRYPTION_KEY_PREVIOUS: undefined as string | undefined };
jest.mock('@/config', () => ({ config: mockConfig }));

type Row = Record<string, any>;
const mockTables: Record<string, Row[]> = { rpa_sessions: [], audit_events: [], companies: [] };
const mockFail = { select: false };
function mockFrom(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let op: 'select' | 'upsert' | 'insert' | 'update' = 'select';
  let payload: Row | null = null;
  let onConflict = '';
  const rows = () => (mockTables[table] ??= []);
  const run = (single: boolean) => {
    if (op === 'insert') { rows().push(JSON.parse(JSON.stringify(payload))); return { data: null, error: null }; }
    if (op === 'upsert') {
      const keys = onConflict.split(',').map((k) => k.trim());
      const hit = rows().find((r) => keys.every((k) => r[k] === payload![k]));
      if (hit) Object.assign(hit, JSON.parse(JSON.stringify(payload)));
      else rows().push({ id: `row-${rows().length + 1}`, ...JSON.parse(JSON.stringify(payload)) });
      return { data: null, error: null };
    }
    if (op === 'update') {
      const hits = rows().filter((r) => filters.every((f) => f(r)));
      for (const h of hits) Object.assign(h, JSON.parse(JSON.stringify(payload)));
      return { data: single ? hits[0] ?? null : hits, error: null };
    }
    if (mockFail.select && table === 'rpa_sessions') return { data: null, error: { message: 'synthetic read failure' } };
    const out = rows().filter((r) => filters.every((f) => f(r))).map((r) => ({ ...r }));
    return { data: single ? out[0] ?? null : out, error: null, status: 200 };
  };
  const q: any = {
    select: () => q,
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
    limit: () => q,
    upsert: (p: Row, o?: { onConflict?: string }) => { op = 'upsert'; payload = p; onConflict = o?.onConflict ?? ''; return q; },
    insert: (p: Row) => { op = 'insert'; payload = p; return q; },
    update: (p: Row) => { op = 'update'; payload = p; return q; },
    maybeSingle: () => Promise.resolve(run(true)),
    then: (res: any, rej: any) => Promise.resolve(run(false)).then(res, rej),
  };
  return q;
}
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => mockFrom(t) }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => mockFrom(t) } }));
jest.mock('../../services/rpaWorker/rpaLoginBlock', () => ({ RPA_LOGIN_DISABLED: false, rejectRpaLogin: () => undefined }));
let tokenUser: string | null = 'user-1';
jest.mock('../../services/rpaWorker/rpaAuthTokens', () => ({
  verifyRpaAuthToken: () => ({ ok: true, payload: { organization_id: ORG_A, platform: 'linkedin', user_id: tokenUser } }),
}));
const roles: Record<string, string> = {};
jest.mock('../../services/rbacService', () => ({ getUserRole: async (u: string) => ({ role: roles[u] ?? null, error: null }) }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
// Runner seams (no browser): env probe, Playwright module, launcher, artifacts, cancel.
const mockLaunch = jest.fn();
let onGoto: (() => Promise<void>) | null = null;
jest.mock('../../services/rpaWorker/rpaEnv', () => ({
  rpaEnvReady: async () => ({ ok: true }),
  isProbeFailure: () => false,
  loadPlaywrightModule: async () => ({ chromium: { launch: (...a: unknown[]) => mockLaunch(...a) } }),
}));
jest.mock('../../services/browserRuntime/browserLauncher', () => ({
  launchBrowser: async (o: { playwright: { chromium: { launch: () => unknown } } }) => o.playwright.chromium.launch(),
  releaseBrowserResources: async () => ({}),
}));
jest.mock('../../services/rpaWorker/rpaArtifactStore', () => ({ saveRpaArtifact: async () => null }));
jest.mock('../../services/rpaWorker/rpaCancellationChecker', () => {
  class RpaCancelledError extends Error {}
  return { makeCancellationChecker: () => async () => false, RpaCancelledError };
});
jest.mock('../../services/rpaWorker/selectorResolver', () => ({ resolveSelector: async () => null, waitForAny: async () => true }));

/* eslint-disable @typescript-eslint/no-var-requires */
const store = require('../../services/rpaWorker/rpaSessionStore');
const saveRoute = require('../../../pages/api/rpa/auth/save-session').default;
const { runRpaScript } = require('../../services/rpaWorker/rpaPlaywrightRunner');
const { secureBrowserDouble } = require('../helpers/secureBrowserDouble');
/* eslint-enable @typescript-eslint/no-var-requires */

const ORG_A = '00000000-0000-0000-0000-0000000000a1';
const ORG_B = '00000000-0000-0000-0000-0000000000b2';
// Workstream B: a canonical (synthetic) LinkedIn member id - the save route now takes the LinkedIn account from the
// user's server-side member binding (rpaLoginAccount), so the bound member IS the stored provider_account_id.
const ACCT = 'ACoAAAfakeBinding00001';
const STATE = { cookies: [{ name: 'fake', value: 'FAKE-BINDING-COOKIE', domain: '.example.invalid', path: '/' }], origins: [] };
const K = (org: string) => ({ organizationId: org, platform: 'linkedin', providerAccountId: ACCT });
// C1: the runner restores only sessions sealed for LinkedIn ACTIONS
const KA = (org: string) => ({ ...K(org), purpose: 'rpa_linkedin_action' as const });
const as = (userId: string, admin = false) => ({ actorUserId: userId, actorIsAdmin: admin, source: 'unit_test' });
const rowOf = (org: string) => mockTables.rpa_sessions.find((r) => r.organization_id === org && r.provider_account_id === ACCT);

beforeEach(() => {
  mockTables.rpa_sessions = [];
  mockTables.audit_events = [];
  mockTables.companies = [{ id: ORG_A }, { id: ORG_B }];
  // the users' server-side LinkedIn member bindings (salesnav_member_bindings, the binding port's path 2)
  mockTables.salesnav_member_bindings = ['user-1', 'user-2'].map((u) => ({ organization_id: ORG_A, user_id: u, transport: 'extension', member_id: ACCT }));
  mockFail.select = false;
  tokenUser = 'user-1';
  onGoto = null;
  mockLaunch.mockReset();
  for (const k of Object.keys(roles)) delete roles[k];
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('S3-4 store: cross-organization binding is refused', () => {
  it('the scenario exists: org A binds the account (active, bound_by recorded)', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    expect(rowOf(ORG_A)).toMatchObject({ session_state: 'active', bound_by_user_id: 'user-1' });
  });

  it('REFUSED: org B binding the same provider account -> RPA_SESSION_ACCOUNT_BOUND_TO_OTHER_ORG, nothing written for B', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    await expect(store.saveRpaSession(K(ORG_B), STATE, undefined, as('user-9', true))).rejects.toThrow('RPA_SESSION_ACCOUNT_BOUND_TO_OTHER_ORG');
    expect(rowOf(ORG_B)).toBeUndefined();
  });

  it('REFUSED also while org A\'s row is reauth_required (still bound)', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    await store.markRpaSessionReauthRequired(K(ORG_A), 'expired', { source: 'unit_test' });
    await expect(store.saveRpaSession(K(ORG_B), STATE, undefined, as('user-9'))).rejects.toThrow('RPA_SESSION_ACCOUNT_BOUND_TO_OTHER_ORG');
  });

  it('CONTROL: once org A revoked it, org B may bind it', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    await store.revokeRpaSession(K(ORG_A), { source: 'unit_test' });
    await store.saveRpaSession(K(ORG_B), STATE, undefined, as('user-9'));
    expect(rowOf(ORG_B)).toMatchObject({ session_state: 'active', bound_by_user_id: 'user-9' });
  });

  it('REFUSED: an unreadable binding state fails closed (nothing written)', async () => {
    mockFail.select = true;
    await expect(store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'))).rejects.toThrow('RPA_SESSION_BINDING_UNREADABLE');
    expect(mockTables.rpa_sessions).toHaveLength(0);
  });
});

describe('S3-4 store: another user\'s binding within the organization', () => {
  it('REFUSED: a different non-admin user overwriting user-1\'s binding -> RPA_SESSION_BOUND_BY_OTHER_USER, row unchanged', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    const before = JSON.parse(JSON.stringify(rowOf(ORG_A)));
    await expect(store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-2'))).rejects.toThrow('RPA_SESSION_BOUND_BY_OTHER_USER');
    expect(rowOf(ORG_A)).toEqual(before);
  });

  it('CONTROL: the same user re-logs in; an org admin may overwrite (binding moves to the admin)', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('admin-1', true));
    expect(rowOf(ORG_A)).toMatchObject({ bound_by_user_id: 'admin-1' });
  });
});

describe('S3-4 route: /api/rpa/auth/save-session maps the refusals (login block lifted in this test only)', () => {
  const call = async (body: Row) => {
    const res: any = { statusCode: 0 };
    res.setHeader = () => res;
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (p: any) => { res.body = p; return res; };
    await saveRoute({ method: 'POST', headers: {}, query: {}, body }, res);
    return res;
  };
  const body = { session_token: 'tok', storage_state: STATE, provider_account_id: ACCT };

  it('CONTROL: an unbound account saves (200) bound to the token\'s user', async () => {
    const res = await call(body);
    expect(res.statusCode).toBe(200);
    expect(rowOf(ORG_A)).toMatchObject({ bound_by_user_id: 'user-1' });
  });

  it('account bound to another organization -> 409, nothing written for this org', async () => {
    await store.saveRpaSession(K(ORG_B), STATE, undefined, as('user-9'));
    const res = await call(body);
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: 'RPA_SESSION_ACCOUNT_BOUND_TO_OTHER_ORG' });
    expect(rowOf(ORG_A)).toBeUndefined();
  });

  it('another user\'s binding: 403 for a member, 200 for a COMPANY_ADMIN', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    tokenUser = 'user-2';
    roles['user-2'] = 'CONTENT_CREATOR';
    expect((await call(body)).statusCode).toBe(403);
    roles['user-2'] = 'COMPANY_ADMIN';
    expect((await call(body)).statusCode).toBe(200);
    expect(rowOf(ORG_A)).toMatchObject({ bound_by_user_id: 'user-2' });
  });
});

describe('S3-5: a wipe is fenced on the session row version the caller observed', () => {
  const tick = () => new Promise((r) => setTimeout(r, 3));
  const FRESH = { cookies: [{ name: 'fake', value: 'FAKE-FRESH-LOGIN-COOKIE', domain: '.example.invalid', path: '/' }], origins: [] };

  it('restore reports the version it read', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    const r = await store.restoreRpaSession(K(ORG_A));
    expect(r.ok).toBe(true);
    expect(r.version).toEqual({ updatedAt: rowOf(ORG_A).updated_at });
  });

  it('REFUSED: a stale observation (a fresh login happened since) wipes nothing; the fresh session stays usable', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    const seen = await store.restoreRpaSession(K(ORG_A));
    await tick();
    await store.saveRpaSession(K(ORG_A), FRESH, undefined, as('user-1'));
    // The scenario exists: the row moved on to a different version.
    expect(rowOf(ORG_A).updated_at).not.toBe(seen.version.updatedAt);
    const out = await store.markRpaSessionReauthRequired(K(ORG_A), 'login_wall', { source: 'rpa_runner' }, seen.version);
    expect(out).toMatchObject({ credentials_deleted: false, credentials_reason: 'stale_observation' });
    expect(rowOf(ORG_A).session_state).toBe('active');
    expect(await store.restoreRpaSession(K(ORG_A))).toMatchObject({ ok: true, state: FRESH });
    expect(mockTables.audit_events.map((a) => a.action)).toContain('rpa_session.wipe_skipped_stale');
  });

  it('CONTROL: the current version is wiped and proven wiped', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    const seen = await store.restoreRpaSession(K(ORG_A));
    const out = await store.markRpaSessionReauthRequired(K(ORG_A), 'login_wall', { source: 'rpa_runner' }, seen.version);
    expect(out).toMatchObject({ credentials_deleted: true, session_state: 'reauth_required' });
    expect(rowOf(ORG_A).session_state).toBe('reauth_required');
  });

  it('the REAL runner: a login wall seen on a session replaced mid-run does not wipe the fresh login', async () => {
    await store.saveRpaSession(KA(ORG_A), STATE, undefined, as('user-1'));
    const pageAt = (url: string) => ({
      goto: jest.fn(async () => { if (onGoto) { const f = onGoto; onGoto = null; await f(); } }),
      waitForTimeout: jest.fn(async () => undefined),
      url: () => url,
      screenshot: jest.fn(async () => Buffer.from('')),
      close: jest.fn(async () => undefined),
    });
    // Agent E: the runner opens its page through browserSecurity/createSecureContext; the double adds those surfaces.
    // The login wall is now seen on the NEUTRAL identity page, before the target (5th review finding 3).
    const browserWith = (p: unknown) => secureBrowserDouble(p).browser;
    mockLaunch.mockResolvedValue(browserWith(pageAt('https://www.linkedin.com/login')));
    // While the run is on the page (old session), the user completes a fresh login.
    onGoto = async () => { await tick(); await store.saveRpaSession(KA(ORG_A), FRESH, undefined, as('user-1')); };
    const task = {
      tenant_id: ORG_A, organization_id: ORG_A, platform: 'linkedin', action_type: 'like' as const,
      target_url: 'https://www.linkedin.com/feed/update/urn:li:activity:1/', action_id: 'act-1', provider_account_id: ACCT,
    };
    const r = await runRpaScript(task, { targetUrl: task.target_url, steps: [] });
    expect(r).toMatchObject({ success: false, error: 'RPA_SESSION_LOGIN_WALL' });
    expect(rowOf(ORG_A).session_state).toBe('active');
    expect(await store.restoreRpaSession(KA(ORG_A))).toMatchObject({ ok: true, state: FRESH });

    // CONTROL: without a fresh login in between, the same login wall wipes the session.
    mockLaunch.mockResolvedValue(browserWith(pageAt('https://www.linkedin.com/login')));
    await runRpaScript(task, { targetUrl: task.target_url, steps: [] });
    expect(rowOf(ORG_A).session_state).toBe('reauth_required');
  });
});

describe('S3-6: store audits never violate the audit_events -> companies FK', () => {
  /** The real FK: an insert naming a company that is not a companies row is refused (the row is lost). */
  const fkRefusals = () => mockTables.audit_events.filter((a) => a.company_id != null && !mockTables.companies.some((c) => c.id === a.company_id));

  it('an organization that IS a companies row: company_id set', async () => {
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    expect(mockTables.audit_events[0]).toMatchObject({ action: 'rpa_session.saved', company_id: ORG_A });
  });

  it('an organization that is NOT a companies row: company_id null, organization id kept in metadata (save, reauth, revoke)', async () => {
    mockTables.companies = [{ id: ORG_B }];
    await store.saveRpaSession(K(ORG_A), STATE, undefined, as('user-1'));
    await store.markRpaSessionReauthRequired(K(ORG_A), 'expired', { source: 'unit_test' });
    await store.revokeRpaSession(K(ORG_A), { source: 'unit_test' });
    expect(mockTables.audit_events.map((a) => a.action)).toEqual(['rpa_session.saved', 'rpa_session.reauth_required', 'rpa_session.revoked']);
    expect(fkRefusals()).toEqual([]);
    for (const a of mockTables.audit_events) {
      expect(a.company_id).toBeNull();
      expect(a.metadata.organization_id).toBe(ORG_A);
    }
  });
});
