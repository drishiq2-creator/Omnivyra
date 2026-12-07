/**
 * PERMANENT pins adopted (assertions unchanged) from the G-SEC delta-2 review of fe68a5f8b
 * (gsec-fe68a5f8b-zzGSecDelta2Probes.test.ts, sha e26b92b0...): a FAILED companies read never becomes "no revoke" on the
 * worker, nor a 200 with a signal keyed under null on the web. SAFE expectation per pin; red = regression.
 */
import { revokeRequestedSince } from '../../workers/remoteLoginWiring';
import { remoteLoginDisconnectHandler } from '../../apiHandlers/salesNav/remoteLoginDisconnect';

let spies: jest.SpyInstance[] = [];
beforeEach(() => { spies = (['log', 'info', 'warn', 'error'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined)); });
afterEach(() => spies.forEach((s) => s.mockRestore()));

const ORG = 'org-g';
const P: any = { organization_id: ORG, user_id: 'user-g', login_session_id: 'l', issued_at: Date.now(), expires_at: Date.now() + 60_000 };

/** audit_events holds ONE revoke row written with company_id = ORG; `companiesFails` makes the companies read error */
function db(companiesFails: boolean, inserted: any[] = []) {
  return (name: string) => {
    const filters: Array<[string, string, unknown]> = [];
    const q: any = {};
    q.select = () => q; q.gte = () => q; q.order = () => q; q.limit = () => q;
    q.eq = (c: string, v: unknown) => { filters.push(['eq', c, v]); return q; };
    q.is = (c: string, v: unknown) => { filters.push(['is', c, v]); return q; };
    q.insert = (row: any) => { inserted.push({ name, row }); return Promise.resolve({ error: null }); };
    q.maybeSingle = async () => ({ data: null, error: null });
    q.then = (res: any) => {
      if (name === 'companies') return res(companiesFails ? { data: null, error: { message: 'transient' } } : { data: [{ id: ORG }], error: null, status: 200 });
      if (name === 'audit_events') {
        const byCompany = filters.find((f) => f[1] === 'company_id');
        const hit = byCompany && byCompany[0] === 'eq' && byCompany[2] === ORG;
        return res({ data: hit ? [{ metadata: { organization_id: ORG } }] : [], error: null, status: 200 });
      }
      return res({ data: [], error: null, status: 200 });
    };
    return q;
  };
}

describe('Q1: a failed companies read must not turn into "no revoke requested" (worker side)', () => {
  it('CONTROL: companies readable -> the revoke row is found (true)', async () => {
    expect(await revokeRequestedSince(P, db(false))).toBe(true);
  });
  it('PROBE: companies read errors -> unreadable (fail closed), never false', async () => {
    expect(await revokeRequestedSince(P, db(true))).not.toBe(false);
  });
});

describe('Q2: a failed companies read must not record the signal under the wrong key and answer 200 (web side)', () => {
  const call = async (companiesFails: boolean) => {
    const inserted: any[] = [];
    const res: any = { statusCode: 0, body: null, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; }, setHeader() { return this; } };
    await remoteLoginDisconnectHandler({ method: 'POST', query: { companyId: ORG }, body: {} } as any, res, {
      requireTenant: (async () => ({ userId: 'user-g', role: 'COMPANY_ADMIN' })) as any,
      table: db(companiesFails, inserted), rateLimit: async () => true, isMember: async () => true, revoke: jest.fn() as any, audit: jest.fn() as any,
    });
    const sig = inserted.find((i) => i.name === 'audit_events')?.row;
    return { status: res.statusCode, companyId: sig?.company_id };
  };
  it('CONTROL: companies readable -> signal keyed by company_id = org, 200', async () => {
    expect(await call(false)).toEqual({ status: 200, companyId: ORG });
  });
  it('PROBE: companies read errors -> not a 200 with a signal the worker cannot find (company_id null)', async () => {
    const r = await call(true);
    expect(r.status === 200 && r.companyId !== ORG).toBe(false);
  });
});
