/**
 * Runtime Control Tower HTTP routes (backend/apiHandlers/salesNav/controlTowerRoutes.ts) + the customer execution
 * view (backend/services/automationControlPlane/customerExecutionStatus.ts), over the shared fake 073 store and the
 * 20270315000020 lease/selection double. Synthetic only.
 *
 *  - The LEGAL STOP is answered BEFORE any run, binding lookup or event - even for an unbound user (whose submission
 *    would otherwise be refused member_unresolved) - and with the REAL env switch (unset).
 *  - With the gate/governance STUBBED OPEN (these unit tests only) the Control Tower picks the engine; the body's
 *    transport/engine field is ignored; no answer carries a member id, user id, lease owner or session reference.
 */
import {
  anyEngineLegallyCleared, extractionStatusHandler, submissionEvent, submitExtractionHandler, type ControlTowerRouteDeps,
} from '../../apiHandlers/salesNav/controlTowerRoutes';
import { describeRunExecution, describeSubmitResult, interventionActions } from '../../services/automationControlPlane/customerExecutionStatus';
import type { EngineSelectionDeps } from '../../services/automationControlPlane/salesNavEngineSelection';
import { SALESNAV_LEGAL_STOP_BODY } from '../../services/salesNav/gate';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';

const ORG = 'org-a';
const USER = 'user-a';
const M1 = 'ACoAAActRoute0000001';
const LIST = 'https://www.linkedin.com/sales/lists/people/424242';
const NOW = new Date('2026-11-28T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const OPEN = async () => ({ allowed: true, reason: 'cleared' });
const ALLOW_TPIG = async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => (g.allowed ? { allowed: true, reason: g.reason } : g);

function call(method: string, query: Record<string, string>, body?: unknown) {
  const res: any = { _status: 0, _json: undefined as any, _headers: {} as Record<string, string> };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = (k: string, v: string) => { res._headers[k] = v; };
  return { req: { method, query, body } as any, res };
}
const signedIn = (userId = USER) => async (_req: any, _res: any, companyId?: string) => (companyId === ORG ? { userId } : null) as any;

async function world(opts: { bind?: boolean; live?: boolean; engine?: Partial<EngineSelectionDeps>; route?: Partial<ControlTowerRouteDeps> } = {}) {
  const db = fakeDb();
  const quota = jest.fn(async () => ({ data: [{ granted: 25, consumed: 25, remaining: 125 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, () => NOW);
  const store = { table: db.table, rpc: rpc as never, now: () => NOW };
  if (opts.bind !== false) await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const presence = { liveSessions: jest.fn(async () => (opts.live === false ? [] : [{ userId: USER, product: 'salesnav' as string | null }])) };
  // phase 3: C's entitlement stubbed ALLOWED (unit only; production: ENTITLEMENT_NOT_WIRED = unavailable)
  const engine: EngineSelectionDeps = { gate: OPEN, governance: ALLOW_TPIG as never, presence, store, entitlement: { decide: async () => ({ decision: 'allowed' as const }) }, ...opts.engine };
  const emit = jest.fn(async () => undefined);
  const deps: ControlTowerRouteDeps = { requireTenant: signedIn(), legalCleared: () => true, engine, emit, store, now: () => NOW, ...opts.route };
  return { db, rpc, store, presence, emit, deps, runs: () => db.t.salesnav_extraction_runs as any[] };
}
const post = async (w: Awaited<ReturnType<typeof world>>, body: unknown = { url: LIST }, query: Record<string, string> = { companyId: ORG }) => {
  const { req, res } = call('POST', query, body);
  await submitExtractionHandler(req, res, w.deps);
  return res;
};
const get = async (w: Awaited<ReturnType<typeof world>>, id: string) => {
  const { req, res } = call('GET', { companyId: ORG, id });
  await extractionStatusHandler(req, res, w.deps);
  return res;
};
const leaksNothing = (b: unknown) => {
  const s = JSON.stringify(b);
  for (const secret of [M1, USER, 'lease_owner', 'leaseOwner', 'member', 'sessionRef', 'transport']) expect(s).not.toContain(secret);
};

describe('THE LEGAL STOP is answered before any run, binding lookup or event', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ['SALESNAV_EXTENSION_LEGAL_CLEARED', 'SALESNAV_RPA_LEGAL_CLEARED']) { saved[k] = process.env[k]; delete process.env[k]; }
  });
  afterEach(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  it.each([undefined, 'false', 'TRUE', ' true', '1'])('REAL env switch %p: 403 legal stop; submit never called; no run; no event', async (v) => {
    if (v !== undefined) { process.env.SALESNAV_EXTENSION_LEGAL_CLEARED = v; process.env.SALESNAV_RPA_LEGAL_CLEARED = v; }
    const w = await world();
    const submit = jest.fn();
    const res = await post({ ...w, deps: { ...w.deps, legalCleared: undefined, submit: submit as never } });
    expect(res._status).toBe(403);
    expect(res._json).toEqual(SALESNAV_LEGAL_STOP_BODY);
    expect(submit).not.toHaveBeenCalled();
    expect(w.runs()).toHaveLength(0);
    expect(w.emit).not.toHaveBeenCalled();
    expect(w.presence.liveSessions).not.toHaveBeenCalled();
  });
  it('an UNBOUND user also gets the legal stop - not member_unresolved (the stop precedes the binding lookup)', async () => {
    const w = await world({ bind: false, route: { legalCleared: () => false } });
    const res = await post(w);
    expect(res._status).toBe(403);
    expect(res._json).toEqual(SALESNAV_LEGAL_STOP_BODY);
    expect(w.runs()).toHaveLength(0);
  });
  it('a throwing legal read is NOT cleared', async () => {
    const w = await world({ route: { legalCleared: () => { throw new Error('env'); } } });
    expect((await post(w))._json).toEqual(SALESNAV_LEGAL_STOP_BODY);
    expect(anyEngineLegallyCleared(() => { throw new Error('x'); })).toBe(false);
  });
  it('the legal stop comes AFTER the tenant check: a non-member gets nothing from this handler', async () => {
    const w = await world({ route: { legalCleared: () => false } });
    const res = await post(w, { url: LIST }, { companyId: 'org-other' });
    expect(res._status).toBe(0);                      // requireTenant answered (stubbed: nothing written)
    expect(res._json).toBeUndefined();
  });
  it('CONTROL: the same unbound user with the legal switch cleared reaches the Control Tower (member_unresolved, no run)', async () => {
    const w = await world({ bind: false });
    const res = await post(w);
    expect(res._status).toBe(409);
    expect(res._json).toMatchObject({ error: 'MEMBER_UNRESOLVED', execution: { state: 'refused', actions: [{ code: 'pair_extension' }, { code: 'connect_linkedin' }] } });
    expect(w.runs()).toHaveLength(0);
  });
  it('only ONE engine legally cleared is enough to reach the Control Tower (its per-engine gate decides the rest)', () => {
    expect(anyEngineLegallyCleared((t) => t === 'rpa')).toBe(true);
    expect(anyEngineLegallyCleared((t) => t === 'extension')).toBe(true);
    expect(anyEngineLegallyCleared(() => false)).toBe(false);
  });
});

describe('POST /api/salesnav/extractions (gate + governance stubbed OPEN - unit tests only)', () => {
  it('wrong method -> 405 with Allow', async () => {
    const w = await world();
    const { req, res } = call('GET', { companyId: ORG });
    await submitExtractionHandler(req, res, w.deps);
    expect(res._status).toBe(405);
    expect(res._headers.Allow).toBe('POST');
  });
  it('the Control Tower chooses the extension; 201 with the engine and why; one run; one orchestration event; no ids leak', async () => {
    const w = await world();
    const res = await post(w);
    expect(res._status).toBe(201);
    expect(res._json).toMatchObject({ idempotent: false, execution: { state: 'running', engine: 'extension', actions: [] } });
    expect(res._json.execution.engineMessage).toMatch(/Omnivyra extension in your Chrome/);
    expect(res._json.runId).toBe(w.runs()[0].id);
    expect(w.runs()).toHaveLength(1);
    const { runId: _r, ...rest } = res._json;
    leaksNothing(rest);
    expect(w.emit).toHaveBeenCalledTimes(1);
    const [ev] = (w.emit.mock.calls[0] as unknown) as [any];
    expect(ev).toMatchObject({ event: 'OrchestrationPlanned', outcome: 'allowed', companyId: ORG, correlationId: w.runs()[0].id,
      metadata: { domain: 'browser_automation', authority: 'runtime_control_tower', engine: 'extension', selectionReason: 'extension_eligible' } });
    expect(JSON.stringify(ev)).not.toContain(M1);
    expect(JSON.stringify(ev)).not.toContain(USER);
  });
  it('the customer never chooses: a transport / engine in the body is ignored', async () => {
    const w = await world();
    const res = await post(w, { url: LIST, transport: 'rpa', engine: 'rpa' });
    expect(res._json.execution.engine).toBe('extension');
    expect(w.runs()[0]).toMatchObject({ transport: 'extension', active_route: 'extension' });
  });
  it('no live extension -> 202 needs your action: pair the extension; the run stays queued (nothing executes it)', async () => {
    const w = await world({ live: false });
    const res = await post(w);
    expect(res._status).toBe(202);
    expect(res._json.execution).toMatchObject({ state: 'needs_action', engine: null, actions: [{ code: 'pair_extension' }] });
    expect(res._json.execution.message).toMatch(/not signed in and open in Chrome/);
    expect(w.runs()[0]).toMatchObject({ status: 'queued', engine_selection_reason: 'customer_intervention_required' });
    // Playwright's internal reasons are not the customer's action
    expect(JSON.stringify(res._json)).not.toMatch(/playwright|rpa_login/);
  });
  it('a resubmit of the same list (Check again) re-evaluates the SAME run once the extension is live', async () => {
    const w = await world({ live: false });
    const first = await post(w);
    w.presence.liveSessions.mockResolvedValue([{ userId: USER, product: 'salesnav' }]);
    const second = await post(w);
    expect(second._status).toBe(200);
    expect(second._json).toMatchObject({ runId: first._json.runId, idempotent: true, execution: { state: 'running', engine: 'extension' } });
    expect(w.runs()).toHaveLength(1);
  });
  it('a closed tenant gate (notice not accepted) -> 403 GATE_CLOSED with a customer category + accept_notice; no run', async () => {
    const w = await world({ engine: { gate: async () => ({ allowed: false, reason: 'tpig_agreement:required' }) } /* SN switch-on P2 (CT D1 2026-12-11), NAMED CONTRACT CHANGE: the gate reasons are tpig_agreement:<state> (was ack_*) */ });
    const res = await post(w);
    expect(res._status).toBe(403);
    expect(res._json).toMatchObject({ error: 'GATE_CLOSED', reason: 'notice_not_accepted', execution: { actions: [{ code: 'accept_notice' }] } });
    expect(w.runs()).toHaveLength(0);
    expect(w.emit.mock.calls[0]).toEqual([expect.objectContaining({ outcome: 'denied', reason: 'gate_closed' })]);
  });
  it('a non-Sales-Navigator URL -> 422 URL_REFUSED; a throwing Control Tower -> 503 (never a fake success)', async () => {
    const w = await world();
    expect((await post(w, { url: 'https://www.linkedin.com/in/someone' }))._json).toMatchObject({ error: 'URL_REFUSED' });
    const boom = await world({ route: { submit: (async () => { throw new Error('db'); }) as never } });
    const res = await post(boom);
    expect(res._status).toBe(503);
    expect(res._json).toMatchObject({ error: 'STORE_UNREADABLE', execution: { actions: [{ code: 'try_again' }] } });
  });
  it('an event emitter that rejects never changes the answer', async () => {
    const w = await world();
    const res = await post({ ...w, deps: { ...w.deps, emit: async () => { throw new Error('audit down'); } } });
    expect(res._status).toBe(201);
  });
});

describe('GET /api/salesnav/extractions/:id', () => {
  it('a running run: the counters + the engine chosen and why; no transport, member or lease fields', async () => {
    const w = await world();
    const id = (await post(w))._json.runId;
    const res = await get(w, id);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ runId: id, status: 'running', pagesRead: 0, execution: { state: 'running', engine: 'extension' } });
    const { runId: _r, ...rest } = res._json;
    leaksNothing(rest);
  });
  it('an intervention run reads as needs-your-action with the action list', async () => {
    const w = await world({ live: false });
    const id = (await post(w))._json.runId;
    expect((await get(w, id))._json.execution).toMatchObject({ state: 'needs_action', engine: null, actions: [{ code: 'pair_extension' }] });
  });
  it('another company\'s run is not found; an unreadable store is 503', async () => {
    const w = await world();
    expect((await get(w, 'no-such-run'))._status).toBe(404);
    const broken = { ...w, deps: { ...w.deps, store: { ...w.store, table: (n: string) => fakeDb({ failTable: n }).table(n) } } };
    expect((await get(broken, 'x'))._status).toBe(503);
  });
});

describe('the customer execution view (pure)', () => {
  const run = (over: Partial<Parameters<typeof describeRunExecution>[0]> = {}) => describeRunExecution({
    status: 'running', code: null, activeRoute: 'extension', selectionReason: 'extension_eligible', selectionDetail: 'extension:live_bound_member',
    reconciliationRequired: false, neverStarted: false, ...over,
  });
  it('reconciliation outranks every status: review needed, nothing continues', () => {
    expect(run({ status: 'auth_expired', reconciliationRequired: true })).toMatchObject({ state: 'needs_action', actions: [{ code: 'review_needed' }] });
    // control: the same paused run without a pending reconciliation asks to sign in
    expect(run({ status: 'auth_expired' })).toMatchObject({ state: 'needs_action', actions: [{ code: 'sign_in_linkedin' }] });
  });
  it('not started, an outdated extension, a different LinkedIn account, a queued run without a decision', () => {
    expect(run({ status: 'unknown', code: 'run_stale', neverStarted: true })).toMatchObject({ state: 'not_started', actions: [{ code: 'start_again' }] });
    expect(run({ status: 'refused', code: 'reader_version_unsupported' })).toMatchObject({ actions: [{ code: 'update_extension' }] });
    expect(run({ status: 'refused', code: 'member_mismatch' }).actions.map((a) => a.code)).toEqual(['connect_linkedin', 'start_again']);
    expect(run({ status: 'queued', selectionReason: null, neverStarted: true })).toMatchObject({ state: 'starting', engine: null });
  });
  it('an engine is shown only when the Control Tower CHOSE it (active_route alone is not a choice)', () => {
    expect(run({ status: 'queued', selectionReason: 'customer_intervention_required', selectionDetail: 'extension:no_live_session' }).engine).toBeNull();
    expect(run({ activeRoute: 'rpa', selectionReason: 'playwright_eligible' })).toMatchObject({ engine: 'cloud_browser' });
  });
  it('detail tokens: playwright reasons are not customer actions; unknown tokens and statuses are never echoed', () => {
    expect(interventionActions('extension:no_live_session,playwright:rpa_login_disabled')).toEqual(['pair_extension']);
    expect(interventionActions('extension:member_mismatch')).toEqual(['pair_extension', 'connect_linkedin']);
    expect(interventionActions('extension:tpig_agreement:required,playwright:session_unavailable')).toEqual(['accept_notice']); // SN switch-on P2 (CT D1 2026-12-11), NAMED CONTRACT CHANGE: the gate reasons are tpig_agreement:<state> (was ack_*)
    expect(interventionActions('extension:presence_unreadable')).toEqual(['try_again']);
    const odd = run({ status: 'some_future_status_xyz', code: 'secret_code_xyz' });
    expect(JSON.stringify(odd)).not.toMatch(/xyz/);
  });
  it('gate_closed with every engine at legal_not_cleared is THE legal-stop body; a mix names the actionable category', () => {
    expect(describeSubmitResult({ outcome: 'refused', reason: 'gate_closed', retryable: false, gates: { extension: 'legal_not_cleared', rpa: 'legal_not_cleared' } }))
      .toEqual({ status: 403, body: SALESNAV_LEGAL_STOP_BODY });
    expect(describeSubmitResult({ outcome: 'refused', reason: 'gate_closed', retryable: false, gates: { extension: 'tenant_flag_off:salesnav_transport_extension', rpa: 'legal_not_cleared' } }).body)
      .toMatchObject({ reason: 'not_enabled', execution: { actions: [{ code: 'contact_admin' }] } });
    expect(describeSubmitResult({ outcome: 'refused', reason: 'gate_closed', retryable: false, gates: { extension: 'tpig_agreement:not_evaluated', rpa: 'legal_not_cleared' } }).body)
      .toMatchObject({ reason: 'agreement_missing' });
    const unread = describeSubmitResult({ outcome: 'refused', reason: 'gate_closed', retryable: false, gates: { extension: 'flag_unreadable:salesnav_extraction', rpa: 'legal_not_cleared' } });
    expect(unread.status).toBe(503);
    // the raw internal gate reason is not returned
    expect(JSON.stringify(unread.body)).not.toContain('salesnav_extraction');
  });
  it('the orchestration event carries closed vocabularies only', () => {
    const ev = submissionEvent(ORG, { outcome: 'customer_intervention_required', runId: 'r1', detail: 'extension:no_live_session', idempotent: false });
    expect(ev).toMatchObject({ event: 'OrchestrationPlanned', correlationId: 'r1', outcome: 'allowed', metadata: { outcome: 'customer_intervention_required', engine: null } });
    expect(submissionEvent(ORG, { outcome: 'refused', reason: 'url_not_https', retryable: false })).toMatchObject({ correlationId: 'salesnav_submission_refused', outcome: 'denied' });
  });
});
