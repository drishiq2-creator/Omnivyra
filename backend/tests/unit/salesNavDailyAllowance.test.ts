/**
 * Package G (round32 OWNER-BRIEF section 10, 2026-12-03): the REVISED Sales Navigator daily allowance. It SUPERSEDES
 * the 300/600 company cap (20270316000040, never applied, retired). The database is the authority
 * (20270316000050 salesnav_allowance_reserve / _limits / _status); Node passes an IDEMPOTENT reservation key and never
 * a cap of its own.
 *
 * Policy: free LinkedIn account 0; unverified 0; eligible SN default 200 when no policy row (owner 2026-12-04: "200
 * contacts per account per day"), absolute per-account ceiling 200; no company entitlement row = 0 (fail closed); Company
 * Admin allocates per account within the policy max; Super Admin sets the central policy within the approved bounds;
 * company allowance = SUM of eligible account allocations, capped by the entitlement; an account never exceeds its
 * own allocation. Internal limits only: they authorise nothing.
 *
 * Node side here: the reservation call shape (key, unit, no p_cap), the retry-once rule with the SAME key, refusals
 * that are not "today's limit" (never paused_daily_cap), the lost-response replay through the route, /status mapped
 * onto its unchanged field names, the admin configuration service (roles, bounds, tenant), and the migration pins.
 * Database side (atomicity, concurrency, replay, ceilings, privileges, audit, rollback guard):
 * backend/tests/realschema/salesnav_daily_allowance.test.ts and the PG17 replay C:/omnivyra-archive/tools/snda/.
 */
import { readFileSync, readdirSync, existsSync } from 'fs';
import { join } from 'path';
import { nextHandler, statusHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import * as contract from '../../services/salesNav/contract';
import {
  DEFAULT_SALESNAV_ACCOUNT_DAILY_ALLOWANCE, SALESNAV_ACCOUNT_DAILY_CEILING, SALESNAV_ALLOWANCE_UNIT, salesNavReservationKey,
} from '../../services/salesNav/contract';
import { bindSalesNavMember, reserveSalesNavQuota, startSalesNavRun, type SalesNavStoreDeps } from '../../services/salesNav/store';
import {
  currentPolicyMax, readCompanyEntitlement, readMemberSubscriptionEligibility, recordSeatEvidence, revokeCompanyEntitlement,
  revokeSeatEvidence, setAccountAllocation, setAccountSuspended, setCentralPolicy, setCompanyAllowance,
} from '../../services/salesNav/allowancePolicy';
import { resolveAllowanceActor, type ResolvedAllowanceActor } from '../../services/salesNav/allowanceActor';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const A = { organizationId: 'org-a', initiatedBy: 'user-a' };
const M1 = 'ACoAAAallowTest0001';
const DAY = '2026-11-21';
const NOW = new Date(`${DAY}T12:00:00Z`);
const RUN = '0b6f2c3e-1d2a-4c5b-8e9f-0a1b2c3d4e5f';
const KEY = `salesnav_run:${RUN}:page:0`;
const RESERVE = 'salesnav_allowance_reserve';
const deps = (db: ReturnType<typeof fakeDb>, extra: Partial<SalesNavStoreDeps> = {}): SalesNavStoreDeps =>
  ({ table: db.table, now: () => NOW, ...extra });
const row = (o: Record<string, unknown>) => ({ data: [{ replayed: false, refusal: null, ...o }], error: null, status: 200 });

describe('contract: the revised allowance constants (the 300/600 company cap is gone)', () => {
  it('owner 2026-12-04: no policy row -> default 200 contacts per account per day; absolute ceiling 200; unit imported_lead', () => {
    expect(DEFAULT_SALESNAV_ACCOUNT_DAILY_ALLOWANCE).toBe(200);
    expect(SALESNAV_ACCOUNT_DAILY_CEILING).toBe(200);
    expect(SALESNAV_ALLOWANCE_UNIT).toBe('imported_lead');
  });
  it('the refusal words, incl. company_not_entitled (no entitlement row / revoked: fail closed)', () => {
    expect([...contract.SALESNAV_ALLOWANCE_REFUSALS]).toEqual(['exhausted', 'not_owner', 'company_not_entitled', 'company_suspended',
      'account_suspended', 'not_eligible', 'eligibility_expired', 'attestation_agreement_lapsed']);   // 060: a lapsed Company Admin attestation
  });
  it('the superseded company-cap constants and resolver no longer exist', () => {
    const c = contract as Record<string, unknown>;
    expect(c.DEFAULT_SALESNAV_COMPANY_DAILY_CAP).toBeUndefined();
    expect(c.MAX_SALESNAV_COMPANY_DAILY_CAP).toBeUndefined();
    expect(c.resolveCompanyDailyCap).toBeUndefined();
  });
  it('salesNavReservationKey: one key per (run, page); anything malformed is null (no reservation without a key)', () => {
    expect(salesNavReservationKey(RUN, 0)).toBe(KEY);
    expect(salesNavReservationKey(RUN, 12)).toBe(`salesnav_run:${RUN}:page:12`);
    for (const [r, p] of [['', 0], ['not a uuid', 0], [RUN, -1], [RUN, 1.5], [RUN, 1000], [RUN, Number.NaN], [null, 0]] as const) {
      expect(salesNavReservationKey(r as never, p as never)).toBeNull();
    }
  });
});

describe('reserveSalesNavQuota: ONE idempotent database call, the key and the unit, never a Node cap', () => {
  async function bound() { const db = fakeDb(); await bindSalesNavMember(A, 'extension', M1, deps(db)); return db; }

  it('calls salesnav_allowance_reserve with the key and unit (no p_cap: the database resolves the allowance)', async () => {
    const db = await bound();
    const rpc = jest.fn(async () => row({ granted: 25, remaining: 125 }));
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25, reservationKey: KEY }, deps(db, { rpc })))
      .toEqual({ granted: 25, remaining: 125 });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith(RESERVE, {
      p_organization_id: 'org-a', p_member_id: M1, p_usage_day: DAY, p_count: 25, p_reservation_key: KEY, p_unit: 'imported_lead',
    });
  });

  it('no key -> granted 0 and NO database call (an unkeyed reservation could double-charge)', async () => {
    const db = await bound();
    const rpc = jest.fn(async () => row({ granted: 25, remaining: 125 }));
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25 } as never, deps(db, { rpc })))
      .toEqual({ granted: 0, remaining: 0 });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('neither the 074 member-only function nor the superseded 040 function is ever called', async () => {
    const db = await bound();
    const rpc = jest.fn(async () => row({ granted: 1, remaining: 149 }));
    await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 1, reservationKey: KEY }, deps(db, { rpc }));
    const fns = rpc.mock.calls.map((c) => (c as unknown[])[0]);
    expect(fns).toEqual([RESERVE]);
  });

  it('exhausted with some remaining -> retries ONCE with exactly that, under the SAME key', async () => {
    const db = await bound();
    const rpc = jest.fn()
      .mockResolvedValueOnce(row({ granted: 0, remaining: 7, refusal: 'exhausted' }))
      .mockResolvedValueOnce(row({ granted: 7, remaining: 0 }));
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25, reservationKey: KEY }, deps(db, { rpc })))
      .toEqual({ granted: 7, remaining: 0 });
    expect((rpc.mock.calls[1] as any[])[1]).toMatchObject({ p_count: 7, p_reservation_key: KEY });
  });

  it('a REPLAY (the key was granted before) returns the ORIGINAL grant and says so', async () => {
    const db = await bound();
    const rpc = jest.fn(async () => row({ granted: 10, remaining: 3, replayed: true }));
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25, reservationKey: KEY }, deps(db, { rpc })))
      .toEqual({ granted: 10, remaining: 3, replayed: true });
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it.each(['not_eligible', 'eligibility_expired', 'account_suspended', 'company_suspended', 'not_owner'])(
    'a refusal that is not today\'s limit (%s) -> granted 0, NO retry, the refusal is returned', async (refusal) => {
      const db = await bound();
      const rpc = jest.fn(async () => row({ granted: 0, remaining: 0, refusal }));
      expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25, reservationKey: KEY }, deps(db, { rpc })))
        .toEqual({ granted: 0, remaining: 0, refusal });
      expect(rpc).toHaveBeenCalledTimes(1);
    });

  it('control: exhausted at 0 remaining -> granted 0, NO retry, refusal exhausted', async () => {
    const db = await bound();
    const rpc = jest.fn(async () => row({ granted: 0, remaining: 0, refusal: 'exhausted' }));
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25, reservationKey: KEY }, deps(db, { rpc })))
      .toEqual({ granted: 0, remaining: 0, refusal: 'exhausted' });
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('an unknown refusal word is treated as a refusal (granted 0), never as a grant', async () => {
    const db = await bound();
    const rpc = jest.fn(async () => row({ granted: 0, remaining: 5, refusal: 'something_new' }));
    const r = await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25, reservationKey: KEY }, deps(db, { rpc }));
    expect(r.granted).toBe(0);
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('any database error grants 0', async () => {
    const db = await bound();
    const rpc = jest.fn(async () => ({ data: null, error: { code: '22023', message: 'reservation key reused' }, status: 400 }));
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25, reservationKey: KEY }, deps(db, { rpc })))
      .toEqual({ granted: 0, remaining: 0 });
  });

  it('the function missing (050 not applied), CONFIRMED once after a delay -> unavailable (never a fallback)', async () => {
    const db = await bound();
    const sleep = jest.fn(async () => {});
    const rpc = jest.fn(async () => ({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' }, status: 404 }));
    expect(await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25, reservationKey: KEY }, deps(db, { rpc, sleep })))
      .toEqual({ granted: 0, remaining: 0, unavailable: 'quota_function_unavailable' });
    expect(rpc.mock.calls.map((c) => (c as unknown[])[0])).toEqual([RESERVE, RESERVE]);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('a malformed grant (granted above the request, or not an integer) grants 0', async () => {
    const db = await bound();
    for (const bad of [{ granted: 26, remaining: 0 }, { granted: '5', remaining: 0 }, { granted: 5.5, remaining: 0 }]) {
      const rpc = jest.fn(async () => row(bad));
      expect((await reserveSalesNavQuota(A, { linkedinMemberId: M1, transport: 'extension', requested: 25, reservationKey: KEY }, deps(db, { rpc }))).granted).toBe(0);
    }
  });
});

// -- the route: /next carries the key, a lost response is replayed, refusals that are not the limit close the run ----
const ORG = 'org-a';
const USER = 'user-a';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/7534247697860702208';
function call(body: unknown, query: Record<string, string> = {}) {
  const res: any = { _status: 0, _json: undefined as any };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => {};
  return { req: { method: 'POST', query, body } as any, res };
}
/** A fake of salesnav_allowance_reserve WITH the ledger: the same key replays the original grant. */
function ledgerRpc(opts: { allowance?: number; refusal?: string | null; company?: number } = {}) {
  const ledger = new Map<string, number>();
  let used = 0;
  const allowance = opts.allowance ?? 150;
  const fn = jest.fn(async (name: string, a: any) => {
    if (name === 'salesnav_allowance_status') {
      return { data: [{ eligibility_category: 'sales_navigator', member_allowance: allowance, member_consumed: used,
        member_remaining: allowance - used, company_allowance: opts.company ?? allowance, company_consumed: used,
        company_remaining: (opts.company ?? allowance) - used, refusal: opts.refusal ?? null }], error: null, status: 200 };
    }
    if (opts.refusal) return row({ granted: 0, remaining: 0, refusal: opts.refusal });
    if (ledger.has(a.p_reservation_key)) return row({ granted: ledger.get(a.p_reservation_key), remaining: allowance - used, replayed: true });
    if (a.p_count > allowance - used) return row({ granted: 0, remaining: allowance - used, refusal: 'exhausted' });
    used += a.p_count; ledger.set(a.p_reservation_key, a.p_count);
    return row({ granted: a.p_count, remaining: allowance - used });
  });
  return { fn, used: () => used };
}
async function routeEnv(rpcOpts: Parameters<typeof ledgerRpc>[0] = {}) {
  const db = fakeDb();
  const rpc = ledgerRpc(rpcOpts);
  const st = { table: db.table, now: () => NOW };
  await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER }, 'extension', M1, st);
  const r = await startSalesNavRun({ organizationId: ORG, initiatedBy: USER }, { transport: 'extension', url: LIST }, st);
  if (!('runId' in r)) throw new Error('no run');
  const d: SalesNavExtensionDeps = {
    auth: async () => ({ session: { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' } }),
    gate: async () => ({ allowed: true, reason: 'cleared' }),
    governance: TPIG_PASS_THROUGH as never,
    legalCleared: () => true,
    store: { table: db.table, rpc: rpc.fn as never, now: () => NOW, sleep: async () => {} },
    screen: (async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 })) as never,
    ingest: (async ({ records }: any) => ({ organizationId: ORG, source: 's', total: records.length, succeeded: records.length, failed: 0, outcomes: [] })) as never,
    secretFor: () => 'test-only-session-secret',
    now: () => NOW,
  };
  return { db, rpc, deps: d, runId: r.runId };
}

describe('/next READS the allowance and charges nothing (harness gap 3; the key is used at import - salesNavChargeOnImport)', () => {
  it('/next calls salesnav_allowance_status for the run member and never salesnav_allowance_reserve', async () => {
    const e = await routeEnv();
    const { req, res } = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(req, res, e.deps);
    expect(res._json.command).toBe('read');
    expect(e.rpc.fn.mock.calls.map((c) => c[0])).toEqual(['salesnav_allowance_status']);
    expect((e.rpc.fn.mock.calls[0] as any[])[1]).toEqual({ p_organization_id: ORG, p_member_id: M1, p_usage_day: DAY });
    expect(e.rpc.used()).toBe(0);
  });

  it('the mark fails (503 RESERVATION_NOT_RECORDED, capConsumed 0); the retry reads again - NOTHING is charged at /next', async () => {
    const e = await routeEnv();
    let failMark = true;
    const table = (n: string) => {
      const b = e.db.table(n);
      if (n === 'salesnav_extraction_runs' && failMark) {
        const upd = b.update;
        b.update = (patch: any, o?: any) => (patch && 'pending_granted' in patch && patch.pending_granted !== null
          ? { ...b, eq: () => ({ eq: () => ({ eq: () => ({ eq: () => ({ is: async () => ({ error: { message: 'down' }, count: null }) }) }) }) }) }
          : upd(patch, o));
      }
      return b;
    };
    const failing = { ...e.deps, store: { ...e.deps.store, table } };
    const first = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(first.req, first.res, failing);
    expect(first.res._status).toBe(503);
    expect(first.res._json).toEqual({ error: 'RESERVATION_NOT_RECORDED', capConsumed: 0 });
    failMark = false;
    const retry = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(retry.req, retry.res, failing);
    expect(retry.res._json.command).toBe('read');
    expect(e.rpc.fn.mock.calls.filter((c) => c[0] === RESERVE)).toHaveLength(0);   // no reservation at /next
    expect(e.rpc.used()).toBe(0);                               // nothing charged by two /next calls
  });

  it.each(['not_eligible', 'eligibility_expired', 'account_suspended', 'company_suspended'])(
    'an allowance refusal (%s) CLOSES the run refused/gate_closed - never paused_daily_cap (no "resume tomorrow")', async (refusal) => {
      const e = await routeEnv({ refusal });
      const { req, res } = call({ attestedMemberId: URN }, { id: e.runId });
      await nextHandler(req, res, e.deps);
      expect(res._json).toMatchObject({ command: 'stop', status: 'refused', code: 'gate_closed' });
      expect(e.db.t.salesnav_extraction_runs[0]).toMatchObject({ status: 'refused', status_code: 'gate_closed' });
    });

  it('control: exhausted -> paused_daily_cap (today\'s limit, resumes tomorrow)', async () => {
    const e = await routeEnv({ allowance: 0 });
    const { req, res } = call({ attestedMemberId: URN }, { id: e.runId });
    await nextHandler(req, res, e.deps);
    expect(res._json).toMatchObject({ command: 'paused', status: 'paused_daily_cap', code: 'daily_cap' });
  });
});

describe('/status maps the allowance onto its UNCHANGED field names', () => {
  const BASE_KEYS = ['bound', 'cap', 'company_cap', 'company_remaining_today', 'enabled', 'gateReason',
    'member_remaining_today', 'remaining_today', 'run'];
  async function status(d: SalesNavExtensionDeps) { const { req, res } = call({}); await statusHandler(req, res, d); return res._json; }

  it('cap = the account allowance; company_cap = the aggregate; remaining_today = the strictest', async () => {
    const e = await routeEnv({ allowance: 120, company: 50 });
    const j = await status(e.deps);
    expect(j).toMatchObject({ cap: 120, member_remaining_today: 120, company_cap: 50, company_remaining_today: 50, remaining_today: 50 });
    expect(Object.keys(j).sort()).toEqual(BASE_KEYS.sort());
    expect(e.rpc.fn).toHaveBeenCalledWith('salesnav_allowance_status', { p_organization_id: ORG, p_member_id: M1, p_usage_day: DAY });
  });

  it('control: the member strictest -> remaining_today is the member remaining', async () => {
    const e = await routeEnv({ allowance: 30, company: 300 });
    expect(await status(e.deps)).toMatchObject({ remaining_today: 30, cap: 30, company_cap: 300 });
  });

  it('an allowance refusal is shown with ONE additive key (allowance_refusal), omitted otherwise', async () => {
    const e = await routeEnv({ allowance: 0, company: 0, refusal: 'not_eligible' });
    const j = await status(e.deps);
    expect(j).toMatchObject({ cap: 0, remaining_today: 0, allowance_refusal: 'not_eligible' });
    expect(Object.keys(j).sort()).toEqual([...BASE_KEYS, 'allowance_refusal'].sort());
  });

  it('an unreadable allowance -> remaining_today, cap, company_cap all null (never a default or a full cap)', async () => {
    const e = await routeEnv();
    const broken = { ...e.deps, store: { ...e.deps.store, rpc: (async () => ({ data: null, error: { code: '57014' }, status: 500 })) as never } };
    const j = await status(broken);
    expect(j).toMatchObject({ remaining_today: null, cap: null, member_remaining_today: null, company_cap: null, company_remaining_today: null });
  });

  it('a malformed status row (a non-integer) -> null, never a number', async () => {
    const e = await routeEnv();
    const bad = { ...e.deps, store: { ...e.deps.store, rpc: (async () => row({ member_allowance: '150', member_consumed: 0, company_allowance: 150, company_consumed: 0 })) as never } };
    expect(await status(bad)).toMatchObject({ remaining_today: null, cap: null });
  });
});

// -- the configuration service: SERVER-RESOLVED actors only (G-2), seat evidence (G-3) ----------------------------------
const SUPER_ID = '00000000-0000-4000-8000-00000000aaaa';
const ADMIN_ID = '00000000-0000-4000-8000-00000000bbbb';
function reqFor() { return { method: 'POST', query: {}, body: {}, headers: {} } as any; }
function resFor() { const r: any = { _status: 0, _json: undefined }; r.status = (c: number) => { r._status = c; return r; }; r.json = (b: unknown) => { r._json = b; return r; }; return r; }
/** The resolver with the EXISTING role lookup doubled (getUserCompanyRole: session -> SUPER_ADMIN / company role). */
async function actorAs(role: 'SUPER_ADMIN' | 'COMPANY_ADMIN' | 'CONTENT_CREATOR' | null, org: string, userId = role === 'SUPER_ADMIN' ? SUPER_ID : ADMIN_ID) {
  return resolveAllowanceActor(reqFor(), resFor(), { organizationId: org }, { userCompanyRole: async () => ({ role, userId }) });
}

describe('G-2: the actor is resolved on the SERVER from the session; a caller-supplied role is refused', () => {
  it('the resolver maps the session\'s platform / company role; anything else is no actor (403), no session is 401', async () => {
    expect(await actorAs('SUPER_ADMIN', 'org-a')).toMatchObject({ role: 'super_admin', userId: SUPER_ID });
    expect(await actorAs('COMPANY_ADMIN', 'org-a')).toMatchObject({ role: 'company_admin', userId: ADMIN_ID, organizationId: 'org-a' });
    const res = resFor();
    expect(await resolveAllowanceActor(reqFor(), res, { organizationId: 'org-a' }, { userCompanyRole: async () => ({ role: 'CONTENT_CREATOR' as never, userId: ADMIN_ID }) })).toBeNull();
    expect(res._status).toBe(403);
    const anon = resFor();
    expect(await resolveAllowanceActor(reqFor(), anon, { organizationId: 'org-a' }, { userCompanyRole: async () => ({ role: null, userId: null }) })).toBeNull();
    expect(anon._status).toBe(401);
    const thrown = resFor();
    expect(await resolveAllowanceActor(reqFor(), thrown, { organizationId: 'org-a' }, { userCompanyRole: async () => { throw new Error('db'); } })).toBeNull();
    expect(thrown._status).toBe(503);
  });
  it('the role in the request BODY is ignored: a Company Admin claiming super_admin resolves as company_admin', async () => {
    const req = { ...reqFor(), body: { role: 'super_admin', actor: { role: 'super_admin' } } };
    const a = await resolveAllowanceActor(req, resFor(), { organizationId: 'org-a' }, { userCompanyRole: async () => ({ role: 'COMPANY_ADMIN' as never, userId: ADMIN_ID }) });
    expect(a?.role).toBe('company_admin');
  });
  it('FORGED role: a hand-built { role: super_admin } object is refused by EVERY writer', async () => {
    const db = fakeDb();
    await bindSalesNavMember(A, 'extension', M1, deps(db));
    const forged = { userId: SUPER_ID, role: 'super_admin', organizationId: 'org-a' } as unknown as ResolvedAllowanceActor;
    const until = new Date(NOW.getTime() + 30 * 86400_000).toISOString();
    expect(await setCentralPolicy(forged, { category: 'sales_navigator', defaultDaily: 100, maxDaily: 150 }, deps(db))).toEqual({ ok: false, error: 'FORBIDDEN' });
    expect(await setCompanyAllowance(forged, { organizationId: 'org-a', entitlementDaily: 10 }, deps(db))).toEqual({ ok: false, error: 'FORBIDDEN' });
    expect(await setAccountAllocation(forged, { organizationId: 'org-a', memberId: M1, dailyAllocation: 10 }, deps(db))).toEqual({ ok: false, error: 'FORBIDDEN' });
    expect(await setAccountSuspended(forged, { organizationId: 'org-a', memberId: M1, suspended: true }, deps(db))).toEqual({ ok: false, error: 'FORBIDDEN' });
    expect(await recordSeatEvidence(forged, { organizationId: 'org-a', memberId: M1, evidenceRef: 'TICKET-1', expiresAt: until }, deps(db))).toEqual({ ok: false, error: 'FORBIDDEN' });
    expect(await revokeSeatEvidence(forged, { organizationId: 'org-a', memberId: M1 }, deps(db))).toEqual({ ok: false, error: 'FORBIDDEN' });
    expect(db.t.salesnav_allowance_policy).toHaveLength(0);
    expect(db.t.salesnav_account_eligibility).toHaveLength(0);
    // control: the SAME call with a server-resolved Super Admin is accepted
    expect(await setCentralPolicy(await actorAs('SUPER_ADMIN', 'org-a'), { category: 'sales_navigator', defaultDaily: 100, maxDaily: 150 }, deps(db))).toEqual({ ok: true });
  });
  it('a resolved actor cannot be re-labelled (frozen): mutating its role does not upgrade it', async () => {
    const a = await actorAs('COMPANY_ADMIN', 'org-a');
    expect(() => { (a as any).role = 'super_admin'; }).toThrow();
    expect(a!.role).toBe('company_admin');
  });
});

describe('allowancePolicy: roles, bounds, tenant (server-resolved actors)', () => {
  async function owned() { const db = fakeDb(); await bindSalesNavMember(A, 'extension', M1, deps(db)); return db; }

  it('central policy: Super Admin only, within 0 <= default <= max <= 200; free max must be 0', async () => {
    const db = fakeDb();
    const SUPER = await actorAs('SUPER_ADMIN', 'org-a');
    const ADMIN_A = await actorAs('COMPANY_ADMIN', 'org-a');
    expect(await setCentralPolicy(ADMIN_A!, { category: 'sales_navigator', defaultDaily: 100, maxDaily: 150 }, deps(db))).toEqual({ ok: false, error: 'FORBIDDEN' });
    for (const bad of [{ defaultDaily: 150, maxDaily: 201 }, { defaultDaily: 160, maxDaily: 150 }, { defaultDaily: -1, maxDaily: 10 }, { defaultDaily: 1.5, maxDaily: 10 }]) {
      expect(await setCentralPolicy(SUPER!, { category: 'sales_navigator', ...bad }, deps(db))).toEqual({ ok: false, error: 'OUT_OF_BOUNDS' });
    }
    expect(await setCentralPolicy(SUPER!, { category: 'linkedin_free', defaultDaily: 0, maxDaily: 5 }, deps(db))).toEqual({ ok: false, error: 'OUT_OF_BOUNDS' });
    expect(await setCentralPolicy(SUPER!, { category: 'sales_navigator', defaultDaily: 120, maxDaily: 180 }, deps(db))).toEqual({ ok: true });
    expect(db.t.salesnav_allowance_policy[0]).toMatchObject({ default_daily: 120, max_daily: 180, updated_by: SUPER_ID, actor_role: 'super_admin' });
  });

  it('allocation: Company Admin of the OWNING company only, 0..the policy max', async () => {
    const db = await owned();
    const ADMIN_A = await actorAs('COMPANY_ADMIN', 'org-a');
    const ADMIN_B = await actorAs('COMPANY_ADMIN', 'org-b');
    expect(await setAccountAllocation(ADMIN_B!, { organizationId: 'org-a', memberId: M1, dailyAllocation: 10 }, deps(db))).toEqual({ ok: false, error: 'FORBIDDEN' });
    expect(await setAccountAllocation(ADMIN_B!, { organizationId: 'org-b', memberId: M1, dailyAllocation: 10 }, deps(db))).toEqual({ ok: false, error: 'NOT_OWNED' });
    expect(await setAccountAllocation(ADMIN_A!, { organizationId: 'org-a', memberId: M1, dailyAllocation: 201 }, deps(db))).toEqual({ ok: false, error: 'OUT_OF_BOUNDS' });
    expect(await setAccountAllocation(ADMIN_A!, { organizationId: 'org-a', memberId: M1, dailyAllocation: 200 }, deps(db))).toEqual({ ok: true });
    await setCentralPolicy((await actorAs('SUPER_ADMIN', 'org-a'))!, { category: 'sales_navigator', defaultDaily: 120, maxDaily: 180 }, deps(db));
    expect(await setAccountAllocation(ADMIN_A!, { organizationId: 'org-a', memberId: M1, dailyAllocation: 190 }, deps(db))).toEqual({ ok: false, error: 'OUT_OF_BOUNDS' });
    expect(db.t.salesnav_account_allowance[0]).toMatchObject({ organization_id: 'org-a', daily_allocation: 200, updated_by: ADMIN_ID, actor_role: 'company_admin' });
  });

  it('company entitlement / suspension: Super Admin only, bounded; the first write must SET an entitlement (no NULL)', async () => {
    const db = fakeDb();
    const SUPER = await actorAs('SUPER_ADMIN', 'org-a');
    expect(await setCompanyAllowance((await actorAs('COMPANY_ADMIN', 'org-a'))!, { organizationId: 'org-a', entitlementDaily: 500 }, deps(db))).toEqual({ ok: false, error: 'FORBIDDEN' });
    expect(await setCompanyAllowance(SUPER!, { organizationId: 'org-a', entitlementDaily: -1 }, deps(db))).toEqual({ ok: false, error: 'OUT_OF_BOUNDS' });
    expect(await setCompanyAllowance(SUPER!, { organizationId: 'org-a', entitlementDaily: null as never }, deps(db))).toEqual({ ok: false, error: 'OUT_OF_BOUNDS' });
    expect(await setCompanyAllowance(SUPER!, { organizationId: 'org-a', suspended: true }, deps(db))).toEqual({ ok: false, error: 'INVALID' });   // no row yet: an entitlement is required
    expect(db.t.salesnav_company_allowance).toHaveLength(0);
    expect(await setCompanyAllowance(SUPER!, { organizationId: 'org-a', entitlementDaily: 300, suspended: true }, deps(db))).toEqual({ ok: true });
    expect(db.t.salesnav_company_allowance[0]).toMatchObject({ organization_id: 'org-a', entitlement_daily: 300, suspended: true, actor_role: 'super_admin', revoked_by: null });
    expect(await setCompanyAllowance(SUPER!, { organizationId: 'org-a', suspended: false }, deps(db))).toEqual({ ok: true });   // control: an existing row
  });

  it('account suspension: the owning Company Admin or a Super Admin', async () => {
    const db = await owned();
    expect(await setAccountSuspended((await actorAs('COMPANY_ADMIN', 'org-b'))!, { organizationId: 'org-a', memberId: M1, suspended: true }, deps(db))).toEqual({ ok: false, error: 'FORBIDDEN' });
    expect(await setAccountSuspended((await actorAs('COMPANY_ADMIN', 'org-a'))!, { organizationId: 'org-a', memberId: M1, suspended: true }, deps(db))).toEqual({ ok: true });
    expect(db.t.salesnav_account_allowance[0]).toMatchObject({ suspended: true });
  });

  it('a write failure is reported, never ok', async () => {
    const db = fakeDb({ failTable: 'salesnav_allowance_policy' });
    expect(await setCentralPolicy((await actorAs('SUPER_ADMIN', 'org-a'))!, { category: 'sales_navigator', defaultDaily: 100, maxDaily: 150 }, deps(db))).toEqual({ ok: false, error: 'WRITE_FAILED' });
  });
});

describe('owner 2026-12-04: no policy row -> 200; no company entitlement -> 0 (fail closed)', () => {
  it('currentPolicyMax: no row -> default 200 / max 200; an explicit row keeps its own values', async () => {
    const db = fakeDb();
    expect(await currentPolicyMax(deps(db))).toEqual({ defaultDaily: 200, maxDaily: 200 });
    await setCentralPolicy((await actorAs('SUPER_ADMIN', 'org-a'))!, { category: 'sales_navigator', defaultDaily: 150, maxDaily: 180 }, deps(db));
    expect(await currentPolicyMax(deps(db))).toEqual({ defaultDaily: 150, maxDaily: 180 });   // control: a set row is kept
  });
  it('readCompanyEntitlement: no row -> not_entitled; set -> entitled; revoked -> not_entitled; failed read -> unreadable', async () => {
    const db = fakeDb();
    const SUPER = (await actorAs('SUPER_ADMIN', 'org-a'))!;
    expect(await readCompanyEntitlement('org-a', deps(db))).toEqual({ state: 'not_entitled', entitlementDaily: null, suspended: false });
    await setCompanyAllowance(SUPER, { organizationId: 'org-a', entitlementDaily: 400 }, deps(db));
    expect(await readCompanyEntitlement('org-a', deps(db))).toEqual({ state: 'entitled', entitlementDaily: 400, suspended: false });
    expect(await revokeCompanyEntitlement(SUPER, { organizationId: 'org-a' }, deps(db))).toEqual({ ok: true });
    expect(await readCompanyEntitlement('org-a', deps(db))).toMatchObject({ state: 'not_entitled' });
    expect(db.t.salesnav_company_allowance[0]).toMatchObject({ revoked_by: SUPER_ID, updated_by: SUPER_ID, actor_role: 'super_admin' });
    await setCompanyAllowance(SUPER, { organizationId: 'org-a', entitlementDaily: 450 }, deps(db));       // re-set clears the revoke
    expect(await readCompanyEntitlement('org-a', deps(db))).toEqual({ state: 'entitled', entitlementDaily: 450, suspended: false });
    expect((await readCompanyEntitlement('org-a', deps(fakeDb({ failTable: 'salesnav_company_allowance' })))).state).toBe('unreadable');
  });
  it('revoke: Super Admin only (a Company Admin, a forged actor refused); no row -> NO_RECORD', async () => {
    const db = fakeDb();
    expect(await revokeCompanyEntitlement((await actorAs('COMPANY_ADMIN', 'org-a'))!, { organizationId: 'org-a' }, deps(db))).toEqual({ ok: false, error: 'FORBIDDEN' });
    expect(await revokeCompanyEntitlement({ userId: SUPER_ID, role: 'super_admin', organizationId: 'org-a' } as never, { organizationId: 'org-a' }, deps(db))).toEqual({ ok: false, error: 'FORBIDDEN' });
    expect(await revokeCompanyEntitlement((await actorAs('SUPER_ADMIN', 'org-a'))!, { organizationId: 'org-a' }, deps(db))).toEqual({ ok: false, error: 'NO_RECORD' });
  });
});

describe('G-3: Super Admin SEAT EVIDENCE is the only eligibility; readMemberSubscriptionEligibility', () => {
  async function owned() { const db = fakeDb(); await bindSalesNavMember(A, 'extension', M1, deps(db)); return db; }
  const inDays = (d: number) => new Date(NOW.getTime() + d * 86400_000).toISOString();

  it('no record -> unverified (nothing reports verified without a valid record)', async () => {
    const db = await owned();
    expect(await readMemberSubscriptionEligibility('org-a', M1, deps(db))).toEqual({ state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null, evidenceRef: null });
  });
  it('a Super Admin records seat evidence -> verified, with mechanism, verifiedAt, expiresAt; verified_by is the RESOLVED actor', async () => {
    const db = await owned();
    const SUPER = await actorAs('SUPER_ADMIN', 'org-a');
    expect(await recordSeatEvidence(SUPER!, { organizationId: 'org-a', memberId: M1, evidenceRef: 'SN-SEAT-2026-0042', expiresAt: inDays(30) }, deps(db))).toEqual({ ok: true });
    expect(await readMemberSubscriptionEligibility('org-a', M1, deps(db))).toEqual({
      state: 'verified', mechanism: 'super_admin_seat_evidence', verifiedAt: NOW.toISOString(), expiresAt: inDays(30), evidenceRef: 'SN-SEAT-2026-0042' });
    expect(db.t.salesnav_account_eligibility[0]).toMatchObject({ verified_by: SUPER_ID, updated_by: SUPER_ID, actor_role: 'super_admin', evidence_ref: 'SN-SEAT-2026-0042', revoked_at: null });
  });
  it('a Company Admin can never record seat evidence', async () => {
    const db = await owned();
    expect(await recordSeatEvidence((await actorAs('COMPANY_ADMIN', 'org-a'))!, { organizationId: 'org-a', memberId: M1, evidenceRef: 'X-1', expiresAt: inDays(30) }, deps(db))).toEqual({ ok: false, error: 'FORBIDDEN' });
    expect(db.t.salesnav_account_eligibility).toHaveLength(0);
  });
  it('expiry: an expired record reads "expired" (never verified); renew makes it verified again', async () => {
    const db = await owned();
    const SUPER = (await actorAs('SUPER_ADMIN', 'org-a'))!;
    await recordSeatEvidence(SUPER, { organizationId: 'org-a', memberId: M1, evidenceRef: 'SN-1', expiresAt: inDays(1) }, deps(db));
    const later = { ...deps(db), now: () => new Date(NOW.getTime() + 2 * 86400_000) };
    expect((await readMemberSubscriptionEligibility('org-a', M1, later)).state).toBe('expired');
    expect(await recordSeatEvidence(SUPER, { organizationId: 'org-a', memberId: M1, evidenceRef: 'SN-2', expiresAt: inDays(60) }, later)).toEqual({ ok: true });
    expect((await readMemberSubscriptionEligibility('org-a', M1, later)).state).toBe('verified');
    expect(db.t.salesnav_account_eligibility).toHaveLength(1);                                   // renewed in place (audited)
  });
  it('revoke -> unverified', async () => {
    const db = await owned();
    const SUPER = (await actorAs('SUPER_ADMIN', 'org-a'))!;
    await recordSeatEvidence(SUPER, { organizationId: 'org-a', memberId: M1, evidenceRef: 'SN-1', expiresAt: inDays(30) }, deps(db));
    expect(await revokeSeatEvidence(SUPER, { organizationId: 'org-a', memberId: M1 }, deps(db))).toEqual({ ok: true });
    expect((await readMemberSubscriptionEligibility('org-a', M1, deps(db))).state).toBe('unverified');
    expect(db.t.salesnav_account_eligibility[0]).toMatchObject({ revoked_by: SUPER_ID });
  });
  it('D-1: evidenceRef is returned for every state that HAS a record (verified, expired, revoked); null otherwise', async () => {
    const db = await owned();
    const SUPER = (await actorAs('SUPER_ADMIN', 'org-a'))!;
    expect((await readMemberSubscriptionEligibility('org-a', M1, deps(db))).evidenceRef).toBeNull();          // no record
    await recordSeatEvidence(SUPER, { organizationId: 'org-a', memberId: M1, evidenceRef: 'SN-REF-7', expiresAt: inDays(1) }, deps(db));
    expect(await readMemberSubscriptionEligibility('org-a', M1, deps(db))).toMatchObject({ state: 'verified', evidenceRef: 'SN-REF-7' });
    const later = { ...deps(db), now: () => new Date(NOW.getTime() + 2 * 86400_000) };
    expect(await readMemberSubscriptionEligibility('org-a', M1, later)).toMatchObject({ state: 'expired', evidenceRef: 'SN-REF-7' });
    await revokeSeatEvidence(SUPER, { organizationId: 'org-a', memberId: M1 }, deps(db));
    expect(await readMemberSubscriptionEligibility('org-a', M1, deps(db))).toEqual({
      state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null, evidenceRef: 'SN-REF-7' });     // the revoked record's ref
    db.t.salesnav_account_eligibility[0].mechanism = null;                                                   // malformed -> unreadable, no ref
    db.t.salesnav_account_eligibility[0].revoked_at = null; db.t.salesnav_account_eligibility[0].revoked_by = null;
    expect(await readMemberSubscriptionEligibility('org-a', M1, deps(db))).toEqual({
      state: 'unreadable', mechanism: null, verifiedAt: null, expiresAt: null, evidenceRef: null });
  });
  // G-SNDA-D2 (D-3 made airtight): a reference used EVER before for this account (prior_refs) is never reused
  const rec = (db: any, ref: string, days: number, extra: Record<string, unknown> = {}, d = deps(db)) =>
    actorAs('SUPER_ADMIN', 'org-a').then((S) => recordSeatEvidence(S!, { organizationId: 'org-a', memberId: M1, evidenceRef: ref, expiresAt: inDays(days), ...extra }, d));
  const rev = (db: any) => actorAs('SUPER_ADMIN', 'org-a').then((S) => revokeSeatEvidence(S!, { organizationId: 'org-a', memberId: M1 }, deps(db)));
  const REFUSED = { ok: false, error: 'NEW_EVIDENCE_REQUIRED' };
  it('D-3: a same-ref UN-REVOKE (record / renew the revoked ref) is refused', async () => {
    const db = await owned();
    await rec(db, 'SN-A', 30); await rev(db);
    expect(await rec(db, 'SN-A', 60)).toEqual(REFUSED);
    expect(await rec(db, 'SN-A', 60, { mustExist: true })).toEqual(REFUSED);
    expect((await readMemberSubscriptionEligibility('org-a', M1, deps(db))).state).toBe('unverified');
  });
  it('D-3: A -> B -> A is refused (A is in prior_refs)', async () => {
    const db = await owned();
    await rec(db, 'SN-A', 30);
    expect(await rec(db, 'SN-B', 30)).toEqual({ ok: true });                                                // control: a new ref
    expect(db.t.salesnav_account_eligibility[0].prior_refs).toEqual(['SN-A']);
    expect(await rec(db, 'SN-A', 60)).toEqual(REFUSED);
    expect(db.t.salesnav_account_eligibility[0].evidence_ref).toBe('SN-B');
  });
  it('D-3: A -> revoke -> B -> revoke -> A is refused', async () => {
    const db = await owned();
    await rec(db, 'SN-A', 30); await rev(db);
    expect(await rec(db, 'SN-B', 40)).toEqual({ ok: true });
    await rev(db);
    expect(await rec(db, 'SN-A', 50)).toEqual(REFUSED);
    expect((await readMemberSubscriptionEligibility('org-a', M1, deps(db))).state).toBe('unverified');
  });
  it('D-3: C -> B after B was revoked is refused', async () => {
    const db = await owned();
    await rec(db, 'SN-B', 30); await rev(db);
    expect(await rec(db, 'SN-C', 40)).toEqual({ ok: true });
    expect(await rec(db, 'SN-B', 50)).toEqual(REFUSED);
    expect(db.t.salesnav_account_eligibility[0].evidence_ref).toBe('SN-C');
  });
  // G-SNDA-D3 Q2: the database's own refusals are mapped by SQLSTATE + constraint name / HINT, never left as WRITE_FAILED
  function writeFails(db: ReturnType<typeof fakeDb>, error: Record<string, unknown>) {
    return (n: string) => {
      const b = db.table(n);
      if (n !== 'salesnav_account_eligibility') return b;
      const failing: any = { eq: () => failing, then: (res: (v: unknown) => void) => res({ data: null, error, status: 400 }) };
      b.update = () => failing;
      b.insert = () => failing;
      return b;
    };
  }
  const BOUND = { code: '23514', message: 'new row for relation "salesnav_account_eligibility" violates check constraint "salesnav_account_eligibility_prior_refs_bound"' };
  const TRIGGER = { code: '23514', hint: 'snda_new_evidence_required', message: 'SNDA eligibility: evidence_ref X was used before for this account (prior_refs)' };
  it('Q2: the prior_refs CAP (named constraint, 23514) -> EVIDENCE_HISTORY_FULL, never WRITE_FAILED', async () => {
    const db = await owned();
    await rec(db, 'SN-A', 30);
    expect(await rec(db, 'SN-Z', 30, {}, { ...deps(db), table: writeFails(db, BOUND) })).toEqual({ ok: false, error: 'EVIDENCE_HISTORY_FULL' });
  });
  it('Q2: the trigger\'s own 23514 (a race the pre-check missed) -> NEW_EVIDENCE_REQUIRED', async () => {
    const db = await owned();
    await rec(db, 'SN-A', 30);
    expect(await rec(db, 'SN-Z', 30, {}, { ...deps(db), table: writeFails(db, TRIGGER) })).toEqual(REFUSED);
    const fresh = await owned();                                                                    // owned, NO record: the INSERT path
    expect(fresh.t.salesnav_account_eligibility).toHaveLength(0);
    expect(await rec(fresh, 'SN-Y', 30, {}, { ...deps(fresh), table: writeFails(fresh, TRIGGER) })).toEqual(REFUSED);
  });
  it('Q2 controls: another CHECK (23514 without the bound name or the hint) and any other code stay WRITE_FAILED', async () => {
    const db = await owned();
    await rec(db, 'SN-A', 30);
    const other = { code: '23514', message: 'new row for relation "salesnav_account_eligibility" violates check constraint "salesnav_account_eligibility_expiry_bound"' };
    expect(await rec(db, 'SN-Z', 30, {}, { ...deps(db), table: writeFails(db, other) })).toEqual({ ok: false, error: 'WRITE_FAILED' });
    expect(await rec(db, 'SN-Z', 30, {}, { ...deps(db), table: writeFails(db, { code: '57014', message: 'timeout' }) })).toEqual({ ok: false, error: 'WRITE_FAILED' });
    // the constraint NAME is what counts: the bound's name inside another code is not the cap
    expect(await rec(db, 'SN-Z', 30, {}, { ...deps(db), table: writeFails(db, { ...BOUND, code: '23505' }) })).toEqual({ ok: false, error: 'WRITE_FAILED' });
  });
  it('D-3: a NEW ref with the SAME expiry is ALLOWED (restores, fresh verifiedAt)', async () => {
    const db = await owned();
    await rec(db, 'SN-OLD', 30); await rev(db);
    const later = { ...deps(db), now: () => new Date(NOW.getTime() + 3600_000) };
    expect(await rec(db, 'SN-NEW', 30, {}, later)).toEqual({ ok: true });
    expect(await readMemberSubscriptionEligibility('org-a', M1, later)).toMatchObject({
      state: 'verified', evidenceRef: 'SN-NEW', verifiedAt: new Date(NOW.getTime() + 3600_000).toISOString(), expiresAt: inDays(30) });
  });
  it('D-3 control: an UNREVOKED record may be renewed with the same reference', async () => {
    const db = await owned();
    const SUPER = (await actorAs('SUPER_ADMIN', 'org-a'))!;
    await recordSeatEvidence(SUPER, { organizationId: 'org-a', memberId: M1, evidenceRef: 'SN-SAME', expiresAt: inDays(30) }, deps(db));
    expect(await recordSeatEvidence(SUPER, { organizationId: 'org-a', memberId: M1, evidenceRef: 'SN-SAME', expiresAt: inDays(90) }, deps(db))).toEqual({ ok: true });
  });
  it('bounds: the evidence is a REFERENCE (no spaces, no @, <= 200), expiry after now and within 400 days; member owned', async () => {
    const db = await owned();
    const SUPER = (await actorAs('SUPER_ADMIN', 'org-a'))!;
    for (const ref of ['', ' ', 'has space', 'someone@example.com', 'x'.repeat(201), 'line\nbreak']) {
      expect(await recordSeatEvidence(SUPER, { organizationId: 'org-a', memberId: M1, evidenceRef: ref, expiresAt: inDays(30) }, deps(db))).toEqual({ ok: false, error: 'INVALID' });
    }
    for (const exp of [NOW.toISOString(), inDays(-1), inDays(401), 'not a date']) {
      expect(await recordSeatEvidence(SUPER, { organizationId: 'org-a', memberId: M1, evidenceRef: 'SN-1', expiresAt: exp }, deps(db))).toEqual({ ok: false, error: 'INVALID' });
    }
    expect(await recordSeatEvidence(SUPER, { organizationId: 'org-b', memberId: M1, evidenceRef: 'SN-1', expiresAt: inDays(30) }, deps(db))).toEqual({ ok: false, error: 'NOT_OWNED' });
    expect(db.t.salesnav_account_eligibility).toHaveLength(0);
  });
  it('a malformed or unreadable record is "unreadable" (never verified); another company sees unverified', async () => {
    const db = await owned();
    expect((await readMemberSubscriptionEligibility('org-a', M1, deps(fakeDb({ failTable: 'salesnav_account_eligibility' })))).state).toBe('unreadable');
    db.t.salesnav_account_eligibility.push({ organization_id: 'org-a', member_id: M1, provider: 'linkedin', product: 'sales_navigator',
      mechanism: null, verified_at: NOW.toISOString(), expires_at: inDays(30), revoked_at: null });
    expect((await readMemberSubscriptionEligibility('org-a', M1, deps(db))).state).toBe('unreadable');   // NULL mechanism
    db.t.salesnav_account_eligibility[0].mechanism = 'super_admin_seat_evidence';
    db.t.salesnav_account_eligibility[0].expires_at = 'garbage';
    expect((await readMemberSubscriptionEligibility('org-a', M1, deps(db))).state).toBe('unreadable');
    expect((await readMemberSubscriptionEligibility('org-b', M1, deps(db))).state).toBe('unverified');
  });
});

// -- the migration, its rollback, its reservation ---------------------------------------------------------------------
describe('20270316000050 salesnav_daily_allowance: file, rollback, reservation; 040 retired', () => {
  const root = join(__dirname, '..', '..', '..');
  const migDir = join(root, 'supabase', 'migrations');
  const file = join(migDir, '20270316000050_salesnav_daily_allowance.sql');
  const rbFile = join(migDir, 'rollbacks', 'salesnav_daily_allowance_rollback.sql');
  const sql = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const rb = existsSync(rbFile) ? readFileSync(rbFile, 'utf8') : '';
  const reservations = JSON.parse(readFileSync(join(root, 'scripts', 'migrations', 'version-reservations.json'), 'utf8')).reservations as Array<Record<string, string>>;

  it('is the only migration at its version; the superseded 040 file and rollback are gone', () => {
    expect(readdirSync(migDir).filter((f) => f.startsWith('20270316000050'))).toEqual(['20270316000050_salesnav_daily_allowance.sql']);
    expect(readdirSync(migDir).filter((f) => f.startsWith('20270316000040'))).toEqual([]);
    expect(existsSync(join(migDir, 'rollbacks', 'salesnav_company_daily_cap_rollback.sql'))).toBe(false);
  });
  it('040 is RETIRED in the registry (never applied, version spent); 050 by virality-82, APPLIED in production (no ledger row), in version order', () => {
    const r40 = reservations.find((r) => r.version === '20270316000040');
    expect(r40).toMatchObject({ status: 'retired' });
    expect(r40!.note).toMatch(/NEVER APPLIED/);
    const i50 = reservations.findIndex((r) => r.version === '20270316000050');
    // owner applied 050 on 2026-12-04T15:41:59Z (record 050-20261204-211132); marked in the style of 030
    expect(reservations[i50]).toMatchObject({ slug: 'salesnav_daily_allowance', status: 'reserved', owner: 'virality-82', evidence: 'PRODUCTION_CATALOG_VERIFIED' });
    expect(reservations[i50].note).toMatch(/^APPLIED IN PRODUCTION 2026-12-04T15:41:59Z by the owner/);
    expect(reservations[i50].note).toMatch(/NO ledger row/);
    expect(reservations[i50].note).not.toMatch(/NOT APPLIED anywhere/);
    expect(reservations[i50 - 1].version < '20270316000050').toBe(true);
  });
  it('is additive: 074 objects are not redefined, dropped or altered', () => {
    expect(sql).not.toMatch(/(CREATE|ALTER|DROP)\s+(OR REPLACE\s+)?(TABLE|FUNCTION)\s+(IF\s+(NOT\s+)?EXISTS\s+)?public\.salesnav_(daily_quota|consume_daily_quota)\b/i);
  });
  it('preflight: refuses re-apply, refuses while the superseded 040 objects exist, checks 073 / 074 and the 0..200 bound', () => {
    expect(sql).toMatch(/refusing to re-apply/);
    expect(sql).toMatch(/SUPERSEDED 20270316000040/);
    expect(sql).toMatch(/salesnav_member_owner \(073\) is missing/);
    expect(sql).toMatch(/PRIMARY KEY \(member_id, usage_day\)/);
    expect(sql).toMatch(/consumed <= 200/);
  });
  it('the policy bounds are CHECKs: 0 <= default <= max <= 200, free max 0, allocation 0..200, unit imported_lead only', () => {
    expect(sql).toMatch(/CHECK \(default_daily >= 0 AND default_daily <= max_daily AND max_daily <= 200\)/);
    expect(sql).toMatch(/CHECK \(eligibility_category <> 'linkedin_free' OR max_daily = 0\)/);
    expect(sql).toMatch(/daily_allocation >= 0 AND daily_allocation <= 200/);
    expect(sql).toMatch(/CHECK \(unit = 'imported_lead'\)/);
  });
  it('RLS on and REVOKE ALL from every client role AND service_role before the grants; postconditions both ways', () => {
    expect((sql.match(/ENABLE ROW LEVEL SECURITY/g) ?? []).length).toBe(7);   // G-3 added salesnav_account_eligibility
    expect(sql).not.toMatch(/FORCE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/REVOKE ALL ON TABLE[\s\S]*FROM PUBLIC, anon, authenticated, authenticator, service_role;/);
    expect(sql.indexOf('REVOKE ALL ON TABLE')).toBeLessThan(sql.indexOf('GRANT SELECT, INSERT ON TABLE public.salesnav_allowance_policy'));
    expect(sql).toMatch(/must NOT be FORCED/);
    expect(sql).toMatch(/a client role holds a privilege/);
    expect(sql).toMatch(/service_role must hold exactly/);
  });
  it('the ledger and the audit are immutable to service_role; the audit is written by a DEFINER trigger only', () => {
    expect(sql).toMatch(/GRANT SELECT, INSERT ON TABLE public\.salesnav_allowance_reservations TO service_role;/);
    expect(sql).toMatch(/GRANT SELECT ON TABLE public\.salesnav_allowance_config_audit TO service_role;/);
    expect(sql).toMatch(/salesnav_allowance_config_audit_trg\(\) RETURNS trigger\s+LANGUAGE plpgsql\s+SECURITY DEFINER/);
  });
  it('the reserve: owner FOR SHARE, company row FOR UPDATE BEFORE the key lookup, member row after; replay charges nothing', () => {
    const body = sql.slice(sql.indexOf('CREATE FUNCTION public.salesnav_allowance_reserve'), sql.indexOf('CREATE FUNCTION public.salesnav_allowance_status'));
    const owner = body.indexOf('FOR SHARE');
    const company = body.indexOf('FROM public.salesnav_company_allowance_usage q');
    const key = body.indexOf('FROM public.salesnav_allowance_reservations r');
    const member = body.indexOf('FROM public.salesnav_daily_quota d\n   WHERE d.member_id = p_member_id AND d.usage_day = p_usage_day\n     FOR UPDATE');
    expect(owner).toBeGreaterThan(0);
    expect(company).toBeGreaterThan(owner);
    expect(key).toBeGreaterThan(company);
    expect(member).toBeGreaterThan(key);
    const replay = body.slice(key, body.indexOf('RETURN;', key));
    expect(replay).not.toMatch(/UPDATE public\.|INSERT INTO public\./);
    expect(body).toMatch(/reservation key reused for another member or unit/);
    expect(body).toMatch(/a count or limit is missing after insert/);       // least() ignores NULL
  });
  it('the rollback: LOCK before the ack and the counts, an EXACT session-level ack, refuses on config / audit / recent data', () => {
    const guard = rb.slice(rb.indexOf('DO $guard$'), rb.indexOf('$guard$;'));
    expect(guard.indexOf('LOCK TABLE')).toBeGreaterThan(0);
    expect(guard.indexOf('LOCK TABLE')).toBeLessThan(guard.indexOf("current_setting('omnivyra.snda_rollback_ack', true)"));
    expect(guard).toMatch(/= 'discard-sn-allowance'/);
    expect(guard).not.toMatch(/lower\(|trim\(|ILIKE|LIKE/i);
    expect(guard).toMatch(/v_config > 0 OR v_audit > 0 OR v_recent_res > 0 OR v_recent_use > 0/);
    expect(rb.indexOf('$guard$;')).toBeLessThan(rb.indexOf('DROP FUNCTION'));
    expect(rb).toMatch(/074 must be untouched/);
    expect(rb).toMatch(/PGOPTIONS='-c omnivyra\.snda_rollback_ack=discard-sn-allowance'/);
  });
  it('G-3: the eligibility record - mechanism CHECK (seat evidence only), verified_by, evidence_ref, verified_at, expires_at > verified_at', () => {
    const t = sql.slice(sql.indexOf('CREATE TABLE IF NOT EXISTS public.salesnav_account_eligibility'), sql.indexOf('COMMENT ON TABLE public.salesnav_account_eligibility'));
    expect(t).toMatch(/mechanism\s+text\s+NOT NULL[\s\S]*CHECK \(mechanism = 'super_admin_seat_evidence'\)/);
    expect(t).toMatch(/verified_by\s+uuid\s+NOT NULL/);
    expect(t).toMatch(/evidence_ref\s+text\s+NOT NULL/);
    expect(t).toMatch(/verified_at\s+timestamptz\s+NOT NULL/);
    expect(t).toMatch(/expires_at\s+timestamptz\s+NOT NULL/);
    expect(t).toMatch(/CHECK \(expires_at > verified_at\)/);
    // the account row no longer carries a self-declared eligibility category
    const acct = sql.slice(sql.indexOf('CREATE TABLE IF NOT EXISTS public.salesnav_account_allowance'), sql.indexOf('COMMENT ON TABLE public.salesnav_account_allowance'));
    expect(acct).not.toMatch(/eligibility_category/);
  });
  it('G-3: limits count an account eligible ONLY with an unrevoked, unexpired seat-evidence record', () => {
    const lim = sql.slice(sql.indexOf('CREATE FUNCTION public.salesnav_allowance_limits'), sql.indexOf('CREATE FUNCTION public.salesnav_allowance_reserve'));
    expect(lim).toMatch(/mechanism = 'super_admin_seat_evidence'/);
    expect(lim).toMatch(/revoked_at IS NULL/);
    expect(lim).toMatch(/expires_at > now\(\)/);
  });
  it('G-6: a replay is per usage day, and re-checks the account / company state', () => {
    const body = sql.slice(sql.indexOf('CREATE FUNCTION public.salesnav_allowance_reserve'), sql.indexOf('CREATE FUNCTION public.salesnav_allowance_status'));
    expect(body).toMatch(/r\.reservation_key = p_reservation_key AND r\.usage_day = p_usage_day/);
    const replay = body.slice(body.indexOf('IF FOUND THEN'), body.indexOf('RETURN;', body.indexOf('IF FOUND THEN')) + 200);
    expect(replay).toMatch(/v_lim\.refusal IS NOT NULL/);
    expect(sql).toMatch(/CONSTRAINT salesnav_allowance_reservations_pkey PRIMARY KEY \(organization_id, reservation_key, usage_day\)/);
  });
  it('G-5: the rollback locks in the reserve order - usage, then reservations, then config and audit', () => {
    const lock = rb.slice(rb.indexOf('LOCK TABLE'), rb.indexOf('IN ACCESS EXCLUSIVE MODE'));
    const order = ['salesnav_company_allowance_usage', 'salesnav_allowance_reservations', 'salesnav_account_eligibility',
      'salesnav_account_allowance', 'salesnav_company_allowance', 'salesnav_allowance_policy', 'salesnav_allowance_config_audit']
      .map((t) => lock.search(new RegExp(`public\.${t}(?![a-z_])`)));   // whole names (company_allowance is a prefix of _usage)
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
  });
  it('owner 2026-12-04: limits default a missing policy row to 200; no / revoked entitlement -> company_not_entitled, allowance 0', () => {
    const lim = sql.slice(sql.indexOf('CREATE FUNCTION public.salesnav_allowance_limits'), sql.indexOf('CREATE FUNCTION public.salesnav_allowance_reserve'));
    expect(lim).toMatch(/v_sn_default := coalesce\(v_sn_default, 200\);/);
    expect(lim).not.toMatch(/coalesce\(v_sn_default, 150\)/);
    expect(lim).toMatch(/v_refusal := 'company_not_entitled'/);
    expect(lim).toMatch(/v_entitled := v_company\.entitlement_daily IS NOT NULL AND v_company\.revoked_at IS NULL;/);
    const t = sql.slice(sql.indexOf('CREATE TABLE IF NOT EXISTS public.salesnav_company_allowance ('), sql.indexOf('COMMENT ON TABLE public.salesnav_company_allowance'));
    expect(t).toMatch(/entitlement_daily integer\s+NOT NULL/);
    expect(t).toMatch(/salesnav_company_allowance_revoke_pair CHECK \(\(revoked_at IS NULL\) = \(revoked_by IS NULL\)\)/);
  });
  it('D-2: every reader touches the company USAGE table FIRST (the rollback order) - status, limits, reconcile', () => {
    const body = (name: string, next: string) => sql.slice(sql.indexOf(`CREATE FUNCTION public.${name}`), sql.indexOf(next, sql.indexOf(`CREATE FUNCTION public.${name}`) + 10));
    const status = body('salesnav_allowance_status', '$fn$;');
    expect(status.indexOf('FROM public.salesnav_company_allowance_usage')).toBeGreaterThan(0);
    expect(status.indexOf('FROM public.salesnav_company_allowance_usage')).toBeLessThan(status.indexOf('salesnav_allowance_limits('));
    const lim = body('salesnav_allowance_limits', '$fn$;');
    const firstRead = lim.search(/FROM public\.salesnav_/);
    expect(lim.slice(firstRead, firstRead + 50)).toMatch(/^FROM public\.salesnav_company_allowance_usage/);
    const rec = body('salesnav_allowance_reconcile', '$fn$;');
    const recFirst = rec.search(/FROM public\.salesnav_/);
    expect(rec.slice(recFirst, recFirst + 50)).toMatch(/^FROM public\.salesnav_company_allowance_usage/);
  });
  it('G-SNDA-D3 Q1: in the NEW-ref branch a revoke in the same change is refused, BEFORE the prior_refs check; refusals carry the machine hint', () => {
    const trg = sql.slice(sql.indexOf('CREATE FUNCTION public.salesnav_eligibility_stamp_trg'), sql.indexOf('$fn$;', sql.indexOf('CREATE FUNCTION public.salesnav_eligibility_stamp_trg')));
    const start = trg.indexOf('    IF NEW.revoked_by IS NOT NULL THEN\n      RAISE EXCEPTION');
    expect(start).toBeGreaterThan(0);                                                            // the guard exists
    expect(trg.slice(0, start)).toMatch(/NEW\.evidence_ref IS NOT DISTINCT FROM OLD\.evidence_ref[\s\S]*\n  ELSE\n[^\n]*\n$/);  // ... in the NEW-ref branch
    const newRef = trg.slice(start);
    expect(newRef).toMatch(/a new evidence_ref cannot be recorded in the same change as a revoke; restore with revoked_by = NULL, or revoke separately/);
    expect(newRef.indexOf('IF NEW.revoked_by IS NOT NULL THEN')).toBeLessThan(newRef.indexOf('NEW.evidence_ref = ANY (OLD.prior_refs)'));
    expect((trg.match(/HINT = 'snda_new_evidence_required'/g) ?? []).length).toBe(3);             // every refusal of the rule
  });
  it('G-SNDA-D2: prior_refs - the column, its bound, and the trigger as its ONLY writer (a caller value is overwritten)', () => {
    const t = sql.slice(sql.indexOf('CREATE TABLE IF NOT EXISTS public.salesnav_account_eligibility'), sql.indexOf('COMMENT ON TABLE public.salesnav_account_eligibility'));
    expect(t).toMatch(/prior_refs\s+text\[\]\s+NOT NULL DEFAULT '\{\}'/);
    expect(t).toMatch(/CONSTRAINT salesnav_account_eligibility_prior_refs_bound CHECK \(cardinality\(prior_refs\) <= 100\)/);
    const trg = sql.slice(sql.indexOf('CREATE FUNCTION public.salesnav_eligibility_stamp_trg'), sql.indexOf('$fn$;', sql.indexOf('CREATE FUNCTION public.salesnav_eligibility_stamp_trg')));
    expect(trg).toMatch(/NEW\.prior_refs := '\{\}'/);                                   // INSERT: computed, never the caller's
    expect(trg).toMatch(/NEW\.prior_refs := OLD\.prior_refs;/);                          // UPDATE: from OLD, never the caller's
    expect(trg).toMatch(/NEW\.evidence_ref = ANY \(OLD\.prior_refs\)/);                  // a used reference is never reused
    expect(trg).toMatch(/NEW\.prior_refs := OLD\.prior_refs \|\| OLD\.evidence_ref;/);    // a new reference appends the old
    expect(trg).toMatch(/cannot be un-revoked or renewed with the same evidence_ref/);  // rule 4
    expect(trg).not.toMatch(/needs a new expires_at/);                                   // the CT's same-expiry rule is GONE
    // postconditions in 050 for the column, its CHECK and the trigger
    expect(sql).toMatch(/SNDA postcondition: salesnav_account_eligibility\.prior_refs must be text\[\] NOT NULL DEFAULT/);
    expect(sql).toMatch(/SNDA postcondition: the prior_refs bound/);
    expect(sql).toMatch(/SNDA postcondition: the eligibility trigger must be the only writer of prior_refs/);
  });
});
