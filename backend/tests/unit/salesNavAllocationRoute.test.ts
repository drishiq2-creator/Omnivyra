/**
 * Gap (a), CT 2026-12-04: the Company Admin's PER-ACCOUNT allocation control.
 *   GET  /api/salesnav/allocation?companyId=   -> the company's linked accounts with their allocation, suspension,
 *                                                 eligibility state and today's use, and the company cap
 *   POST /api/salesnav/allocation { companyId, memberId, dailyAllocation | suspended }
 * The actor is SERVER-RESOLVED (allowanceActor.resolveAllowanceActor): the Company Admin of the OWNING company, or a
 * Super Admin; a role in the body is ignored. Writes go through Agent C's setAccountAllocation / setAccountSuspended
 * (bounds: 0..the policy max; the route adds: never above the company entitlement). The database audits every change
 * (050's DEFINER trigger; proven on PostgreSQL by the synthetic acceptance harness, step 3).
 */
import { allocationHandler, type AllocationDeps } from '../../apiHandlers/salesNav/allocationRoutes';
import { resolveAllowanceActor } from '../../services/salesNav/allowanceActor';
import { setCentralPolicy, setCompanyAllowance } from '../../services/salesNav/allowancePolicy';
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
const post = async (deps: AllocationDeps, body: Record<string, unknown>) => { const c = call('POST', body); await allocationHandler(c.req, c.res, deps); return c.res; };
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
    expect(g.accounts.find((a: any) => a.memberId === M1)).toMatchObject({ suspended: true, allowance: 0, usedToday: 7, refusal: 'account_suspended' });
    await post(e.deps, { companyId: ORG, memberId: M1, suspended: false });
    g = (await get(e.deps))._json;
    expect(g.accounts.find((a: any) => a.memberId === M1)).toMatchObject({ suspended: false, allowance: 120, refusal: null });
  });
  it('GET lists ONLY this company\'s accounts with allocation / state / today\'s use, and the company cap + entitlement', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const g = (await get(e.deps))._json;
    expect(g.accounts.map((a: any) => a.memberId)).toEqual([M1]);                     // never company B's member
    expect(g.accounts[0]).toMatchObject({ memberId: M1, state: 'unverified', dailyAllocation: null, suspended: false, usedToday: 7, allowance: 150 });
    expect(g.company).toEqual({ cap: 300, usedToday: 7, entitlementDaily: 180, policyMax: 200, policyDefault: 150 });
  });
  it('an unreadable store is 503, never an empty list', async () => {
    const e = await env({ [ORG]: 'COMPANY_ADMIN' });
    const broken = { ...e.deps, store: { ...e.store, table: () => { throw new Error('down'); } } } as never;
    expect((await get(broken))._status).toBe(503);
  });
});
