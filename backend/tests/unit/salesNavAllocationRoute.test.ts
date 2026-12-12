/**
 * Gap (a), CT 2026-12-04: the Company Admin's PER-ACCOUNT allocation control.
 *   GET  /api/salesnav/allocation?companyId=   -> the company's linked accounts with their allocation, suspension,
 *                                                 eligibility state and today's use, and the company cap
 *   POST /api/salesnav/allocation?companyId= { accountKey, dailyAllocation | suspended }
 * G review (0a4fd8331): ONE tenant source for both methods - the QUERY companyId (what the route policy declares); a
 * body companyId that differs is refused (403). The LinkedIn member id never leaves the server: accounts are named by
 * an opaque per-company accountKey (+ a last-4 label) and mapped back server-side over the company's own accounts.
 * The actor is SERVER-RESOLVED (allowanceActor.resolveAllowanceActor): the Company Admin of the OWNING company, or a
 * Super Admin; a role in the body is ignored. Writes go through Agent C's setAccountAllocation / setAccountSuspended
 * (bounds: 0..the policy max; the route adds: never above the company entitlement). The database audits every change
 * (050's DEFINER trigger; proven on PostgreSQL by the synthetic acceptance harness, step 3).
 */
import { fixturePort } from '../helpers/tpigCurrencyFixturePort';
import { accountKeyFor, allocationHandler, type AllocationDeps } from '../../apiHandlers/salesNav/allocationRoutes';
import { resolveAllowanceActor } from '../../services/salesNav/allowanceActor';
import { recordSeatEvidence, setCentralPolicy, setCompanyAllowance } from '../../services/salesNav/allowancePolicy';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const ORG_B = '00000000-0000-4000-8000-0000000000b1';
const M1 = 'ACoAAAallocTest00001';
const M_B = 'ACoAAAallocTest00009';
const SUPER_ID = '00000000-0000-4000-8000-00000000aaaa';
const ADMIN_ID = '00000000-0000-4000-8000-00000000bbbb';
const MEMBER_ID = '00000000-0000-4000-8000-00000000cccc';
const NOW = new Date('2026-12-04T09:00:00Z');

function call(method: string, body: Record<string, unknown> = {}, query: Record<string, string> = {}) {
  const res: any = { _status: 0, _json: undefined };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => {};
  return { req: { method, query, body, headers: {} } as any, res };
}

/** role per company for the caller (the session's role lookup, as rbacService.getUserCompanyRole answers it). */
async function env(roles: Record<string, 'SUPER_ADMIN' | 'COMPANY_ADMIN' | 'CONTENT_CREATOR' | null>, userId = ADMIN_ID) {
  const db = fakeDb();
  const store = { table: db.table, now: () => NOW,
    // 050 salesnav_allowance_status double: what the database computes (allocation / suspension honoured)
    rpc: (async (fn: string, a: any) => {
      if (fn !== 'salesnav_allowance_status') return { data: null, error: { message: fn }, status: 500 };
      const acct = db.t.salesnav_account_allowance.find((r) => r.organization_id === a.p_organization_id && r.member_id === a.p_member_id);
      const suspended = acct?.suspended === true;
      const member = suspended ? 0 : (typeof acct?.daily_allocation === 'number' ? acct.daily_allocation : 150);
      return { data: [{ eligibility: 'verified', member_allowance: member, member_consumed: 7, member_remaining: member - 7,
        company_allowance: 300, company_consumed: 7, company_remaining: 293, refusal: suspended ? 'account_suspended' : null }], error: null, status: 200 };
    }) as never };
  await bindSalesNavMember({ organizationId: ORG, initiatedBy: 'u1' }, 'extension', M1, store);
  await bindSalesNavMember({ organizationId: ORG_B, initiatedBy: 'u2' }, 'extension', M_B, store);
  const superActor = await resolveAllowanceActor(call('GET').req, call('GET').res, { organizationId: ORG }, { userCompanyRole: async () => ({ role: 'SUPER_ADMIN', userId: SUPER_ID }) });
  await setCentralPolicy(superActor!, { category: 'sales_navigator', defaultDaily: 150, maxDaily: 200 }, store);
  await setCompanyAllowance(superActor!, { organizationId: ORG, entitlementDaily: 180 }, store);
  const deps: AllocationDeps = {
    store,
    requireTenant: async (_q: unknown, res: any, companyId?: string) => {
      if (roles[String(companyId)] === undefined) { res.status(403).json({ error: 'NOT_A_MEMBER' }); return null; }
      return { userId } as never;
    },
    userCompanyRole: async (_q: unknown, companyId: string) => ({ role: (roles[companyId] ?? null) as never, userId }),
  };
  return { db, deps, store };
}
/** POST as the panel does: companyId in the QUERY (and the body), the account by its opaque key. */
const post = async (deps: AllocationDeps, body: Record<string, unknown>) => {
  const { memberId, ...rest } = body;
  const b = memberId === undefined ? rest : { ...rest, accountKey: accountKeyFor(String(body.companyId), String(memberId)) };
  const c = call('POST', b, { companyId: String(body.companyId) }); await allocationHandler(c.req, c.res, deps); return c.res;
};
/** POST exactly as given (query and body). */
const postRaw = async (deps: AllocationDeps, body: Record<string, unknown>, query: Record<string, string>) => {
  const c = call('POST', body, query); await allocationHandler(c.req, c.res, deps); return c.res;
};
const KEY1 = () => accountKeyFor(ORG, M1);
const get = async (deps: AllocationDeps, companyId = ORG) => { const c = call('GET', {}, { companyId }); await allocationHandler(c.req, c.res, deps); return c.res; };
const acct = (db: ReturnType<typeof fakeDb>, org = ORG, m = M1) => db.t.salesnav_account_allowance.find((r) => r.organization_id === org && r.member_id === m);

describe('who may allocate', () => {
  it('CONTROL: the Company Admin of the OWNING company sets an allocation; the row carries the RESOLVED actor (the audit trigger copies it)', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const r = await post(e.deps, { companyId: ORG, memberId: M1, dailyAllocation: 120 });
    expect(r._status).toBe(200);
    expect(acct(e.db)).toMatchObject({ daily_allocation: 120, updated_by: ADMIN_ID, actor_role: 'company_admin' });
  });
  it('a Super Admin may allocate for any company', async () => {
    const e = await env({ [ORG]: 'SUPER_ADMIN' }, SUPER_ID);
    expect((await post(e.deps, { companyId: ORG, memberId: M1, dailyAllocation: 90 }))._status).toBe(200);
    expect(acct(e.db)).toMatchObject({ daily_allocation: 90, actor_role: 'super_admin' });
  });
  it('CROSS-TENANT: a Company Admin of company B is refused for company A (not a member: 403), nothing written', async () => {
    const e = await env({ [ORG_B]: 'COMPANY_ADMIN' });
    const r = await post(e.deps, { companyId: ORG, memberId: M1, dailyAllocation: 120, role: 'company_admin', organizationId: ORG_B });
    expect(r._status).toBe(403);
    expect(acct(e.db)).toBeUndefined();
  });
  it('CROSS-TENANT: company A\'s admin cannot allocate company B\'s account by naming it under A (NOT_OWNED 404)', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const r = await post(e.deps, { companyId: ORG, memberId: M_B, dailyAllocation: 10 });
    expect(r._status).toBe(404);
    expect(r._json).toEqual({ error: 'NOT_OWNED' });
    expect(e.db.t.salesnav_account_allowance).toHaveLength(0);
  });
  it('LIVE MEMBERSHIP FIRST: a departed admin (membership gone, a stale role lookup still says COMPANY_ADMIN) is refused before any role is read', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const roleLookup = jest.fn(async () => ({ role: 'COMPANY_ADMIN' as never, userId: ADMIN_ID }));
    const deps = { ...e.deps, userCompanyRole: roleLookup,
      requireTenant: (async (_q: unknown, res: any) => { res.status(403).json({ error: 'MEMBERSHIP_REMOVED' }); return null; }) as never };
    const r = await post(deps, { companyId: ORG, memberId: M1, dailyAllocation: 120 });
    expect(r._status).toBe(403);
    expect(roleLookup).not.toHaveBeenCalled();
    expect(acct(e.db)).toBeUndefined();
  });
  it('FORGED ROLE: a plain member claiming company_admin / super_admin in the body is refused (403), nothing written', async () => {
    const e = await env({ [ORG]: 'CONTENT_CREATOR' }, MEMBER_ID);
    for (const role of ['company_admin', 'super_admin', 'COMPANY_ADMIN', 'SUPER_ADMIN']) {
      const r = await post(e.deps, { companyId: ORG, memberId: M1, dailyAllocation: 120, role, actor: { role, userId: SUPER_ID } });
      expect(r._status).toBe(403);
    }
    expect(e.db.t.salesnav_account_allowance).toHaveLength(0);
  });
  it('the GET is admin-only too: a plain member gets 403 (control: the admin gets the list)', async () => {
    expect((await get((await env({ [ORG]: 'CONTENT_CREATOR' }, MEMBER_ID)).deps))._status).toBe(403);
    expect((await get((await env({ [ORG]: 'COMPANY_ADMIN' })).deps))._status).toBe(200);
  });
});

describe('bounds (C\'s writer: 0..policy max; the route: never above the entitlement)', () => {
  it.each([
    ['above the absolute ceiling (201)', 201, 400],
    ['above the company entitlement (190 > 180)', 190, 400],
    ['negative', -1, 400],
    ['not an integer', 12.5, 400],
    ['a string number', '50', 400],
  ])('%s -> %s, nothing written', async (_l, dailyAllocation, status) => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const r = await post(e.deps, { companyId: ORG, memberId: M1, dailyAllocation });
    expect(r._status).toBe(status);
    expect(r._json).toEqual({ error: 'OUT_OF_BOUNDS' });
    expect(acct(e.db)).toBeUndefined();
  });
  it('CONTROL: the entitlement itself (180) and 0 are accepted; null resets to the policy default', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    expect((await post(e.deps, { companyId: ORG, memberId: M1, dailyAllocation: 180 }))._status).toBe(200);
    expect((await post(e.deps, { companyId: ORG, memberId: M1, dailyAllocation: 0 }))._status).toBe(200);
    expect((await post(e.deps, { companyId: ORG, memberId: M1, dailyAllocation: null }))._status).toBe(200);
    expect(acct(e.db)).toMatchObject({ daily_allocation: null });
  });
  it('a policy max below the entitlement still bounds (max 100: 150 refused)', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const s = await resolveAllowanceActor(call('GET').req, call('GET').res, { organizationId: ORG }, { userCompanyRole: async () => ({ role: 'SUPER_ADMIN', userId: SUPER_ID }) });
    e.db.t.salesnav_allowance_policy.length = 0;
    await setCentralPolicy(s!, { category: 'sales_navigator', defaultDaily: 80, maxDaily: 100 }, e.store);
    expect((await post(e.deps, { companyId: ORG, memberId: M1, dailyAllocation: 150 }))._status).toBe(400);
    expect((await post(e.deps, { companyId: ORG, memberId: M1, dailyAllocation: 100 }))._status).toBe(200);
  });
  it('a body with neither dailyAllocation nor suspended -> 400 INVALID', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    expect((await post(e.deps, { companyId: ORG, memberId: M1 }))._json).toEqual({ error: 'INVALID' });
  });
});

describe('suspension and the read', () => {
  it('suspended -> the account reads 0 with account_suspended; resumed -> its allocation again', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    await post(e.deps, { companyId: ORG, memberId: M1, dailyAllocation: 120 });
    expect((await post(e.deps, { companyId: ORG, memberId: M1, suspended: true }))._status).toBe(200);
    expect(acct(e.db)).toMatchObject({ suspended: true, daily_allocation: 120, updated_by: ADMIN_ID });
    let g = (await get(e.deps))._json;
    expect(g.accounts.find((a: any) => a.accountKey === KEY1())).toMatchObject({ suspended: true, allowance: 0, usedToday: 7, refusal: 'account_suspended' });
    await post(e.deps, { companyId: ORG, memberId: M1, suspended: false });
    g = (await get(e.deps))._json;
    expect(g.accounts.find((a: any) => a.accountKey === KEY1())).toMatchObject({ suspended: false, allowance: 120, refusal: null });
  });
  it('GET lists ONLY this company\'s accounts with allocation / state / today\'s use, and the company cap + entitlement', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const g = (await get(e.deps))._json;
    expect(g.accounts.map((a: any) => a.accountKey)).toEqual([KEY1()]);              // never company B's account
    expect(g.accounts[0]).toMatchObject({ accountKey: KEY1(), label: `LinkedIn account ending ${M1.slice(-4)}`, state: 'unverified', dailyAllocation: null, suspended: false, usedToday: 7, allowance: 150 });
    expect(g.company).toEqual({ cap: 300, usedToday: 7, entitlementDaily: 180, policyMax: 200, policyDefault: 150, eligibleAllocationTotal: 0 });
  });
  it('an unreadable store is 503, never an empty list', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const broken = { ...e.deps, store: { ...e.store, table: () => { throw new Error('down'); } } } as never;
    expect((await get(broken))._status).toBe(503);
  });
});

describe('G review Q1: the tenant is the QUERY companyId for GET and POST (what the route policy declares)', () => {
  it('POST with the query naming ANOTHER company than the body -> 403 COMPANY_MISMATCH, nothing written (the body is never the tenant on its own)', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN', [ORG_B]: 'COMPANY_ADMIN' });
    const r = await postRaw(e.deps, { companyId: ORG, accountKey: KEY1(), dailyAllocation: 120 }, { companyId: ORG_B });
    expect(r._status).toBe(403);
    expect(r._json).toEqual({ error: 'COMPANY_MISMATCH' });
    expect(e.db.t.salesnav_account_allowance).toHaveLength(0);
  });
  it('POST with the company only in the BODY (no query) -> 400 COMPANY_REQUIRED, nothing written', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const r = await postRaw(e.deps, { companyId: ORG, accountKey: KEY1(), dailyAllocation: 120 }, {});
    expect(r._status).toBe(400);
    expect(e.db.t.salesnav_account_allowance).toHaveLength(0);
  });
  it('a cross-tenant POST through the query: an admin of B naming A in the query is refused by the membership check (403)', async () => {
    const e = await env({ [ORG_B]: 'COMPANY_ADMIN' });
    const r = await postRaw(e.deps, { accountKey: KEY1(), dailyAllocation: 120 }, { companyId: ORG });
    expect(r._status).toBe(403);
    expect(e.db.t.salesnav_account_allowance).toHaveLength(0);
  });
  it('CONTROL: query == body, or the query alone -> 200', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    expect((await postRaw(e.deps, { companyId: ORG, accountKey: KEY1(), dailyAllocation: 120 }, { companyId: ORG }))._status).toBe(200);
    expect((await postRaw(e.deps, { accountKey: KEY1(), dailyAllocation: 110 }, { companyId: ORG }))._status).toBe(200);
  });
});

describe('G review Q2: the LinkedIn member id never reaches a Company Admin', () => {
  it('GET carries no member id anywhere - an opaque accountKey and a last-4 label only', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const g = (await get(e.deps))._json;
    expect(JSON.stringify(g)).not.toContain(M1);
    expect(JSON.stringify(g)).not.toMatch(/ACoAA/);
    expect(g.accounts[0].accountKey).toMatch(/^acct_[0-9a-f]{24}$/);
  });
  it('the key is per company: the same member has a different key in another company (no cross-company correlation)', () => {
    expect(accountKeyFor(ORG, M1)).not.toBe(accountKeyFor(ORG_B, M1));
    expect(accountKeyFor(ORG, M1)).toBe(accountKeyFor(ORG, M1));
  });
  it('POST by key reaches the right account; a raw memberId is refused (400 ACCOUNT_KEY_REQUIRED); an unknown key is 404', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    expect((await postRaw(e.deps, { accountKey: KEY1(), dailyAllocation: 99 }, { companyId: ORG }))._status).toBe(200);
    expect(acct(e.db)).toMatchObject({ daily_allocation: 99 });
    const raw = await postRaw(e.deps, { memberId: M1, dailyAllocation: 10 }, { companyId: ORG });
    expect(raw._status).toBe(400);
    expect(raw._json).toEqual({ error: 'ACCOUNT_KEY_REQUIRED' });
    const unknown = await postRaw(e.deps, { accountKey: accountKeyFor(ORG_B, M_B), dailyAllocation: 10 }, { companyId: ORG });
    expect(unknown._status).toBe(404);
    expect(acct(e.db)).toMatchObject({ daily_allocation: 99 });
  });
  it('G F4: an invalid "suspended" beside a valid allocation -> 400 INVALID and NOTHING written (both fields checked before any write)', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const r = await postRaw(e.deps, { accountKey: KEY1(), dailyAllocation: 25, suspended: 'yes' }, { companyId: ORG });
    expect([r._status, r._json]).toEqual([400, { error: 'INVALID' }]);
    expect(acct(e.db)).toBeUndefined();
    // CONTROL: both valid -> both written
    const ok = await postRaw(e.deps, { accountKey: KEY1(), dailyAllocation: 25, suspended: true }, { companyId: ORG });
    expect(ok._status).toBe(200);
    expect(acct(e.db)).toMatchObject({ daily_allocation: 25, suspended: true });
  });
  it('G F4 mirror: an invalid dailyAllocation beside a valid "suspended" -> 400 OUT_OF_BOUNDS and NOTHING written', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const r = await postRaw(e.deps, { accountKey: KEY1(), dailyAllocation: -5, suspended: true }, { companyId: ORG });
    expect([r._status, r._json]).toEqual([400, { error: 'OUT_OF_BOUNDS' }]);
    expect(acct(e.db)).toBeUndefined();
  });
  it('G F8: a non-canonical STORED id is keyed by its canonical id on GET (the key POST maps)', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const RAW = 'ACoAAAallocTest00042';
    await e.db.table('salesnav_member_owner').insert({ member_id: `urn:li:fsd_profile:${RAW}`, organization_id: ORG });
    const keys = (await get(e.deps))._json.accounts.map((a: any) => a.accountKey);
    expect(keys).toContain(accountKeyFor(ORG, RAW));
    expect(keys).not.toContain(accountKeyFor(ORG, `urn:li:fsd_profile:${RAW}`));
  });
  it('the POST answer carries no member id either', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const r = await postRaw(e.deps, { accountKey: KEY1(), suspended: true }, { companyId: ORG });
    expect(JSON.stringify(r._json)).not.toMatch(/ACoAA/);
    expect(r._json.account).toMatchObject({ accountKey: KEY1(), suspended: true });
  });
});

describe('UAT-19/21/22 (accounts panel): the read fields the accounts section needs', () => {
  it('each account names its OWNER(S) - the company user(s) who bound it - and its seat evidence mechanism / dates (never the reference)', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const g = (await get(e.deps))._json;
    expect(g.accounts[0].ownerUserIds).toEqual(['u1']);
    expect(g.accounts[0].seat).toEqual({ mechanism: null, verifiedAt: null, expiresAt: null });
    expect(JSON.stringify(g)).not.toMatch(/ACoAA/);
  });
  it('the aggregate of ELIGIBLE accounts\' effective allocations is reported separately from the entitlement-capped company allowance', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    expect((await get(e.deps))._json.company.eligibleAllocationTotal).toBe(0);              // no seat evidence: 0
    const superActor = await resolveAllowanceActor(call('GET').req, call('GET').res, { organizationId: ORG }, { userCompanyRole: async () => ({ role: 'SUPER_ADMIN', userId: SUPER_ID }) });
    expect(await recordSeatEvidence(superActor!, { organizationId: ORG, memberId: M1, evidenceRef: 'SN-SEAT-1', expiresAt: '2027-06-01T00:00:00Z' }, e.store)).toEqual({ ok: true });
    let g = (await get(e.deps))._json;
    expect(g.company.eligibleAllocationTotal).toBe(150);                                    // default allocation
    expect(g.accounts[0].seat).toMatchObject({ mechanism: 'super_admin_seat_evidence', expiresAt: '2027-06-01T00:00:00.000Z' });
    expect(JSON.stringify(g)).not.toContain('SN-SEAT-1');
    await post(e.deps, { companyId: ORG, memberId: M1, dailyAllocation: 120 });
    expect((await get(e.deps))._json.company.eligibleAllocationTotal).toBe(120);
    await post(e.deps, { companyId: ORG, memberId: M1, suspended: true });
    g = (await get(e.deps))._json;
    expect(g.company.eligibleAllocationTotal).toBe(0);                                      // suspended: not counted
  });
  it('G F2: a verified seat whose 060 attestation LAPSED (refusal attestation_agreement_lapsed) is NOT counted; an unreadable status makes the total null, never a partial sum', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const superActor = await resolveAllowanceActor(call('GET').req, call('GET').res, { organizationId: ORG }, { userCompanyRole: async () => ({ role: 'SUPER_ADMIN', userId: SUPER_ID }) });
    expect(await recordSeatEvidence(superActor!, { organizationId: ORG, memberId: M1, evidenceRef: 'SN-SEAT-F2', expiresAt: '2027-06-01T00:00:00Z' }, e.store)).toEqual({ ok: true });
    expect((await get(e.deps))._json.company.eligibleAllocationTotal).toBe(150);            // CONTROL: counted
    const real = (e.store as any).rpc;
    (e.store as any).rpc = async (fn: string, a: any) => {
      const r = await real(fn, a);
      return { ...r, data: [{ ...r.data[0], eligibility: 'unverified', member_allowance: 0, member_remaining: 0, refusal: 'attestation_agreement_lapsed' }] };
    };
    expect((await get(e.deps))._json.company.eligibleAllocationTotal).toBe(0);              // lapsed: not counted
    (e.store as any).rpc = async () => ({ data: null, error: { message: 'boom' }, status: 500 });
    expect((await get(e.deps))._json.company.eligibleAllocationTotal).toBeNull();           // unreadable: unknown, not 0 / 150
  });
  it('G N1 (documented edge, pinned): a verified seat whose status refusal is COMPANY-level (not entitled / suspended) is still counted in the sum, while the company allowance is 0', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const superActor = await resolveAllowanceActor(call('GET').req, call('GET').res, { organizationId: ORG }, { userCompanyRole: async () => ({ role: 'SUPER_ADMIN', userId: SUPER_ID }) });
    expect(await recordSeatEvidence(superActor!, { organizationId: ORG, memberId: M1, evidenceRef: 'SN-SEAT-N1', expiresAt: '2027-06-01T00:00:00Z' }, e.store)).toEqual({ ok: true });
    const real = (e.store as any).rpc;
    for (const refusal of ['company_not_entitled', 'company_suspended']) {
      (e.store as any).rpc = async (fn: string, a: any) => {
        const r = await real(fn, a);
        return { ...r, data: [{ ...r.data[0], member_allowance: 0, member_remaining: 0, company_allowance: 0, company_remaining: 0, refusal }] };
      };
      const g = (await get(e.deps))._json;
      expect(g.company.eligibleAllocationTotal).toBe(150);   // counted (060's own sum may exclude a lapsed attestation here)
      expect(g.company.cap).toBe(0);                          // ...but nothing can run: the company allowance is 0
    }
  });
  it('an unreadable OWNER read says so (ownerUserIds null) and never "no owner"; the numbers still load', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const table = (n: string) => (n === 'salesnav_member_bindings' ? (() => { throw new Error('down'); })() : e.db.table(n));
    const g = await get({ ...e.deps, store: { ...e.store, table } } as never);
    expect(g._status).toBe(200);
    expect(g._json.accounts[0].ownerUserIds).toBeNull();
    expect(g._json.accounts[0].allowance).toBe(150);
  });
});

// Owner brief §7 (2026-12-08): the Company Admin allocation view shows an account's allowance only after the SAME
// seat / agreement currency check the run gate applies (allowanceDisplay.allowanceForDisplay).
describe('owner §7: the allocation view applies the seat / agreement currency check', () => {
  const FF = 'forward_flow_A_stamped_then_B_accepted_A_live';
  it('forward flow (A stamped, B accepted): the account shows 0 + attestation_agreement_lapsed and is not counted', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const g = await get({ ...e.deps, subscription: fixturePort(FF) } as never);
    expect(g._status).toBe(200);
    expect(g._json.accounts[0]).toMatchObject({ allowance: 0, refusal: 'attestation_agreement_lapsed' });
  });
  it('CONTROL: current -> the real allowance (150), no refusal', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const g = await get({ ...e.deps, subscription: fixturePort(FF, { catalogue: 'A' }) } as never);
    expect(g._json.accounts[0]).toMatchObject({ allowance: 150, refusal: null });
  });
});

// G F1 on §3 (2026-12-12): the attestation WORDING changed (the agreement is still current). 060's SQL cannot see the
// wording version, so the database still counts the seat (F5, documented); the display shows 0 + its own reason and
// the eligible-allocation total does not count it.
describe('G F1: a wording-changed attestation shows 0 + attestation_wording_changed and is not counted', () => {
  const wordingChanged = { async readMemberSubscriptionEligibility() {
    return { state: 'unverified', mechanism: 'company_admin_seat_attestation', verifiedAt: null, expiresAt: null, evidenceRef: 'CA-1', reason: 'attestation_wording_changed' };
  } };
  it('database counts it (150); the view shows 0 + attestation_wording_changed; total 0', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const superActor = await resolveAllowanceActor(call('GET').req, call('GET').res, { organizationId: ORG }, { userCompanyRole: async () => ({ role: 'SUPER_ADMIN', userId: SUPER_ID }) });
    expect(await recordSeatEvidence(superActor!, { organizationId: ORG, memberId: M1, evidenceRef: 'SN-SEAT-WC', expiresAt: '2027-06-01T00:00:00Z' }, e.store)).toEqual({ ok: true });
    const g = await get({ ...e.deps, subscription: wordingChanged } as never);
    expect(g._json.accounts[0]).toMatchObject({ allowance: 0, refusal: 'attestation_wording_changed' });
    expect(g._json.company.eligibleAllocationTotal).toBe(0);
  });
});

describe('owner §7: the allocation view names the SQL-side lapse the app does not see (revert loop)', () => {
  const RL = 'revert_loop_live_A_live_B_catalogue_A';
  const lapsed = (e: Awaited<ReturnType<typeof env>>) => ({ ...e.store, rpc: (async (fn: string) => (fn === 'salesnav_allowance_status'
    ? { data: [{ eligibility: 'lapsed', member_allowance: 0, member_consumed: 0, member_remaining: 0, company_allowance: 300, company_consumed: 7,
        company_remaining: 293, refusal: 'attestation_agreement_lapsed' }], error: null, status: 200 }
    : { data: null, error: { message: fn }, status: 500 })) as never });
  it('Node current, SQL lapsed: the account shows 0 + attestation_newer_acceptance_live', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const superActor = await resolveAllowanceActor(call('GET').req, call('GET').res, { organizationId: ORG }, { userCompanyRole: async () => ({ role: 'SUPER_ADMIN', userId: SUPER_ID }) });
    expect(await recordSeatEvidence(superActor!, { organizationId: ORG, memberId: M1, evidenceRef: 'SN-SEAT-RL', expiresAt: '2027-06-01T00:00:00Z' }, e.store)).toEqual({ ok: true });
    // scenario exists: with the database NOT lapsing it, this verified account IS counted (150)
    expect((await get({ ...e.deps, subscription: fixturePort(RL) } as never))._json.company.eligibleAllocationTotal).toBe(150);
    const g = await get({ ...e.deps, store: lapsed(e), subscription: fixturePort(RL) } as never);
    expect(g._json.accounts[0]).toMatchObject({ allowance: 0, refusal: 'attestation_newer_acceptance_live' });
    // not counted in the eligible-allocation total (the database's own sum excludes it too)
    expect(g._json.company.eligibleAllocationTotal).toBe(0);
  });
  it('CONTROL: Node lapsed too -> attestation_agreement_lapsed', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const g = await get({ ...e.deps, store: lapsed(e), subscription: fixturePort('forward_flow_A_stamped_then_B_accepted_A_live') } as never);
    expect(g._json.accounts[0]).toMatchObject({ allowance: 0, refusal: 'attestation_agreement_lapsed' });
  });
});
