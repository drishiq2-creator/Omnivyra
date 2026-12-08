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

  it('POST only; rate-limited per (company, caller)', async () => {
    expect((await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { memberId: M }, {}, 'GET')).statusCode).toBe(405);
    const limited = await call({ userId: ADMIN, role: 'COMPANY_ADMIN' }, { memberId: M }, { rateLimit: async () => false });
    expect(limited.statusCode).toBe(429);
    expect(rpcCalls).toEqual([]);
  });
});
