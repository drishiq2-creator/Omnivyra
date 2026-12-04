/**
 * G-4 (review of b332bae16): the minimal Super Admin SEAT-EVIDENCE tool. Nothing else writes Sales Navigator
 * eligibility, so without it no account can ever read. GET lists a company's members with their eligibility state and
 * expiry; POST records / renews / revokes seat evidence for (company, member). The actor is SERVER-RESOLVED (G-2):
 * the existing session role lookup, never a role in the request.
 */
import { seatEvidenceHandler, type SeatEvidenceDeps } from '../../apiHandlers/salesNav/seatEvidenceRoutes';
import { readCompanyEntitlement, readMemberSubscriptionEligibility } from '../../services/salesNav/allowancePolicy';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const M1 = 'ACoAAAseatTest00001';
const M2 = 'ACoAAAseatTest00002';
const SUPER_ID = '00000000-0000-4000-8000-00000000aaaa';
const ADMIN_ID = '00000000-0000-4000-8000-00000000bbbb';
const NOW = new Date('2026-12-04T09:00:00Z');
const inDays = (d: number) => new Date(NOW.getTime() + d * 86400_000).toISOString();

function call(method: string, body: unknown = {}, query: Record<string, string> = {}) {
  const res: any = { _status: 0, _json: undefined };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => {};
  return { req: { method, query, body, headers: {} } as any, res };
}
async function env(role: 'SUPER_ADMIN' | 'COMPANY_ADMIN' | null) {
  const db = fakeDb();
  const store = { table: db.table, now: () => NOW };
  await bindSalesNavMember({ organizationId: ORG, initiatedBy: 'u' }, 'extension', M1, store);
  await bindSalesNavMember({ organizationId: ORG, initiatedBy: 'u2' }, 'rpa', M2, store);
  const deps: SeatEvidenceDeps = {
    store,
    userCompanyRole: async () => ({ role: role as never, userId: role === 'SUPER_ADMIN' ? SUPER_ID : role ? ADMIN_ID : null }),
    rateLimit: async () => true,
  };
  return { db, deps, store };
}
const post = async (deps: SeatEvidenceDeps, body: Record<string, unknown>) => { const c = call('POST', { companyId: ORG, memberId: M1, ...body }); await seatEvidenceHandler(c.req, c.res, deps); return c.res; };

describe('POST: record / renew / revoke seat evidence', () => {
  it('a Super Admin records -> verified (the read Agent B\'s gate uses agrees)', async () => {
    const e = await env('SUPER_ADMIN');
    const r = await post(e.deps, { action: 'record', evidenceRef: 'SN-SEAT-0042', expiresAt: inDays(30) });
    expect(r._status).toBe(200);
    expect(r._json).toMatchObject({ ok: true, eligibility: { state: 'verified', mechanism: 'super_admin_seat_evidence', expiresAt: inDays(30) } });
    expect((await readMemberSubscriptionEligibility(ORG, M1, e.store)).state).toBe('verified');
  });
  it('the row names the RESOLVED actor (the audit trigger copies it); a role in the body is ignored', async () => {
    const e = await env('SUPER_ADMIN');
    await post(e.deps, { action: 'record', evidenceRef: 'SN-1', expiresAt: inDays(30), role: 'company_admin', actorId: ADMIN_ID });
    expect(e.db.t.salesnav_account_eligibility[0]).toMatchObject({ verified_by: SUPER_ID, updated_by: SUPER_ID, actor_role: 'super_admin' });
  });
  it('a Company Admin is refused (403) and nothing is written - even claiming super_admin in the body', async () => {
    const e = await env('COMPANY_ADMIN');
    const r = await post(e.deps, { action: 'record', evidenceRef: 'SN-1', expiresAt: inDays(30), role: 'super_admin' });
    expect(r._status).toBe(403);
    expect(e.db.t.salesnav_account_eligibility).toHaveLength(0);
  });
  it('no session -> 401, nothing written', async () => {
    const e = await env(null);
    expect((await post(e.deps, { action: 'record', evidenceRef: 'SN-1', expiresAt: inDays(30) }))._status).toBe(401);
    expect(e.db.t.salesnav_account_eligibility).toHaveLength(0);
  });
  it('expiry -> the state becomes expired, never verified; renew restores verified', async () => {
    const e = await env('SUPER_ADMIN');
    await post(e.deps, { action: 'record', evidenceRef: 'SN-1', expiresAt: inDays(1) });
    const later = { ...e.store, now: () => new Date(NOW.getTime() + 2 * 86400_000) };
    expect((await readMemberSubscriptionEligibility(ORG, M1, later)).state).toBe('expired');
    const r = await post({ ...e.deps, store: later }, { action: 'renew', evidenceRef: 'SN-2', expiresAt: inDays(90) });
    expect(r._json).toMatchObject({ ok: true, eligibility: { state: 'verified' } });
  });
  it('renew of a member with no record is refused (record first)', async () => {
    const e = await env('SUPER_ADMIN');
    const r = await post(e.deps, { action: 'renew', evidenceRef: 'SN-2', expiresAt: inDays(90) });
    expect(r._status).toBe(409);
    expect(r._json).toEqual({ error: 'NO_RECORD' });
  });
  it('revoke -> unverified', async () => {
    const e = await env('SUPER_ADMIN');
    await post(e.deps, { action: 'record', evidenceRef: 'SN-1', expiresAt: inDays(30) });
    const r = await post(e.deps, { action: 'revoke' });
    expect(r._json).toMatchObject({ ok: true, eligibility: { state: 'unverified' } });
    expect((await readMemberSubscriptionEligibility(ORG, M1, e.store)).state).toBe('unverified');
  });
  it('D-3: after a revoke, record / renew with the SAME evidence -> 422 NEW_EVIDENCE_REQUIRED; new evidence restores it', async () => {
    const e = await env('SUPER_ADMIN');
    await post(e.deps, { action: 'record', evidenceRef: 'SN-OLD', expiresAt: inDays(30) });
    await post(e.deps, { action: 'revoke' });
    for (const action of ['record', 'renew']) {
      const r = await post(e.deps, { action, evidenceRef: 'SN-OLD', expiresAt: inDays(60) });
      expect(r._status).toBe(422);
      expect(r._json).toEqual({ error: 'NEW_EVIDENCE_REQUIRED' });
    }
    expect((await readMemberSubscriptionEligibility(ORG, M1, e.store)).state).toBe('unverified');
    const ok = await post(e.deps, { action: 'record', evidenceRef: 'SN-NEW', expiresAt: inDays(60) });          // control
    expect(ok._status).toBe(200);
    expect(ok._json).toMatchObject({ ok: true, eligibility: { state: 'verified', evidenceRef: 'SN-NEW' } });
  });
  it('G-SNDA-D3 Q2: the reference CAP -> 409 EVIDENCE_HISTORY_FULL; the trigger own refusal (a race) -> 422 NEW_EVIDENCE_REQUIRED', async () => {
    const e = await env('SUPER_ADMIN');
    await post(e.deps, { action: 'record', evidenceRef: 'SN-A', expiresAt: inDays(30) });
    const failing = (error: Record<string, unknown>) => ({ ...e.deps, store: { ...e.store, table: (n: string) => {
      const b = e.db.table(n);
      if (n !== 'salesnav_account_eligibility') return b;
      const f: any = { eq: () => f, then: (res: (v: unknown) => void) => res({ data: null, error, status: 400 }) };
      b.update = () => f; b.insert = () => f;
      return b;
    } } });
    const cap = await post(failing({ code: '23514', message: 'new row for relation "salesnav_account_eligibility" violates check constraint "salesnav_account_eligibility_prior_refs_bound"' }),
      { action: 'record', evidenceRef: 'SN-B', expiresAt: inDays(30) });
    expect([cap._status, cap._json]).toEqual([409, { error: 'EVIDENCE_HISTORY_FULL' }]);
    const race = await post(failing({ code: '23514', hint: 'snda_new_evidence_required', message: 'SNDA eligibility: ...' }),
      { action: 'record', evidenceRef: 'SN-B', expiresAt: inDays(30) });
    expect([race._status, race._json]).toEqual([422, { error: 'NEW_EVIDENCE_REQUIRED' }]);
    const other = await post(failing({ code: '57014', message: 'timeout' }), { action: 'record', evidenceRef: 'SN-B', expiresAt: inDays(30) });
    expect(other._status).toBe(503);                                                                    // control
  });
  it('G-SNDA-D2: A -> revoke -> B -> revoke -> A is 422; C -> B after B was revoked is 422; a new ref with the SAME expiry is 200', async () => {
    const e = await env('SUPER_ADMIN');
    await post(e.deps, { action: 'record', evidenceRef: 'SN-A', expiresAt: inDays(30) });
    await post(e.deps, { action: 'revoke' });
    expect((await post(e.deps, { action: 'record', evidenceRef: 'SN-B', expiresAt: inDays(30) }))._status).toBe(200);  // new ref, SAME expiry: allowed
    await post(e.deps, { action: 'revoke' });
    const again = await post(e.deps, { action: 'record', evidenceRef: 'SN-A', expiresAt: inDays(70) });
    expect([again._status, again._json]).toEqual([422, { error: 'NEW_EVIDENCE_REQUIRED' }]);
    expect((await post(e.deps, { action: 'record', evidenceRef: 'SN-C', expiresAt: inDays(70) }))._status).toBe(200);
    const cb = await post(e.deps, { action: 'record', evidenceRef: 'SN-B', expiresAt: inDays(80) });
    expect([cb._status, cb._json]).toEqual([422, { error: 'NEW_EVIDENCE_REQUIRED' }]);
    expect((await readMemberSubscriptionEligibility(ORG, M1, e.store))).toMatchObject({ state: 'verified', evidenceRef: 'SN-C' });
  });
  it('validation: unknown action, a bad member, a bad reference, a past expiry -> 400; a member the company does not own -> 404', async () => {
    const e = await env('SUPER_ADMIN');
    expect((await post(e.deps, { action: 'approve' }))._status).toBe(400);
    expect((await post(e.deps, { action: 'record', memberId: 'Ada', evidenceRef: 'SN-1', expiresAt: inDays(30) }))._status).toBe(400);
    expect((await post(e.deps, { action: 'record', evidenceRef: 'has a name@x.y', expiresAt: inDays(30) }))._status).toBe(400);
    expect((await post(e.deps, { action: 'record', evidenceRef: 'SN-1', expiresAt: inDays(-1) }))._status).toBe(400);
    expect((await post(e.deps, { action: 'record', memberId: 'ACoAAAseatTest00099', evidenceRef: 'SN-1', expiresAt: inDays(30) }))._status).toBe(404);
    expect(e.db.t.salesnav_account_eligibility).toHaveLength(0);
  });
  it('the rate limit is applied first', async () => {
    const e = await env('SUPER_ADMIN');
    const limited = await post({ ...e.deps, rateLimit: async (_q, res) => { res.status(429).json({ error: 'RATE_LIMITED' }); return false; } },
      { action: 'record', evidenceRef: 'SN-1', expiresAt: inDays(30) });
    expect(limited._status).toBe(429);
    expect(e.db.t.salesnav_account_eligibility).toHaveLength(0);
  });
});

describe('GET: the members of a company with their eligibility state and expiry', () => {
  it('lists every owned member: verified / unverified / expired, with expiry; never a person name', async () => {
    const e = await env('SUPER_ADMIN');
    await post(e.deps, { action: 'record', evidenceRef: 'SN-1', expiresAt: inDays(30) });
    const c = call('GET', {}, { companyId: ORG });
    await seatEvidenceHandler(c.req, c.res, e.deps);
    expect(c.res._status).toBe(200);
    const byId = Object.fromEntries(c.res._json.members.map((m: any) => [m.memberId, m]));
    expect(byId[M1]).toMatchObject({ state: 'verified', expiresAt: inDays(30), evidenceRef: 'SN-1' });
    expect(byId[M2]).toMatchObject({ state: 'unverified', expiresAt: null });
  });
  it('a Company Admin cannot list (403); a missing companyId is 400; an unreadable store is 503 (never "no members")', async () => {
    const ca = await env('COMPANY_ADMIN');
    const c = call('GET', {}, { companyId: ORG });
    await seatEvidenceHandler(c.req, c.res, ca.deps);
    expect(c.res._status).toBe(403);
    const sa = await env('SUPER_ADMIN');
    const noOrg = call('GET', {}, {});
    await seatEvidenceHandler(noOrg.req, noOrg.res, sa.deps);
    expect(noOrg.res._status).toBe(400);
    const broken = { ...sa.deps, store: { ...sa.store, table: fakeDb({ failTable: 'salesnav_member_owner' }).table } };
    const b = call('GET', {}, { companyId: ORG });
    await seatEvidenceHandler(b.req, b.res, broken);
    expect(b.res._status).toBe(503);
  });
  it('other methods -> 405', async () => {
    const e = await env('SUPER_ADMIN');
    const c = call('DELETE');
    await seatEvidenceHandler(c.req, c.res, e.deps);
    expect(c.res._status).toBe(405);
  });
});

describe('owner 2026-12-04: the Super Admin COMPANY ENTITLEMENT control (no row = 0, fail closed)', () => {
  const postC = async (deps: SeatEvidenceDeps, body: Record<string, unknown>) => { const c = call('POST', { companyId: ORG, ...body }); await seatEvidenceHandler(c.req, c.res, deps); return c.res; };
  it('set -> entitled (the resolved actor on the row); update; revoke -> not_entitled; re-set clears the revoke', async () => {
    const e = await env('SUPER_ADMIN');
    expect((await readCompanyEntitlement(ORG, e.store)).state).toBe('not_entitled');                  // scenario: no row
    const r = await postC(e.deps, { action: 'set_entitlement', entitlementDaily: 500, role: 'company_admin' });
    expect(r._status).toBe(200);
    expect(r._json).toEqual({ ok: true, entitlement: { state: 'entitled', entitlementDaily: 500, suspended: false } });
    expect(e.db.t.salesnav_company_allowance[0]).toMatchObject({ updated_by: SUPER_ID, actor_role: 'super_admin' });
    expect((await postC(e.deps, { action: 'set_entitlement', entitlementDaily: 800 }))._json.entitlement.entitlementDaily).toBe(800);
    const rv = await postC(e.deps, { action: 'revoke_entitlement' });
    expect(rv._json).toEqual({ ok: true, entitlement: { state: 'not_entitled', entitlementDaily: null, suspended: false } });
    expect(e.db.t.salesnav_company_allowance[0]).toMatchObject({ revoked_by: SUPER_ID });
    expect((await postC(e.deps, { action: 'set_entitlement', entitlementDaily: 100 }))._json.entitlement.state).toBe('entitled');
  });
  it('a Company Admin is refused (403), even claiming super_admin in the body; nothing written', async () => {
    const e = await env('COMPANY_ADMIN');
    for (const action of ['set_entitlement', 'revoke_entitlement']) {
      const r = await postC(e.deps, { action, entitlementDaily: 500, role: 'super_admin', actor: { role: 'super_admin' } });
      expect(r._status).toBe(403);
    }
    expect(e.db.t.salesnav_company_allowance).toHaveLength(0);
  });
  it('validation: a missing / negative / above-bound / non-integer entitlement -> 400; revoke without a row -> 409', async () => {
    const e = await env('SUPER_ADMIN');
    for (const v of [undefined, null, -1, 100001, 1.5, '500']) expect((await postC(e.deps, { action: 'set_entitlement', entitlementDaily: v }))._status).toBe(400);
    expect((await postC(e.deps, { action: 'revoke_entitlement' }))._status).toBe(409);
    expect(e.db.t.salesnav_company_allowance).toHaveLength(0);
  });
  it('GET also returns the company entitlement state', async () => {
    const e = await env('SUPER_ADMIN');
    const c = call('GET', {}, { companyId: ORG });
    await seatEvidenceHandler(c.req, c.res, e.deps);
    expect(c.res._json.entitlement).toEqual({ state: 'not_entitled', entitlementDaily: null, suspended: false });
  });
});

describe('D-3: the panel says a revoked record needs NEW evidence', () => {
  it('the restore rule is stated on the page, and NEW_EVIDENCE_REQUIRED is explained', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const src: string = require('fs').readFileSync(require('path').join(__dirname, '..', '..', '..', 'pages', 'super-admin', 'salesnav-seat-evidence.tsx'), 'utf8');
    expect(src).toMatch(/revoked record can only be restored with NEW evidence/);
    expect(src).toMatch(/previously used reference can never be reused/);              // G-SNDA-D2
    expect(src).toMatch(/needs a DBA/);                                                // G-SNDA-D3 Q2: the 100-reference cap
    expect(src).toMatch(/EVIDENCE_HISTORY_FULL/);
    expect(src).toMatch(/NEW_EVIDENCE_REQUIRED/);
  });
});

describe('integration 2026-12-04 (owner): the Super Admin GLOBAL ALLOWANCE POLICY control (050 unchanged)', () => {
  // owner: eligible accounts default 150 / absolute ceiling 200, set by a Super Admin AFTER 050 is applied. 050: a
  // MISSING policy row means 200 / 200; an explicit row keeps its values (CHECK 0 <= default <= max <= 200).
  const get = async (deps: SeatEvidenceDeps) => { const c = call('GET', {}, { companyId: ORG }); await seatEvidenceHandler(c.req, c.res, deps); return c.res; };
  const setPolicy = async (deps: SeatEvidenceDeps, body: Record<string, unknown>) => {
    const c = call('POST', { companyId: ORG, action: 'set_policy', ...body }); await seatEvidenceHandler(c.req, c.res, deps); return c.res;
  };

  it('no policy row -> GET says so: the database default 200 / 200 applies (never invents 150)', async () => {
    const e = await env('SUPER_ADMIN');
    expect((await get(e.deps))._json.policy).toEqual({ state: 'default', defaultDaily: 200, maxDaily: 200, effectiveFrom: null });
  });
  it('a Super Admin sets default 150 / max 200 -> a new effective-dated row with the RESOLVED actor; GET shows it', async () => {
    const e = await env('SUPER_ADMIN');
    const r = await setPolicy(e.deps, { defaultDaily: 150, maxDaily: 200, role: 'company_admin' });
    expect(r._status).toBe(200);
    expect(r._json).toMatchObject({ ok: true, policy: { state: 'set', defaultDaily: 150, maxDaily: 200 } });
    expect(e.db.t.salesnav_allowance_policy).toHaveLength(1);
    expect(e.db.t.salesnav_allowance_policy[0]).toMatchObject({ provider: 'linkedin', product: 'sales_navigator', eligibility_category: 'sales_navigator',
      default_daily: 150, max_daily: 200, updated_by: SUPER_ID, actor_role: 'super_admin' });
    expect((await get(e.deps))._json.policy).toMatchObject({ state: 'set', defaultDaily: 150, maxDaily: 200 });
  });
  it('a change is a NEW row (history kept): 150/200 then 120/180 -> two rows, the latest in force', async () => {
    const e = await env('SUPER_ADMIN');
    await setPolicy(e.deps, { defaultDaily: 150, maxDaily: 200 });
    const later = { ...e.deps, store: { ...e.store, now: () => new Date(NOW.getTime() + 60_000) } };
    expect((await setPolicy(later, { defaultDaily: 120, maxDaily: 180 }))._status).toBe(200);
    expect(e.db.t.salesnav_allowance_policy).toHaveLength(2);
    expect((await get(later))._json.policy).toMatchObject({ state: 'set', defaultDaily: 120, maxDaily: 180 });
  });
  it('a Company Admin is refused (403) - even claiming super_admin in the body; nothing written', async () => {
    const e = await env('COMPANY_ADMIN');
    const r = await setPolicy(e.deps, { defaultDaily: 150, maxDaily: 200, role: 'super_admin' });
    expect(r._status).toBe(403);
    expect(e.db.t.salesnav_allowance_policy).toHaveLength(0);
  });
  it.each([
    ['default above max', { defaultDaily: 190, maxDaily: 150 }],
    ['max above the absolute 200', { defaultDaily: 150, maxDaily: 201 }],
    ['negative default', { defaultDaily: -1, maxDaily: 200 }],
    ['non-integer', { defaultDaily: 150.5, maxDaily: 200 }],
    ['missing values', {}],
    ['a string number', { defaultDaily: '150', maxDaily: '200' }],
  ])('validation: %s -> 400 OUT_OF_BOUNDS, nothing written', async (_l, body) => {
    const e = await env('SUPER_ADMIN');
    const r = await setPolicy(e.deps, body);
    expect(r._status).toBe(400);
    expect(r._json).toEqual({ error: 'OUT_OF_BOUNDS' });
    expect(e.db.t.salesnav_allowance_policy).toHaveLength(0);
  });
  it('CONTROL: the bounds themselves are accepted (0/0 and 200/200)', async () => {
    const e = await env('SUPER_ADMIN');
    expect((await setPolicy(e.deps, { defaultDaily: 0, maxDaily: 0 }))._status).toBe(200);
    const later = { ...e.deps, store: { ...e.store, now: () => new Date(NOW.getTime() + 60_000) } };
    expect((await setPolicy(later, { defaultDaily: 200, maxDaily: 200 }))._status).toBe(200);
  });
  it('the panel offers the policy control with the owner values and the 050 default stated', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const src: string = require('fs').readFileSync(require('path').join(__dirname, '..', '..', '..', 'pages', 'super-admin', 'salesnav-seat-evidence.tsx'), 'utf8');
    expect(src).toMatch(/action: 'set_policy'/);
    expect(src).toMatch(/No policy row is set: the database applies 200 per account per day/);
    expect(src).toMatch(/useState\('150'\)/);
    expect(src).toMatch(/useState\('200'\)/);
  });
});

describe('G C-2 (owner D-1: the daily READ limit IS the allowance): the panel says contacts READ per day', () => {
  it('policy, entitlement and the entitlement input all say READ; no "contacts per day" wording is left', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const src: string = require('fs').readFileSync(require('path').join(__dirname, '..', '..', '..', 'pages', 'super-admin', 'salesnav-seat-evidence.tsx'), 'utf8');
    expect(src).toMatch(/contacts READ per eligible account per day/);               // the central policy line
    expect(src).toMatch(/\$\{entitlement\.entitlementDaily\} contacts READ per day/);  // the company entitlement
    expect(src).toMatch(/placeholder="contacts READ per day"/);                       // the entitlement input
    expect(src).not.toMatch(/contacts per (eligible account per )?day/);
  });
});
