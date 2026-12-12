/**
 * Sales Navigator route contract v0.3, GROUP A (browser-session routes), over the shared fake 073 store.
 * Every refusal has a control that is accepted; the tenant and user come only from the (faked) verified session;
 * an unreadable store is 503, never "not found" / "not bound" / "not acked"; no response carries the member id or a
 * vendor cursor.
 */
import {
  ackHandler, cancelRunSessionHandler, resumeRunHandler, runStatusHandler, setupHandler, startRunHandler,
  type SalesNavUiDeps,
} from '../../apiHandlers/salesNav/uiRoutes';
import { SALESNAV_RESTRICTION_ACK } from '../../services/salesNav/restrictionAck';
// P2c3 (G N-d/N-g): "nothing recorded" is asserted at the consent TABLE (helpers/consentTableProbe), not by a spy on a
// function the retired route no longer imports. Other tables delegate to the real ownedDbTable unchanged.
jest.mock('../../db/writeOwner', () =>
  require('../helpers/consentTableProbe').probeWriteOwner(jest.requireActual('../../db/writeOwner')));
import { consentTableWrites, resetConsentTableProbe } from '../helpers/consentTableProbe';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ORG = 'org-a';
const USER = 'user-a';
const M1 = 'ACoAAArouteTest00001';
const LIST = 'https://www.linkedin.com/sales/lists/people/123';
const LIST2 = 'https://www.linkedin.com/sales/lists/people/124';
const NOW = new Date('2026-11-21T12:00:00Z');

function call(method: string, query: Record<string, string>, body?: unknown) {
  const res: any = { _status: 0, _json: undefined as any, _headers: {} as Record<string, string> };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = (k: string, v: string) => { res._headers[k] = v; };
  return { req: { method, query, body } as any, res };
}
const signedIn = (userId = USER) => async (_req: any, _res: any, companyId?: string) =>
  (companyId === ORG || companyId === 'org-b' ? { userId } : null) as any;
const gateOpen = async () => ({ allowed: true, reason: 'cleared' });

function deps(db = fakeDb(), over: Partial<SalesNavUiDeps> = {}): SalesNavUiDeps {
  return {
    requireTenant: signedIn(),
    gate: gateOpen,
    // Round 30: these tests exercise the CLEARED path; the legal stop itself is r30SalesNavLegalStop.test.ts.
    legalCleared: () => true,
    // the session user here is the company's admin (P2: /ack is retired - 410 - and /setup reads no ack ledger)
    userCompanyRole: async () => ({ role: 'COMPANY_ADMIN' as never, userId: '00000000-0000-4000-8000-0000000000ad' }),
    store: { table: db.table, rpc: leaseRpc(db, null, () => NOW) as never, now: () => NOW },
    now: () => NOW,
    // fifth review finding 1: POST /runs and resume go through the Control Tower. Its ports, stubbed for this unit
    // suite: TPIG passes the gate's answer through, C's entitlement allows, the extension is live for the user.
    engine: {
      governance: TPIG_PASS_THROUGH as never, entitlement: { decide: async () => ({ decision: 'allowed' as const }) },
      presence: { liveSessions: async () => [{ userId: USER, product: 'salesnav' }] }, emit: async () => undefined,
    },
    emit: async () => undefined,
    ...over,
  };
}
async function boundDb() {
  const db = fakeDb();
  await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER }, 'extension', M1, { table: db.table });
  return db;
}

describe('methods', () => {
  it.each([
    [setupHandler, 'POST'], [ackHandler, 'GET'], [startRunHandler, 'GET'], [runStatusHandler, 'POST'],
    [resumeRunHandler, 'GET'], [cancelRunSessionHandler, 'GET'],
  ])('%#: wrong method -> 405 with Allow', async (h: any, m) => {
    const { req, res } = call(m as string, { companyId: ORG });
    await h(req, res, deps());
    expect(res._status).toBe(405);
    expect(res._headers.Allow).toBeDefined();
  });
});

describe('GET /setup', () => {
  // SN switch-on P2 commit 2 (CT D1 + G C2) - NAMED CONTRACT CHANGE: /setup no longer reads or returns the retired
  // notice acknowledgement (no ack text, no acked); the agreement acceptance is readiness.customerAgreement.acceptance.
  it('returns the gate, bound and readiness (incl. the agreement acceptance) - no ack / acked, never the member id', async () => {
    const db = await boundDb();
    const { req, res } = call('GET', { companyId: ORG, transport: 'extension' });
    await setupHandler(req, res, deps(db));
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ transport: 'extension', bound: true, gate: { allowed: true } });
    expect(res._json).not.toHaveProperty('ack');
    expect(res._json).not.toHaveProperty('acked');
    expect(res._json.readiness.customerAgreement.acceptance).toBe('accepted');
    expect(JSON.stringify(res._json)).not.toContain(M1);
  });
  it('an unreadable binding is bound: null (never false)', async () => {
    const db = fakeDb({ failTable: 'salesnav_member_bindings' });
    const { req, res } = call('GET', { companyId: ORG });
    await setupHandler(req, res, deps(db));
    expect(res._json).toMatchObject({ bound: null });
  });
  it('control: no binding reads as false', async () => {
    const { req, res } = call('GET', { companyId: ORG });
    await setupHandler(req, res, deps(fakeDb()));
    expect(res._json).toMatchObject({ bound: false });
  });
  it('an unknown transport -> 400', async () => {
    const { req, res } = call('GET', { companyId: ORG, transport: 'carrier_pigeon' });
    await setupHandler(req, res, deps());
    expect(res._status).toBe(400);
  });
  it('no verified session -> the guard answers, nothing else runs', async () => {
    const gate = jest.fn(gateOpen);
    const { req, res } = call('GET', { companyId: 'not-my-company' });
    await setupHandler(req, res, deps(fakeDb(), { gate }));
    expect(gate).not.toHaveBeenCalled();
  });
});

// SN switch-on P2 commit 2 (CT D1) - NAMED CONTRACT CHANGE: POST /ack is RETIRED. Was: records the shown text (200),
// stale text 409, failed write 503, bad body 400. Now every authenticated member's request is 410 and nothing is written.
describe('POST /ack (retired)', () => {
  const shown = { transport: 'extension', shownVersion: SALESNAV_RESTRICTION_ACK.version, shownTextSha256: SALESNAV_RESTRICTION_ACK.textSha256 };
  beforeEach(() => resetConsentTableProbe());
  it.each([
    ['the shown text', shown],
    ['a stale text', { ...shown, shownVersion: 'old' }],
    ['missing shown text', { transport: 'extension' }],
    ['a bad transport', { ...shown, transport: 'x' }],
  ])('%s -> 410 ACK_REPLACED_BY_AGREEMENT; nothing recorded', async (_l, b) => {
    const { req, res } = call('POST', { companyId: ORG }, b);
    await ackHandler(req, res, deps(fakeDb()));
    expect(res._status).toBe(410);
    expect(res._json).toEqual({ error: 'ACK_REPLACED_BY_AGREEMENT' });
    expect(consentTableWrites()).toEqual([]);
  });
});

describe('POST /runs (start)', () => {
  it('a CLOSED gate -> 403 GATE_CLOSED with its reason, and NO run row is written', async () => {
    const db = await boundDb();
    const { req, res } = call('POST', { companyId: ORG }, { transport: 'extension', url: LIST });
    await startRunHandler(req, res, deps(db, { gate: async () => ({ allowed: false, reason: 'legal_not_cleared' }) }));
    expect(res._status).toBe(403);
    expect(res._json).toEqual({ error: 'GATE_CLOSED', reason: 'legal_not_cleared' });
    expect(db.t.salesnav_extraction_runs).toHaveLength(0);
  });
  it('control: open gate + bound member + allowed URL -> 201 with run id, kind, canonical URL', async () => {
    const db = await boundDb();
    const { req, res } = call('POST', { companyId: ORG }, { transport: 'extension', url: LIST, organizationId: 'org-evil' });
    await startRunHandler(req, res, deps(db));
    expect(res._status).toBe(201);
    expect(res._json).toMatchObject({ kind: 'lead_list', canonicalUrl: LIST });
    expect(db.t.salesnav_extraction_runs[0]).toMatchObject({ organization_id: ORG, initiated_by: USER, member_id: M1, active_route: 'extension' });
  });
  it.each([
    ['a non-Sales-Navigator URL', 'https://example.com/x', 422, 'URL_REFUSED'],
    ['not https', 'http://www.linkedin.com/sales/lists/people/1', 422, 'URL_REFUSED'],
  ])('%s -> %i %s', async (_l, url, code, err) => {
    const { req, res } = call('POST', { companyId: ORG }, { transport: 'extension', url });
    await startRunHandler(req, res, deps(await boundDb()));
    expect(res._status).toBe(code);
    expect(res._json.error).toBe(err);
  });
  it('an unbound user -> 409 MEMBER_UNRESOLVED; a DIFFERENT list while one is open -> 409 RUN_ALREADY_OPEN; the same list -> the same run', async () => {
    const { req, res } = call('POST', { companyId: ORG }, { transport: 'extension', url: LIST });
    await startRunHandler(req, res, deps(fakeDb()));
    expect(res._json.error).toBe('MEMBER_UNRESOLVED');
    const db = await boundDb();
    const first = call('POST', { companyId: ORG }, { transport: 'extension', url: LIST });
    await startRunHandler(first.req, first.res, deps(db));
    const second = call('POST', { companyId: ORG }, { transport: 'extension', url: LIST2 });
    await startRunHandler(second.req, second.res, deps(db));
    expect(second.res._status).toBe(409);
    expect(second.res._json.error).toBe('RUN_ALREADY_OPEN');
    // phase 3 (through the Control Tower): the SAME list again is the SAME run (idempotent), never a second one
    const same = call('POST', { companyId: ORG }, { transport: 'extension', url: LIST });
    await startRunHandler(same.req, same.res, deps(db));
    expect(same.res._status).toBe(200);
    expect(same.res._json).toMatchObject({ runId: first.res._json.runId, idempotent: true });
    expect(db.t.salesnav_extraction_runs).toHaveLength(1);
  });
  it('an unreadable binding store -> 503, never "unbound"', async () => {
    const { req, res } = call('POST', { companyId: ORG }, { transport: 'extension', url: LIST });
    await startRunHandler(req, res, deps(fakeDb({ failTable: 'salesnav_member_bindings' })));
    expect(res._status).toBe(503);
  });
});

describe('GET /runs/:id, resume, cancel', () => {
  async function started() {
    const db = await boundDb();
    const s = call('POST', { companyId: ORG }, { transport: 'extension', url: LIST });
    await startRunHandler(s.req, s.res, deps(db));
    return { db, runId: s.res._json.runId as string };
  }
  it('status: the view, never the member id / seen keys / vendor cursor', async () => {
    const { db, runId } = await started();
    db.t.salesnav_extraction_runs[0].seen_lead_keys = ['k-secret-1'];
    const { req, res } = call('GET', { companyId: ORG, id: runId });
    await runStatusHandler(req, res, deps(db));
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ runId, status: 'running', transport: 'extension' });
    const text = JSON.stringify(res._json);
    expect(text).not.toContain(M1);
    expect(text).not.toContain('k-secret-1');
    expect(text).not.toContain('vendor_cursor');
  });
  it('status: ANOTHER company -> 404 (never its run); unreadable -> 503', async () => {
    const { db, runId } = await started();
    const other = call('GET', { companyId: 'org-b', id: runId });
    await runStatusHandler(other.req, other.res, deps(db));
    expect(other.res._status).toBe(404);
    const broken = call('GET', { companyId: ORG, id: runId });
    await runStatusHandler(broken.req, broken.res, deps(fakeDb({ failTable: 'salesnav_extraction_runs' })));
    expect(broken.res._status).toBe(503);
  });
  it('cancel: 200 and the run is cancelled; again -> 409 RUN_NOT_OPEN; another company -> 404', async () => {
    const { db, runId } = await started();
    const other = call('POST', { companyId: 'org-b', id: runId });
    await cancelRunSessionHandler(other.req, other.res, deps(db));
    expect(other.res._status).toBe(404);
    expect(db.t.salesnav_extraction_runs[0].status).toBe('running');
    const c = call('POST', { companyId: ORG, id: runId });
    await cancelRunSessionHandler(c.req, c.res, deps(db));
    expect(c.res._status).toBe(200);
    expect(db.t.salesnav_extraction_runs[0]).toMatchObject({ status: 'cancelled', status_code: 'user_cancelled' });
    const again = call('POST', { companyId: ORG, id: runId });
    await cancelRunSessionHandler(again.req, again.res, deps(db));
    expect(again.res._status).toBe(409);
  });
  it('resume: a running run -> 409 RUN_NOT_RESUMABLE; a paused one -> 200 with its position', async () => {
    const { db, runId } = await started();
    const r1 = call('POST', { companyId: ORG, id: runId });
    await resumeRunHandler(r1.req, r1.res, deps(db));
    expect(r1.res._status).toBe(409);
    Object.assign(db.t.salesnav_extraction_runs[0], { status: 'paused_daily_cap', status_code: 'daily_cap', next_page_index: 3 });
    const r2 = call('POST', { companyId: ORG, id: runId });
    await resumeRunHandler(r2.req, r2.res, deps(db));
    expect(r2.res._status).toBe(200);
    expect(r2.res._json).toEqual({ resumed: true, nextPageIndex: 3 });
  });
});

describe('harness gap 2 (CT): GET /setup eligibility.allowance comes from C\'s limits (050 salesnav_allowance_status), never 150', () => {
  // the setup route with its REAL eligibility wiring (no `eligibility` override): only the database RPC is a double,
  // standing for 050's salesnav_allowance_status (policy + entitlement + eligibility computed in the database)
  const statusRpc = (db: ReturnType<typeof fakeDb>, row: Record<string, unknown> | 'error') => {
    const lease = leaseRpc(db, null, () => NOW) as any;
    return (async (fn: string, args: unknown) => {
      if (fn !== 'salesnav_allowance_status') return lease(fn, args);
      if (row === 'error') return { data: null, error: { message: 'down' }, status: 500 };
      return { data: [{ eligibility: 'verified', member_consumed: 0, member_remaining: 0, company_consumed: 0, company_remaining: 0, refusal: null, ...row }], error: null, status: 200 };
    }) as never;
  };
  const setup = async (db: ReturnType<typeof fakeDb>, row: Record<string, unknown> | 'error') => {
    const { req, res } = call('GET', { companyId: ORG });
    await setupHandler(req, res, deps(db, { store: { table: db.table, rpc: statusRpc(db, row), now: () => NOW } }));
    expect(res._status).toBe(200);
    return res._json.eligibility.allowance;
  };
  it('a policy of 120 (the database answers member_allowance 120) shows 120 - not the old 150 constant', async () => {
    const a = await setup(await boundDb(), { member_allowance: 120, member_consumed: 20, company_allowance: 300, company_consumed: 20 });
    expect(a).toEqual({ dailyLimit: 120, usedToday: 20, remaining: 100, companyCap: 300, companyRemaining: 280, refusal: null });
  });
  it('the company aggregate is the stricter limit when it is lower', async () => {
    const a = await setup(await boundDb(), { member_allowance: 150, member_consumed: 0, company_allowance: 40, company_consumed: 30 });
    expect(a).toMatchObject({ dailyLimit: 150, remaining: 10, companyCap: 40, companyRemaining: 10 });
  });
  it('a refusal (company not entitled) shows 0 with the word', async () => {
    const a = await setup(await boundDb(), { member_allowance: 0, member_consumed: 0, company_allowance: 0, company_consumed: 0, refusal: 'company_not_entitled' });
    expect(a).toMatchObject({ dailyLimit: 0, remaining: 0, refusal: 'company_not_entitled' });
  });
  it('UNREADABLE -> null (the page shows "unknown"), never a number', async () => {
    expect(await setup(await boundDb(), 'error')).toBeNull();
  });
});

describe('G-FLOW B-1 / N-1: POST /runs/:id/resume of a member cooling down', () => {
  async function started() {
    const db = await boundDb();
    const s = call('POST', { companyId: ORG }, { transport: 'extension', url: LIST });
    await startRunHandler(s.req, s.res, deps(db));
    return { db, runId: s.res._json.runId as string };
  }
  it('a checkpoint signal recorded 1 h ago -> 429 MEMBER_COOLING_DOWN with the end time, not resumed; CONTROL: daily-cap resume above is 200', async () => {
    const { db, runId } = await started();
    Object.assign(db.t.salesnav_extraction_runs[0], { status: 'auth_expired', status_code: null, next_page_index: 3 });
    db.t.companies.push({ id: ORG });
    const until = new Date(NOW.getTime() + 23 * 3_600_000).toISOString();
    db.t.audit_events.push({ company_id: ORG, action: 'salesnav_member.cooldown', resource_id: M1, created_at: new Date().toISOString(),
      metadata: { cause: 'checkpoint', until, organization_id: ORG } });
    const r = call('POST', { companyId: ORG, id: runId });
    await resumeRunHandler(r.req, r.res, deps(db));
    expect(r.res._status).toBe(429);
    expect(r.res._json).toEqual({ error: 'MEMBER_COOLING_DOWN', until, cause: 'checkpoint', retryable: false });
    expect(db.t.salesnav_extraction_runs[0].status).toBe('auth_expired');
  });
});
