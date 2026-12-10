/**
 * PERMANENT security pins adopted unchanged (assertions as written) from the independent G-SEC delta review of
 * 8a0025835 (gsec-8a0025835-zzGSecDeltaProbes.test.ts, sha 28c00b40...). SAFE expectation per pin; red = regression.
 * No server, no network, no browser.
 */
import { stillAllowedFor, hooksForToken, mountRemoteLoginGateway } from '../../workers/remoteLoginWiring';
import { linkedinOnlyStorageState } from '../../services/browserSecurity/remoteLoginSession';
import { remoteLoginDisconnectHandler } from '../../apiHandlers/salesNav/remoteLoginDisconnect';

let spies: jest.SpyInstance[] = [];
beforeEach(() => { spies = (['log', 'info', 'warn', 'error'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined)); });
afterEach(() => spies.forEach((s) => s.mockRestore()));

const P: any = { organization_id: 'org-g', user_id: 'user-g', login_session_id: 'l', issued_at: Date.now(), expires_at: Date.now() + 60_000 };
/** every query answers "no rows" (no revoke requested, no binding) */
const quietTable = (log?: string[]) => (name: string) => {
  const q: any = {};
  for (const m of ['select', 'eq', 'gte', 'is', 'in', 'limit', 'order', 'upsert', 'update']) q[m] = (..._a: unknown[]) => { if (m === 'select') log?.push(`select:${name}`); return q; };
  q.insert = () => { log?.push(`insert:${name}`); return Promise.resolve({ error: null }); };
  q.maybeSingle = async () => ({ data: null, error: null });
  q.then = (res: any) => res({ data: [], error: null, status: 200 });
  return q;
};
const openGate = async () => ({ allowed: true, reason: 'cleared' }) as any;

describe('D1 (F3): the 15 s re-check consults the admin check and fails closed', () => {
  it('CONTROL: active Company Admin, gate open, no revoke -> allowed', async () => {
    expect(await stillAllowedFor(P, { gate: openGate, table: quietTable(), admin: async () => true })).toBe(true);
  });
  it('demoted / removed / unreadable / throws -> closed', async () => {
    for (const admin of [async () => false, async () => 'unreadable' as const, async () => { throw new Error('x'); }]) {
      expect(await stillAllowedFor(P, { gate: openGate, table: quietTable(), admin: admin as any })).toBe(false);
    }
  });
  it('beforeSave: not an admin -> refused before any binding read; CONTROL admin -> proceeds to the binding check', async () => {
    const no = await hooksForToken(P, { table: quietTable(), admin: async () => false } as any).beforeSave!('ACoAAAgsecDelta00001');
    expect(no).toEqual({ ok: false, code: 'not_company_admin' });
    const yes = await hooksForToken(P, { table: quietTable(), admin: async () => true } as any).beforeSave!('ACoAAAgsecDelta00001');
    expect(['not_company_admin', 'membership_unreadable']).not.toContain((yes as any).code); // proceeded past the admin check
  });
});

describe('D2 (F4): afterSave undo when the revoke wipe is NOT proven', () => {
  it('PROBE: a revoke requested during the save whose wipe is not proven must not be reported as a clean "revoked"', async () => {
    const withRevoke = (name: string) => { const q: any = {}; for (const m of ['select', 'eq', 'gte', 'is', 'limit', 'order']) q[m] = () => q; q.then = (res: any) => res({ data: name === 'audit_events' ? [{ metadata: { organization_id: 'org-g' } }] : [], error: null }); return q; };
    const revoke = jest.fn(async () => ({ credentials_deleted: false, credentials_reason: 'update_failed:x', session_state: 'revoked' as const }));
    const r = await hooksForToken(P, { table: withRevoke, admin: async () => true, revoke } as any).afterSave!('ACoAAAgsecDelta00001');
    expect(revoke).toHaveBeenCalled();
    // SAFE: the outcome carries that the sealed row may still be live (e.g. a distinct code), not the plain revoke code
    expect(r).not.toEqual({ ok: false, code: 'revoke_requested' });
  });
});

describe('D3 (F4): /disconnect records the live signal BEFORE it snapshots the stored rows', () => {
  it('PROBE: insert:audit_events precedes select:rpa_sessions (else save+bind can fall between snapshot and signal)', async () => {
    const log: string[] = [];
    const res: any = { statusCode: 0, body: null, headers: {}, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; }, setHeader() { return this; } };
    const req: any = { method: 'POST', query: { companyId: 'org-g' }, body: {} };
    await remoteLoginDisconnectHandler(req, res, {
      requireTenant: (async () => ({ userId: 'user-g', role: 'COMPANY_ADMIN' })) as any,
      table: quietTable(log), rateLimit: async () => true, isMember: async () => true,
      revoke: jest.fn() as any, audit: jest.fn() as any,
    });
    expect([res.statusCode, res.body]).toEqual([200, expect.anything()]);
    const sig = log.indexOf('insert:audit_events');
    const snap = log.indexOf('select:rpa_sessions');
    expect(sig).toBeGreaterThanOrEqual(0);
    expect(snap).toBeGreaterThanOrEqual(0);
    expect(sig).toBeLessThan(snap);
  });
});

describe('D4 (F9): DEBUG detection against debug-module variants', () => {
  const ON = { SALESNAV_REMOTE_LOGIN_WS_ENABLED: 'true', OMNIVYRA_BROWSER_RUNTIME: 'worker', SALESNAV_REMOTE_LOGIN_ALLOWED_ORIGINS: 'https://a.example' };
  const mounted = (DEBUG: string) => mountRemoteLoginGateway({ on: jest.fn() } as any, undefined, { ...ON, DEBUG }) !== null;
  it('CONTROL: unrelated DEBUG mounts; the author\'s listed forms refuse', () => {
    expect(mounted('express:*')).toBe(true);
    for (const d of ['pw:protocol', 'pw:*', '*', 'pw:*,-pw:api', 'a,*']) expect(mounted(d)).toBe(false);
  });
  it('PROBE: other forms that enable pw:protocol in the debug module also refuse', () => {
    for (const d of ['pw*', 'pw:proto*', 'p*', 'foo *', 'foo pw:protocol']) expect([d, mounted(d)]).toEqual([d, false]);
  });
});

describe('D5 (F9): the storageState filter keeps every LinkedIn session cookie', () => {
  it('keeps li_at / JSESSIONID / li_a / bcookie on linkedin hosts; drops arkose, licdn, look-alikes', () => {
    const s = linkedinOnlyStorageState({
      cookies: [
        { name: 'li_at', domain: '.www.linkedin.com' }, { name: 'JSESSIONID', domain: '.www.linkedin.com' },
        { name: 'li_a', domain: '.linkedin.com' }, { name: 'bcookie', domain: '.linkedin.com' }, { name: 'x', domain: 'www.linkedin.com' },
        { name: 'ark', domain: '.arkoselabs.com' }, { name: 'cdn', domain: '.licdn.com' }, { name: 'evil', domain: 'evil-linkedin.com' },
        { name: 'evil2', domain: 'linkedin.com.evil.example' },
      ],
      origins: [{ origin: 'https://www.linkedin.com', localStorage: [] }, { origin: 'https://client-api.arkoselabs.com', localStorage: [] }],
    });
    expect(s.cookies.map((c: any) => c.name)).toEqual(['li_at', 'JSESSIONID', 'li_a', 'bcookie', 'x']);
    expect(s.origins.map((o: any) => o.origin)).toEqual(['https://www.linkedin.com']);
  });
});
