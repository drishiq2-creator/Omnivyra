/**
 * G N-3 (SN C 3702dbc4e): POST /api/salesnav/members/release - a Company Admin releases THIS company's ownership of a
 * LinkedIn member that has no binding left, ONLY through the 090 RPC (faked faithfully here: lock + check + delete in one
 * step; the SQL and its race are proven by the 090 replay and the realschema pin). Each refusal asserts its scenario first.
 */
import { memberOwnerReleaseHandler, type MemberOwnerReleaseDeps } from '../../apiHandlers/salesNav/memberOwnerRelease';

type Row = Record<string, any>;
const ORG = '00000000-0000-4000-8000-0000000000c1';
const ORG_B = '00000000-0000-4000-8000-0000000000c2';
const ADMIN = '00000000-0000-4000-8000-0000000000a3';
const MEMBER_USER = '00000000-0000-4000-8000-0000000000a2';
const M = 'ACoAAAreleaseMember001';
const MB = 'ACoAAAreleaseMemberB01';

let tables: Record<string, Row[]>;
const audits: Row[] = [];
const rpcCalls: Row[] = [];

function fakeRpc(fn: string, args: Record<string, unknown>) {
  rpcCalls.push({ fn, ...args });
  if (fn !== 'salesnav_release_member_owner') return Promise.resolve({ data: null, error: { code: 'PGRST202' }, status: 404 });
  const o = tables.salesnav_member_owner.find((r) => r.member_id === args.p_member);
  if (!o) return Promise.resolve({ data: 'absent', error: null, status: 200 });
  if (o.organization_id !== args.p_org) return Promise.resolve({ data: 'other_company', error: null, status: 200 });
  if (tables.salesnav_member_bindings.some((b) => b.member_id === args.p_member && b.organization_id === args.p_org)) return Promise.resolve({ data: 'in_use', error: null, status: 200 });
  tables.salesnav_member_owner = tables.salesnav_member_owner.filter((r) => r !== o);
  return Promise.resolve({ data: 'released', error: null, status: 200 });
}
const companiesTable = (name: string) => {
  const q: any = { select: () => q, eq: () => q, limit: async () => ({ data: name === 'companies' ? [{ id: ORG }] : [], error: null, status: 200 }),
    maybeSingle: async () => ({ data: name === 'companies' ? { id: ORG } : null, error: null, status: 200 }) };
  return q;
};

async function call(caller: { userId: string; role: string } | null, body: unknown, over: Partial<MemberOwnerReleaseDeps> = {}, method = 'POST') {
  const res: any = { statusCode: 0, body: undefined, headers: {} };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; return res; };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  const requireTenant = async (_q: unknown, r: any, cid: string, opts: unknown) => {
    expect(opts).toEqual({ noPlatformBypass: true });
    if (!caller) { r.status(403).json({ error: 'TENANT_ACCESS_DENIED' }); return null; }
    return { userId: caller.userId, organizationId: cid, role: caller.role, bypass: false };
  };
  await memberOwnerReleaseHandler({ method, query: { companyId: ORG }, body, headers: {} } as never, res, {
    requireTenant: requireTenant as never, table: companiesTable, rpc: fakeRpc, rateLimit: async () => true,
    audit: (async (e: Row) => { audits.push(e); }) as never, ...over,
  });
  return res;
}

beforeEach(() => {
  tables = { salesnav_member_owner: [{ member_id: M, organization_id: ORG }, { member_id: MB, organization_id: ORG_B }], salesnav_member_bindings: [] };
  audits.length = 0; rpcCalls.length = 0;
});

describe('POST /api/salesnav/members/release (G N-3)', () => {
  it('a Company Admin releases an UNBOUND member this company owns: 200 released, the owner row gone, audited (reason admin_release)', async () => {
    const res = await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { memberId: M });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ owner: 'released' });
    expect(tables.salesnav_member_owner.map((r) => r.member_id)).toEqual([MB]);
    expect(rpcCalls).toEqual([{ fn: 'salesnav_release_member_owner', p_member: M, p_org: ORG }]);
    expect(audits).toEqual([expect.objectContaining({ action: 'salesnav_member.owner_released', actorUserId: ADMIN,
      metadata: expect.objectContaining({ member_id: M, organization_id: ORG, reason: 'admin_release' }) })]);
  });

  it('a NON-admin member -> 403, nothing released, the RPC never called; CONTROL: the admin (first test)', async () => {
    expect(tables.salesnav_member_owner.some((r) => r.member_id === M && r.organization_id === ORG)).toBe(true);   // releasable
    const res = await call({ userId: MEMBER_USER, role: 'USER' }, { memberId: M });
    expect(res.statusCode).toBe(403);
    expect(rpcCalls).toEqual([]);
    expect(tables.salesnav_member_owner).toHaveLength(2);
  });

  it('not a member of the company (tenant guard) -> refused before anything', async () => {
    const res = await call(null, { memberId: M });
    expect(res.statusCode).toBe(403);
    expect(rpcCalls).toEqual([]);
  });

  it('a member STILL bound in the company -> 409 MEMBER_STILL_BOUND, kept; CONTROL: unbound -> released (first test)', async () => {
    tables.salesnav_member_bindings.push({ organization_id: ORG, user_id: MEMBER_USER, transport: 'extension', member_id: M });
    const res = await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { memberId: M });
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ error: 'MEMBER_STILL_BOUND', owner: 'in_use' });
    expect(tables.salesnav_member_owner.map((r) => r.member_id)).toContain(M);
    expect(audits).toEqual([]);
  });

  it('cross-tenant: ANOTHER company\'s member -> 404 MEMBER_NOT_OWNED (indistinguishable from unknown), its row untouched', async () => {
    const other = await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { memberId: MB });
    const unknownMember = await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { memberId: 'ACoAAAnobodyOwnsThis1' });
    expect(other.statusCode).toBe(404);
    expect(other.body).toEqual({ error: 'MEMBER_NOT_OWNED' });
    expect(unknownMember.body).toEqual(other.body);
    expect(tables.salesnav_member_owner).toContainEqual({ member_id: MB, organization_id: ORG_B });
    expect(audits).toEqual([]);
  });

  it('a non-canonical member id -> 400, no RPC', async () => {
    for (const memberId of ['', 'not-a-member', 42, null, { id: M }]) {
      const res = await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { memberId });
      expect(res.statusCode).toBe(400);
    }
    expect(rpcCalls).toEqual([]);
  });

  it('the RPC REFUSED (coded + status) -> 503 RELEASE_UNAVAILABLE, logged, no audit, kept', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const res = await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { memberId: M },
        { rpc: async () => ({ data: null, error: { code: 'PGRST202' }, status: 404 }) });
      expect(res.statusCode).toBe(503);
      expect(res.body).toEqual({ error: 'RELEASE_UNAVAILABLE', owner: 'unavailable' });
      expect(warn).toHaveBeenCalledWith('[salesnav] member release refused', expect.objectContaining({ member_id: M }));
      expect(audits).toEqual([]);
    } finally { warn.mockRestore(); }
  });

  it('the RPC answer is LOST (thrown) -> 200 owner:"unknown" + audit owner_release_unknown (never "kept", never "released")', async () => {
    const res = await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { memberId: M }, { rpc: async () => { throw new Error('lost'); } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ owner: 'unknown' });
    expect(audits).toEqual([expect.objectContaining({ action: 'salesnav_member.owner_release_unknown' })]);
  });

  it('G NB-3: the RPC missing on the first call but found on the re-check (stale cache) -> 200 released (sleep injected)', async () => {
    let n = 0; const sleeps: number[] = [];
    const res = await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { memberId: M }, {
      rpc: (fn: string, args: Record<string, unknown>) => { n += 1; return n === 1 ? Promise.resolve({ data: null, error: { code: 'PGRST202' }, status: 404 }) : fakeRpc(fn, args); },
      sleep: async (ms: number) => { sleeps.push(ms); } });
    expect([n, sleeps]).toEqual([2, [750]]);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ owner: 'released' });
  });

  it('POST only; rate-limited per (company, caller)', async () => {
    expect((await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { memberId: M }, {}, 'GET')).statusCode).toBe(405);
    const limited = await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { memberId: M }, { rateLimit: async () => false });
    expect(limited.statusCode).toBe(429);
    expect(rpcCalls).toEqual([]);
  });
});

/**
 * OWNER-BRIEF UI read: GET /api/salesnav/members/unbound - the LinkedIn members THIS company owns that have NO binding left
 * (what the settings page offers to release). Company Admin only, tenant-scoped, member ids only; unreadable -> 503.
 */
describe('GET /api/salesnav/members/unbound (owned members with no binding)', () => {
  const M2 = 'ACoAAAreleaseMember002';
  const reads: Array<{ table: string; filters: Array<[string, unknown]> }> = [];
  const filtering = (fail: Record<string, () => Promise<unknown>> = {}) => (name: string) => {
    const rec = { table: name, filters: [] as Array<[string, unknown]> };
    reads.push(rec);
    const preds: Array<(r: Row) => boolean> = [];
    let orderBy: string | null = null; let lim = Infinity;
    const q: any = {
      select: () => q,
      eq: (c: string, v: unknown) => { rec.filters.push([c, v]); preds.push((r) => r[c] === v); return q; },
      gt: (c: string, v: string) => { rec.filters.push([`gt:${c}`, v]); preds.push((r) => String(r[c]) > v); return q; },
      in: (c: string, v: unknown[]) => { rec.filters.push([`in:${c}`, v]); preds.push((r) => v.includes(r[c])); return q; },
      order: (c: string, o?: { ascending?: boolean }) => { rec.filters.push([`order:${c}`, o?.ascending]); orderBy = c; return q; },
      limit: (n: number) => { rec.filters.push(['limit', n]); lim = n; return q; },
      then: (res: any, rej: any) => {
        if (fail[name]) return fail[name]().then(res, rej);
        let rows = (tables[name] ?? []).filter((r) => preds.every((p) => p(r)));
        if (orderBy) { const k = orderBy; rows = [...rows].sort((a, b) => (String(a[k]) < String(b[k]) ? -1 : String(a[k]) > String(b[k]) ? 1 : 0)); }
        return Promise.resolve({ data: rows.slice(0, lim).map((r) => ({ ...r })), error: null, status: 200 }).then(res, rej);
      },
    };
    return q;
  };
  async function list(caller: { userId: string; role: string } | null, over: Record<string, unknown> = {}, method = 'GET', companyId = ORG) {
    const res: any = { statusCode: 0, body: undefined, headers: {} };
    res.setHeader = (k: string, v: string) => { res.headers[k] = v; return res; };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: unknown) => { res.body = b; return res; };
    const requireTenant = async (_q: unknown, r: any, cid: string, opts: unknown) => {
      expect(opts).toEqual({ noPlatformBypass: true });
      if (!caller) { r.status(403).json({ error: 'TENANT_ACCESS_DENIED' }); return null; }
      return { userId: caller.userId, organizationId: cid, role: caller.role, bypass: false };
    };
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { memberOwnerUnboundHandler } = require('../../apiHandlers/salesNav/memberOwnerRelease');
    await memberOwnerUnboundHandler({ method, query: { companyId }, headers: {} } as never, res, { requireTenant: requireTenant as never, table: filtering(), ...over });
    return res;
  }
  beforeEach(() => {
    reads.length = 0;
    tables.salesnav_member_owner.push({ member_id: M2, organization_id: ORG });
    tables.salesnav_member_bindings.push({ organization_id: ORG, user_id: MEMBER_USER, transport: 'extension', member_id: M2 });
    // another company's UNBOUND member (MB, ORG_B) is in the owner table from the outer beforeEach
  });

  it('a Company Admin sees ONLY this company\'s owned members with NO binding, ids only; bound (M2) and other-company (MB) members absent', async () => {
    expect(tables.salesnav_member_owner.map((r) => r.member_id).sort()).toEqual([M, M2, MB].sort());   // the scenario
    const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ members: [M] });
    expect(res.headers['Cache-Control']).toBe('no-store');
    // tenant-scoped reads: both carry organization_id = this company
    expect(reads.map((r) => r.table)).toEqual(['salesnav_member_owner', 'salesnav_member_bindings']);
    for (const r of reads) expect(Object.fromEntries(r.filters).organization_id).toBe(ORG);
  });

  it('CONTROL: once M2\'s binding is gone it is listed too', async () => {
    tables.salesnav_member_bindings = [];
    const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' });
    expect(res.body).toEqual({ members: [M, M2].sort() });
  });

  it('a NON-admin member -> 403 COMPANY_ADMIN_REQUIRED and NOTHING is read; not a member of the company -> refused by the tenant guard', async () => {
    const res = await list({ userId: MEMBER_USER, role: 'USER' });
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: 'COMPANY_ADMIN_REQUIRED' });
    expect(reads).toEqual([]);
    const outsider = await list(null);
    expect(outsider.statusCode).toBe(403);
    expect(reads).toEqual([]);
  });

  it('cross-tenant: an admin of company B asking for B sees only B\'s unbound member, never A\'s', async () => {
    const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, {}, 'GET', ORG_B);
    expect(res.body).toEqual({ members: [MB] });
  });

  it('either read failing (refused / lost / thrown / non-array) -> 503 STORE_UNREADABLE, never an empty list', async () => {
    const failures: Array<[string, () => Promise<unknown>]> = [
      ['refused', async () => ({ data: null, error: { code: '57014' }, status: 500 })],
      ['lost', async () => ({ data: null, error: { message: 'fetch failed' }, status: 0 })],
      ['thrown', async () => { throw new Error('socket hang up'); }],
      ['non-array', async () => ({ data: null, error: null, status: 200 })],
    ];
    for (const t of ['salesnav_member_owner', 'salesnav_member_bindings']) {
      for (const [name, f] of failures) {
        const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { table: filtering({ [t]: f }) });
        expect([t, name, res.statusCode, res.body]).toEqual([t, name, 503, { error: 'STORE_UNREADABLE' }]);
      }
    }
  });

  // G round-2 N-1: keyset paging (member_id ASC, member_id > last), the bindings read per page, honest truncation
  const many = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `ACoAAApageMember${String(from + i).padStart(4, '0')}`);
  const own = (ids: string[], org = ORG) => { tables.salesnav_member_owner = ids.map((m) => ({ member_id: m, organization_id: org })); };
  const bind = (ids: string[], org = ORG) => { tables.salesnav_member_bindings = ids.map((m) => ({ organization_id: org, user_id: MEMBER_USER, transport: 'extension', member_id: m })); };
  const ownerReads = () => reads.filter((r) => r.table === 'salesnav_member_owner');

  it('G N-1 RED-FIRST (G probe): 250 owned, the first 201 by member_id all bound, 49 unbound beyond -> those 49 are FOUND (never members:[])', async () => {
    const ids = many(250);
    own(ids); bind(ids.slice(0, 201));
    expect(ids.length - 201).toBe(49);                                                 // the scenario
    const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ members: ids.slice(201) });
  });

  it('G N-1: keyset paging - member_id ASC, each page after the previous page\'s last id, no duplicate and no skip across pages; the bindings read is per page', async () => {
    const ids = many(450);
    const unbound = ids.filter((_, i) => i % 3 === 0);
    own([...ids].reverse()); bind(ids.filter((_, i) => i % 3 !== 0));          // stored out of order: the ORDER BY decides
    const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ members: unbound });                              // 150, sorted, each once
    expect(new Set(res.body.members).size).toBe(res.body.members.length);
    const pages = ownerReads();
    expect(pages).toHaveLength(3);                                               // 200 + 200 + 50
    expect(pages.map((p) => Object.fromEntries(p.filters)['gt:member_id'])).toEqual([undefined, ids[199], ids[399]]);
    for (const p of pages) expect(Object.fromEntries(p.filters)).toMatchObject({ organization_id: ORG, 'order:member_id': true, limit: 200 });
    const bindingReads = reads.filter((r) => r.table === 'salesnav_member_bindings');
    expect(bindingReads.map((b) => (Object.fromEntries(b.filters)['in:member_id'] as string[]).length)).toEqual([200, 200, 50]);
    for (const b of bindingReads) expect(Object.fromEntries(b.filters).organization_id).toBe(ORG);
  });

  it('G N-1: 200 unbound collected with owner rows left -> truncated:true; CONTROL: exactly the rows there are -> truncated absent', async () => {
    const ids = many(300);
    own(ids); bind([]);
    const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' });
    expect(res.body).toEqual({ members: ids.slice(0, 200), truncated: true });
    own(ids.slice(0, 150)); reads.length = 0;
    const ctl = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' });
    expect(ctl.body).toEqual({ members: ids.slice(0, 150) });
    // exactly 200 owners, all unbound: the page is full, the peek finds no further row -> not truncated
    own(ids.slice(0, 200)); reads.length = 0;
    expect((await list({ userId: ADMIN, role: 'COMPANY_ADMIN' })).body).toEqual({ members: ids.slice(0, 200) });
    // 200 unbound in the middle of a page with more unbound after them -> truncated
    own(ids.slice(0, 250)); bind(ids.slice(0, 10)); reads.length = 0;
    expect((await list({ userId: ADMIN, role: 'COMPANY_ADMIN' })).body).toEqual({ members: ids.slice(10, 210), truncated: true });
  });

  it('G N-1: the page cap (25 pages) reached with nothing unbound -> members:[] WITH truncated:true (never a bare "none"); CONTROL: all owners checked and bound -> members:[] without it', async () => {
    const ids = many(25 * 200 + 1);
    own(ids); bind(ids);
    const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' });
    expect(ownerReads()).toHaveLength(25);
    expect(res.body).toEqual({ members: [], truncated: true });
    own(ids.slice(0, 400)); bind(ids.slice(0, 400)); reads.length = 0;
    const ctl = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' });
    expect(ctl.body).toEqual({ members: [] });
  });

  it('G N-1 (U4 re-pin): a page\'s bindings read that comes back FULL (1000 rows) or unreadable -> 503, never a guessed set; on a LATER page too', async () => {
    const ids = many(300);
    own(ids); bind(ids.slice(0, 150));                                          // page 1: 50 unbound, so page 2 is read
    // the second page's bindings read is full: 1000 rows
    let bindingCall = 0;
    const full = filtering();
    const second = (n: string) => {
      if (n !== 'salesnav_member_bindings') return full(n);
      bindingCall += 1;
      if (bindingCall < 2) return full(n);
      return filtering({ salesnav_member_bindings: async () => ({ data: Array.from({ length: 1000 }, () => ({ member_id: ids[250] })), error: null, status: 200 }) })(n);
    };
    const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { table: second });
    expect(bindingCall).toBe(2);                                                // the scenario: the first page answered, the second was full
    expect([res.statusCode, res.body]).toEqual([503, { error: 'STORE_UNREADABLE' }]);
    bindingCall = 0;
    const lost = (n: string) => {
      if (n !== 'salesnav_member_bindings') return full(n);
      bindingCall += 1;
      return bindingCall < 2 ? full(n) : filtering({ salesnav_member_bindings: async () => ({ data: null, error: { message: 'x' }, status: 0 }) })(n);
    };
    const res2 = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { table: lost });
    expect([res2.statusCode, res2.body]).toEqual([503, { error: 'STORE_UNREADABLE' }]);
    // CONTROL: 999 binding rows on a page is an answer
    const ok = (n: string) => (n !== 'salesnav_member_bindings' ? full(n)
      : filtering({ salesnav_member_bindings: async () => ({ data: Array.from({ length: 999 }, () => ({ member_id: ids[0] })), error: null, status: 200 }) })(n));
    expect((await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { table: ok })).statusCode).toBe(200);
  });

  // G round-3 B-1: replaces the round-2 "out of keyset order -> 503" pin, which DEFENDED the defect - the handler cannot
  // judge the database's collation order with a JS comparison. A page in an order JS would call "unordered" is the
  // database's order: it is answered, in that order.
  it('G round-3 B-1: an owner page in an order JS would call "unordered" is the DATABASE\'s order -> 200, answered in that order', async () => {
    const ids = many(5);
    own(ids); bind([]);
    const dbOrder = [ids[2], ids[0], ids[1]];
    const unordered = (n: string) => (n !== 'salesnav_member_owner' ? filtering()(n)
      : filtering({ salesnav_member_owner: async () => ({ data: dbOrder.map((m) => ({ member_id: m })), error: null, status: 200 }) })(n));
    const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { table: unordered });
    expect([res.statusCode, res.body]).toEqual([200, { members: dbOrder }]);
  });

  // G round-3 B-1: Postgres orders member_id by the DATABASE COLLATION (production: en_US.UTF-8, ICU), not by bytes. The
  // keyset must use only the database's own ORDER BY + gt(last); the handler must never compare ids itself.
  type Cmp = (a: string, b: string) => number;
  const byteCmp: Cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const enUS = new Intl.Collator('en-US', { sensitivity: 'variant' });
  const enCmp: Cmp = (a, b) => enUS.compare(a, b) || byteCmp(a, b);
  const collated = (cmp: Cmp, override: Record<string, () => Promise<unknown>> = {}) => (name: string) => {
    const rec = { table: name, filters: [] as Array<[string, unknown]> };
    reads.push(rec);
    const preds: Array<(r: Row) => boolean> = [];
    let lim = Infinity; let ord: string | null = null;
    const q: any = {
      select: () => q,
      eq: (c: string, v: unknown) => { rec.filters.push([c, v]); preds.push((r) => r[c] === v); return q; },
      gt: (c: string, v: string) => { rec.filters.push([`gt:${c}`, v]); preds.push((r) => cmp(String(r[c]), v) > 0); return q; },
      in: (c: string, v: unknown[]) => { rec.filters.push([`in:${c}`, v]); preds.push((r) => v.includes(r[c])); return q; },
      order: (c: string) => { ord = c; return q; },
      limit: (n: number) => { rec.filters.push(['limit', n]); lim = n; return q; },
      then: (res: any, rej: any) => {
        if (override[name]) return override[name]().then(res, rej);
        let rows = (tables[name] ?? []).filter((r) => preds.every((p) => p(r)));
        if (ord) { const k = ord; rows = [...rows].sort((a, b) => cmp(String(a[k]), String(b[k]))); }
        return Promise.resolve({ data: rows.slice(0, lim).map((r) => ({ ...r })), error: null, status: 200 }).then(res, rej);
      },
    };
    return q;
  };
  const REAL = ['ACoAABcDeFgHiJkLmN', 'ACoAABaXyZ0123456789', 'ACoAAB_xQ12345678901', 'ACoAAB-yQ12345678901', 'ACoAABZzQ12345678901', 'ACoAAC0aQ12345678901'];
  const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
  const mixed = (n: number) => { let s = 7; const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s; };
    const out = new Set<string>(); while (out.size < n) out.add('ACoAA' + Array.from({ length: 20 }, () => ALPHA[rnd() % ALPHA.length]).join('')); return [...out]; };

  it('G round-3 B-1 RED-FIRST: mixed-case ids (incl. _ and -) under an en-US collation -> 200 with all found, in the DATABASE\'s order; CONTROL: byte order too', async () => {
    own(REAL); bind([]);
    expect([...REAL].sort(enCmp)).not.toEqual([...REAL].sort(byteCmp));     // the scenario: the two orders really differ
    for (const [name, cmp] of [['en-US', enCmp], ['byte', byteCmp]] as const) {
      reads.length = 0;
      const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { table: collated(cmp) });
      expect([name, res.statusCode, res.body]).toEqual([name, 200, { members: [...REAL].sort(cmp) }]);
    }
  });

  it('G round-3 B-1: 450 random mixed-case ids across 3 keyset pages under en-US AND byte collations -> every unbound one exactly once (no dup, no skip)', async () => {
    const ids = mixed(450);
    const unbound = ids.filter((_, i) => i % 3 === 0);
    own(ids); bind(ids.filter((_, i) => i % 3 !== 0));
    for (const [name, cmp] of [['en-US', enCmp], ['byte', byteCmp]] as const) {
      reads.length = 0;
      const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { table: collated(cmp) });
      expect([name, res.statusCode]).toEqual([name, 200]);
      expect([name, res.body.members]).toEqual([name, [...unbound].sort(cmp)]);
      expect(ownerReads()).toHaveLength(3);
      expect(ownerReads().map((p) => Object.fromEntries(p.filters)['gt:member_id'])).toEqual([undefined, [...ids].sort(cmp)[199], [...ids].sort(cmp)[399]]);
    }
  });

  it('G round-3 B-1 (G probe P1 kept): 250 owners, the first 201 bound, under en-US -> the 49 beyond are found', async () => {
    const ids = many(250);
    own(ids); bind([...ids].sort(enCmp).slice(0, 201));
    const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { table: collated(enCmp) });
    expect(res.body).toEqual({ members: [...ids].sort(enCmp).slice(201) });
  });

  it('G sncd4 NB-a: a FIXED page boundary where en-US and byte order disagree (page 1 ends ACoAABaX..., page 2 starts ACoAABZz...) -> 200, both pages read, all found', async () => {
    // 199 fillers that sort first under BOTH orders, then the boundary pair: under en-US 'ACoAABaX' < 'ACoAABZz' (a < Z
    // ignoring case), under bytes 'Z' (0x5A) < 'a' (0x61). A cross-page JS check (page 2's first id must be > page 1's
    // last, compared in JS) would call this database order "out of order" and refuse it (G mutant B1b).
    const fillers = Array.from({ length: 199 }, (_, i) => `ACoAAA0${String(i).padStart(14, '0')}`);
    const lastOfPage1 = 'ACoAABaXyZ0123456789';
    const page2 = ['ACoAABZzQ12345678901', 'ACoAAC0aQ12345678901'];
    own([...fillers, lastOfPage1, ...page2]); bind(fillers);
    const sorted = [...fillers, lastOfPage1, ...page2].sort(enCmp);
    expect(sorted[199]).toBe(lastOfPage1);                                   // the scenario: the boundary falls exactly there
    expect(sorted[200]).toBe(page2[0]);
    expect(enCmp(lastOfPage1, page2[0])).toBeLessThan(0);                    // en-US: page 1's last < page 2's first
    expect(byteCmp(lastOfPage1, page2[0])).toBeGreaterThan(0);               // bytes: the opposite
    const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { table: collated(enCmp) });
    expect([res.statusCode, res.body]).toEqual([200, { members: [lastOfPage1, ...page2] }]);
    expect(ownerReads()).toHaveLength(2);
    expect(Object.fromEntries(ownerReads()[1].filters)['gt:member_id']).toBe(lastOfPage1);
  });

  it('G sncd4 NB-b: the boundary peek answering MORE than the 1 row it asked for -> 503 (never trusted as "more remain")', async () => {
    const ids = many(300);
    own(ids); bind([]);
    let call = 0;
    const t = collated(byteCmp, {});
    const table = (n: string) => {
      if (n !== 'salesnav_member_owner') return t(n);
      call += 1;
      return call === 1 ? t(n) : collated(byteCmp, { salesnav_member_owner: async () => ({
        data: [...ids].sort(byteCmp).slice(200, 202).map((m) => ({ member_id: m })), error: null, status: 200 }) })(n);
    };
    const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { table });
    expect(call).toBe(2);                                                    // the scenario: 200 found at a full page, so the peek ran
    expect([res.statusCode, res.body]).toEqual([503, { error: 'STORE_UNREADABLE' }]);
    // CONTROL: the same peek answering exactly 1 row -> 200 truncated
    let call2 = 0;
    const table2 = (n: string) => {
      if (n !== 'salesnav_member_owner') return t(n);
      call2 += 1;
      return call2 === 1 ? t(n) : collated(byteCmp, { salesnav_member_owner: async () => ({
        data: [...ids].sort(byteCmp).slice(200, 201).map((m) => ({ member_id: m })), error: null, status: 200 }) })(n);
    };
    const ok = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { table: table2 });
    expect([ok.statusCode, ok.body.truncated, ok.body.members.length]).toEqual([200, true, 200]);
  });

  it('G round-3 B-1: an id REPEATED across pages (the database re-serving a row) -> 503, never a duplicate in the list', async () => {
    const ids = many(250);
    own(ids); bind([]);
    let call = 0;
    const repeat = collated(byteCmp, { salesnav_member_owner: async () => {
      call += 1;
      const sorted = [...ids].sort(byteCmp);
      const page = call === 1 ? sorted.slice(0, 200) : sorted.slice(199, 250);   // page 2 repeats page 1's last id
      return { data: page.map((m) => ({ member_id: m })), error: null, status: 200 };
    } });
    bind(ids.slice(0, 100));                                                       // so page 1 holds < 200 unbound and page 2 is read
    const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { table: repeat });
    expect(call).toBe(2);                                                          // the scenario: page 2 was read
    expect([res.statusCode, res.body]).toEqual([503, { error: 'STORE_UNREADABLE' }]);
  });

  it('G round-3 NB-1/2/3: a non-string member id, a page over its limit, and the boundary peek unreadable (null data / thrown) -> 503 each', async () => {
    const ids = many(300);
    own(ids); bind([]);
    const ownerAnswer = (a: () => Promise<unknown>) => collated(byteCmp, { salesnav_member_owner: a });
    const nonString = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { table: ownerAnswer(async () => ({ data: [{ member_id: ids[0] }, { member_id: 42 }], error: null, status: 200 })) });
    expect(['non-string', nonString.statusCode]).toEqual(['non-string', 503]);
    const over = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { table: ownerAnswer(async () => ({ data: many(201).map((m) => ({ member_id: m })), error: null, status: 200 })) });
    expect(['over limit', over.statusCode]).toEqual(['over limit', 503]);
    for (const [name, peek] of [['null data', async () => ({ data: null, error: null, status: 200 })], ['thrown', async () => { throw new Error('lost'); }]] as const) {
      let call = 0;
      const t = collated(byteCmp, {});
      const table = (n: string) => {
        if (n !== 'salesnav_member_owner') return t(n);
        call += 1;
        return call === 1 ? t(n) : collated(byteCmp, { salesnav_member_owner: peek as () => Promise<unknown> })(n);
      };
      const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { table });
      expect(call).toBe(2);                                                        // the scenario: 200 found at a full page, so the peek ran
      expect([name, res.statusCode, res.body]).toEqual([name, 503, { error: 'STORE_UNREADABLE' }]);
    }
  });

  it('GET only (405 otherwise)', async () => {
    const res = await list({ userId: ADMIN, role: 'COMPANY_ADMIN' }, {}, 'POST');
    expect(res.statusCode).toBe(405);
    expect(res.headers.Allow).toBe('GET');
  });
});
