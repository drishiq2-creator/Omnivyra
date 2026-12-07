/**
 * Workstream 4 - URL-driven engine selection (backend/services/automationControlPlane/salesNavEngineSelection.ts),
 * over the shared fake 073 store and the 20270315000020 lease/selection double. Synthetic only.
 *
 *  - With the REAL legal gate (SALESNAV_*_LEGAL_CLEARED unset/false) EVERY path is refused before a run exists.
 *  - The eligibility logic is exercised with the gate and governance STUBBED OPEN - in these unit tests only.
 *  - Playwright is ineligible today (RPA login disabled; no tenant session source) - tested as the correct answer.
 */
import {
  evaluateEngineEligibility, extensionSessionsPresence, GOVERNANCE_NOT_EVALUATED, submitSalesNavExtraction,
  TENANT_SESSIONS_UNAVAILABLE, type EngineSelectionDeps,
} from '../../services/automationControlPlane/salesNavEngineSelection';
import { decideNextPage } from '../../services/salesNav/loop';
import { claimRunLease, extensionLeaseOwner } from '../../services/salesNav/runLease';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';

const ORG = 'org-a';
const USER = 'user-a';
const USER2 = 'user-2';
const M1 = 'ACoAAAcpSelect000001';
const M2 = 'ACoAAAcpSelect000002';
const LIST = 'https://www.linkedin.com/sales/lists/people/31337';
const LIST2 = 'https://www.linkedin.com/sales/lists/people/31338';
const NOW = new Date('2026-11-28T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const OPEN = async () => ({ allowed: true, reason: 'cleared' });
const ALLOW_TPIG = async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => (g.allowed ? { allowed: true, reason: g.reason } : g);

async function world(over: Partial<EngineSelectionDeps> = {}) {
  const db = fakeDb();
  const quota = jest.fn(async () => ({ data: [{ granted: 25, consumed: 25, remaining: 125 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, () => NOW);
  const store = { table: db.table, rpc: rpc as never, now: () => NOW };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const presence = { liveSessions: jest.fn(async () => [{ userId: USER, product: 'salesnav' as string | null }]) };
  // Agent E: missing executionMode is UNATTENDED now; these cases are the interactive rule (the customer's own submit)
  // phase 3: the policy is the REQUEST's (manual = interactive); C's entitlement stubbed ALLOWED (unit tests only)
  const deps: EngineSelectionDeps = { gate: OPEN, governance: ALLOW_TPIG as never, presence, store, entitlement: { decide: async () => ({ decision: 'allowed' as const }) }, emit: async () => undefined, ...over };
  return { db, rpc, quota, store, presence, deps, runs: () => db.t.salesnav_extraction_runs };
}
/** The canonical MANUAL request (phase 3: ONE request shape for every submitter). */
const req = (c: { organizationId: string; initiatedBy: string | null }, input: Record<string, unknown>) => ({
  v: 1 as const, source: 'manual' as const, organizationId: c.organizationId, actingUserId: c.initiatedBy, workflow: null,
  idempotencyKey: null, requestedPolicy: 'interactive' as const, ...input,
}) as never;
const submit = (w: Awaited<ReturnType<typeof world>>, url = LIST, c = ctx) =>
  submitSalesNavExtraction(req(c, { provider: 'linkedin_sales_navigator', url }), w.deps);

describe('the legal stop: with SALESNAV_*_LEGAL_CLEARED not "true", every path is refused BEFORE any run exists', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ['SALESNAV_EXTENSION_LEGAL_CLEARED', 'SALESNAV_RPA_LEGAL_CLEARED']) { saved[k] = process.env[k]; delete process.env[k]; }
  });
  afterEach(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  it.each([undefined, 'false', 'TRUE', ' true', '1'])('legal switch %p (REAL gate) -> refused gate_closed; no run, no lease, no quota, no presence read', async (v) => {
    if (v !== undefined) { process.env.SALESNAV_EXTENSION_LEGAL_CLEARED = v; process.env.SALESNAV_RPA_LEGAL_CLEARED = v; }
    const w = await world({ gate: undefined, governance: ALLOW_TPIG as never });
    const out = await submit(w);
    expect(out).toEqual({ outcome: 'refused', reason: 'gate_closed', retryable: false, gates: { extension: 'legal_not_cleared', rpa: 'legal_not_cleared' } });
    expect(w.runs()).toHaveLength(0);
    expect(w.rpc.calls).toEqual([]);
    expect(w.quota).not.toHaveBeenCalled();
    expect(w.presence.liveSessions).not.toHaveBeenCalled();
  });
  it('the DEFAULT governance (TPIG not evaluated) is CLOSED even when the gate is open - a missing decision never allows', async () => {
    const w = await world({ governance: undefined });
    expect(await submit(w)).toEqual({ outcome: 'refused', reason: 'gate_closed', retryable: false,
      gates: { extension: 'tpig_agreement:not_evaluated', rpa: 'tpig_agreement:not_evaluated' } });
    expect(w.runs()).toHaveLength(0);
    // the gate's own refusal still wins over TPIG
    expect(await GOVERNANCE_NOT_EVALUATED(ctx, 'extension', { allowed: false, reason: 'legal_not_cleared' })).toEqual({ allowed: false, reason: 'legal_not_cleared' });
  });
  it('a governance that THROWS or answers null is closed', async () => {
    const w = await world({ governance: (async () => { throw new Error('tpig down'); }) as never });
    expect(await submit(w)).toMatchObject({ outcome: 'refused', reason: 'gate_closed' });
    const w2 = await world({ governance: (async () => null) as never });
    expect(await submit(w2)).toMatchObject({ outcome: 'refused', reason: 'gate_closed' });
    expect(w.runs()).toHaveLength(0);
  });
  it('control: gate + governance stubbed OPEN (unit test only) -> one run is created and an engine selected', async () => {
    const w = await world();
    expect(await submit(w)).toMatchObject({ outcome: 'engine_selected', engine: 'extension' });
    expect(w.runs()).toHaveLength(1);
  });
});

describe('P0-5: the extension engine is eligible only for a live session of THE RUN\'S OWN USER (stand-in adapter)', () => {
  const gates = { extension: { allowed: true, reason: 'cleared' }, rpa: { allowed: false, reason: 'legal_not_cleared' } };
  it('CONTROL: user A\'s own live salesnav session, bound to the run\'s member -> extension', async () => {
    const w = await world();
    expect(await evaluateEngineEligibility(ctx, M1, gates, w.deps, 'interactive')).toMatchObject({ engine: 'extension', reason: 'extension_eligible' });
  });
  it('user B, bound to the SAME member, is the only live session for user A\'s run -> NOT the extension (session_user_mismatch)', async () => {
    const w = await world();
    await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER2 }, 'extension', M1, { table: w.db.table });
    w.presence.liveSessions.mockResolvedValue([{ userId: USER2, product: 'salesnav' }]);
    // the scenario exists: user B's session IS eligible for user B's own run
    expect(await evaluateEngineEligibility({ organizationId: ORG, initiatedBy: USER2 }, M1, gates, w.deps, 'interactive')).toMatchObject({ engine: 'extension' });
    expect(await evaluateEngineEligibility(ctx, M1, gates, w.deps, 'interactive'))
      .toMatchObject({ engine: null, reason: 'customer_intervention_required', detail: 'extension:session_user_mismatch,playwright:legal_not_cleared' });
  });
  it('a run with no user (initiatedBy null) -> NOT the extension (run_user_unknown), no presence read', async () => {
    const w = await world();
    expect(await evaluateEngineEligibility({ organizationId: ORG, initiatedBy: null }, M1, gates, w.deps, 'interactive'))
      .toMatchObject({ engine: null, detail: 'extension:run_user_unknown,playwright:legal_not_cleared' });
    expect(w.presence.liveSessions).not.toHaveBeenCalled();
  });
  it('the run user\'s session of ANOTHER company is not counted (presence is read for the run\'s org only)', async () => {
    const w = await world();
    await evaluateEngineEligibility(ctx, M1, gates, w.deps, 'interactive');
    expect(w.presence.liveSessions).toHaveBeenCalledWith(ORG);
  });
});

describe('validation and identity (before any gate or run)', () => {
  it('an unsupported provider, a non-Sales-Navigator URL, a missing user or binding are refused and create nothing', async () => {
    const w = await world();
    expect(await submitSalesNavExtraction(req(ctx, { provider: 'apollo', url: LIST }), w.deps)).toEqual({ outcome: 'refused', reason: 'provider_unsupported', retryable: false });
    expect(await submit(w, 'https://www.linkedin.com/in/someone')).toEqual({ outcome: 'refused', reason: 'url_not_sales_navigator', retryable: false });
    expect(await submit(w, 'http://www.linkedin.com/sales/lists/people/1')).toEqual({ outcome: 'refused', reason: 'url_not_https', retryable: false });
    expect(await submit(w, LIST, { organizationId: ORG, initiatedBy: null })).toEqual({ outcome: 'refused', reason: 'member_unresolved', retryable: false });
    expect(await submit(w, LIST, { organizationId: ORG, initiatedBy: 'unbound-user' })).toEqual({ outcome: 'refused', reason: 'member_unresolved', retryable: false });
    expect(w.runs()).toHaveLength(0);
  });
  it('tenant isolation: the same user id in ANOTHER company has no member there', async () => {
    const w = await world();
    expect(await submit(w, LIST, { organizationId: 'org-b', initiatedBy: USER })).toEqual({ outcome: 'refused', reason: 'member_unresolved', retryable: false });
    expect(w.runs()).toHaveLength(0);
  });
  it('an unreadable binding store is refused (never "unbound")', async () => {
    const w = await world();
    const broken = { ...w.deps, store: { ...w.store, table: (n: string) => (n === 'salesnav_member_bindings' ? fakeDb({ failTable: n }).table(n) : w.db.table(n)) } };
    expect(await submitSalesNavExtraction(req(ctx, { provider: 'linkedin_sales_navigator', url: LIST }), broken)).toEqual({ outcome: 'refused', reason: 'store_unreadable', retryable: true });
  });
});

describe('engine selection (gate stubbed open)', () => {
  it('extension: a live salesnav session of a user bound to the SAME member -> extension; the run starts and is claimable', async () => {
    const w = await world();
    const out = await submit(w);
    expect(out).toMatchObject({ outcome: 'engine_selected', engine: 'extension', reason: 'extension_eligible', detail: 'extension:live_bound_member', idempotent: false });
    expect(w.runs()[0]).toMatchObject({ status: 'running', transport: 'extension', active_route: 'extension', member_id: M1,
      canonical_url: LIST, engine_selection_reason: 'extension_eligible', lease_generation: 1, lease_owner: null });
    const owner = extensionLeaseOwner({ userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n' });
    expect(await claimRunLease(ctx, (out as any).runId, { engine: 'extension', owner }, w.store)).toMatchObject({ outcome: 'claimed', generation: 2 });
  });
  it('ACCOUNT MISMATCH: the only live session belongs to a user bound to a DIFFERENT member -> not the extension', async () => {
    const w = await world();
    await bindSalesNavMember({ organizationId: ORG, initiatedBy: USER2 }, 'extension', M2, { table: w.db.table });
    w.presence.liveSessions.mockResolvedValue([{ userId: USER2, product: 'salesnav' }]);
    // P0-5: another user's session is never a candidate (its member is not even consulted)
    expect(await submit(w)).toMatchObject({ outcome: 'customer_intervention_required',
      detail: 'extension:session_user_mismatch,playwright:worker_unavailable' });
    expect(w.runs()[0]).toMatchObject({ status: 'queued', engine_selection_reason: 'customer_intervention_required' });
  });
  it('ACCOUNT MISMATCH: the run user\'s OWN live session is bound to a different member -> member_mismatch', async () => {
    const w = await world();
    const binding = { path: 'salesnav_member_bindings', memberFor: async (_o: string, u: string) => (u === USER ? M2 : null),
      boundInCompany: async () => true, bind: async () => ({ reason: 'store_unreadable' }) } as never;
    const r = await evaluateEngineEligibility(ctx, M1, { extension: { allowed: true, reason: 'cleared' }, rpa: { allowed: false, reason: 'legal_not_cleared' } },
      { presence: w.presence, binding, store: w.store }, 'interactive');
    expect(r).toMatchObject({ engine: null, detail: 'extension:member_mismatch,playwright:legal_not_cleared' });
  });
  it('a live session of ANOTHER product (or an unstated one) is not eligible: product must be exactly salesnav', async () => {
    const w = await world();
    w.presence.liveSessions.mockResolvedValue([{ userId: USER, product: 'linkedin_engagement' }, { userId: USER, product: null }]);
    expect(await submit(w)).toMatchObject({ outcome: 'customer_intervention_required', detail: 'extension:product_not_salesnav,playwright:worker_unavailable' });
  });
  it('the DEFAULT presence reads the heartbeat PRODUCT (20270315000030): a legacy row is null (never eligible), a salesnav row says so', async () => {
    // Agent E: this case used to pin the gap ("cannot state the product"); the product is now recorded on the heartbeat
    const rows = [{ user_id: USER, last_seen: '2026-11-28T11:59:00', product: null }, { user_id: USER2, last_seen: '2026-11-28T11:58:00', product: 'salesnav' }];
    const table = () => { const b: any = { select: () => b, eq: () => b, gte: () => b, order: () => b, limit: async () => ({ data: rows, error: null }) }; return b; };
    expect(await extensionSessionsPresence(table as never, () => NOW).liveSessions(ORG)).toEqual([
      { userId: USER, product: null, lastSeenAt: '2026-11-28T11:59:00.000Z' }, { userId: USER2, product: 'salesnav', lastSeenAt: '2026-11-28T11:58:00.000Z' }]);
    const failing = () => { const b: any = { select: () => b, eq: () => b, gte: () => b, order: () => b, limit: async () => ({ data: null, error: { message: 'down' } }) }; return b; };
    expect(await extensionSessionsPresence(failing as never, () => NOW).liveSessions(ORG)).toBe('unreadable');
  });
  it('no live extension; Playwright: no worker runtime (C11: the login block no longer answers first) -> customer intervention, nothing runs', async () => {
    const w = await world();
    w.presence.liveSessions.mockResolvedValue([]);
    const out = await submit(w);
    expect(out).toMatchObject({ outcome: 'customer_intervention_required', detail: 'extension:no_live_session,playwright:worker_unavailable' });
    const run = w.runs()[0];
    expect(run).toMatchObject({ status: 'queued', lease_owner: null });
    // a queued intervention run executes NOWHERE: no lease, no page
    expect(await claimRunLease(ctx, run.id, { engine: 'extension', owner: 'ext:abc' }, w.store)).toMatchObject({ outcome: 'run_not_running' });
    expect(await decideNextPage(ctx, run.id, { route: 'extension', attestedMemberId: M1, lease: { owner: 'ext:abc', generation: 1 } },
      { store: w.store, gate: OPEN, now: () => NOW })).toMatchObject({ kind: 'stop', status: 'queued' });
    expect(w.quota).not.toHaveBeenCalled();
  });
  it('Playwright eligibility needs ALL of: login allowed, a worker runtime, an eligible TENANT session (unavailable = ineligible)', async () => {
    const gates = { extension: { allowed: false, reason: 'tenant_flag_off:salesnav_transport_extension' }, rpa: { allowed: true, reason: 'cleared' } };
    const base: EngineSelectionDeps = { rpaLoginDisabled: false, worker: { available: async () => true }, sessions: TENANT_SESSIONS_UNAVAILABLE };
    expect(await evaluateEngineEligibility(ctx, M1, gates, base)).toMatchObject({ engine: null, detail: 'extension:tenant_flag_off:salesnav_transport_extension,playwright:session_unavailable' });
    expect(await evaluateEngineEligibility(ctx, M1, gates, { ...base, worker: { available: async () => false } })).toMatchObject({ engine: null, detail: expect.stringContaining('playwright:worker_unavailable') });
    expect(await evaluateEngineEligibility(ctx, M1, gates, { ...base, worker: { available: async () => { throw new Error('x'); } } })).toMatchObject({ engine: null, detail: expect.stringContaining('playwright:worker_unreadable') });
    expect(await evaluateEngineEligibility(ctx, M1, gates, { ...base, rpaLoginDisabled: true, sessions: { forMember: async () => ({ eligible: true, sessionRef: 's1' }) } }))
      .toMatchObject({ engine: null, detail: expect.stringContaining('playwright:rpa_login_disabled') });
    // control: every Playwright condition met
    expect(await evaluateEngineEligibility(ctx, M1, gates, { ...base, sessions: { forMember: async () => ({ eligible: true, sessionRef: 's1' }) } }))
      .toEqual({ engine: 'rpa', reason: 'playwright_eligible', detail: 'playwright:tenant_session' });
  });
  it('the session port is asked for THIS tenant and THIS member only', async () => {
    const forMember = jest.fn(async () => ({ eligible: false as const, reason: 'no_session' as const }));
    await evaluateEngineEligibility(ctx, M1, { extension: { allowed: false, reason: 'x' }, rpa: { allowed: true, reason: 'cleared' } },
      { rpaLoginDisabled: false, worker: { available: async () => true }, sessions: { forMember } });
    expect(forMember).toHaveBeenCalledWith({ organizationId: ORG, memberId: M1, userId: USER });   // P0-5: the run's user
  });
  it('the customer never chooses: an engine field in the submission is ignored', async () => {
    const w = await world();
    const out = await submitSalesNavExtraction(req(ctx, { provider: 'linkedin_sales_navigator', url: LIST, engine: 'rpa', transport: 'rpa' }), w.deps);
    expect(out).toMatchObject({ outcome: 'engine_selected', engine: 'extension' });
  });
});

describe('exactly ONE canonical run, idempotent on repeat submit', () => {
  it('the same list twice -> the same run (idempotent: true), one row; a different list while it is open -> run_already_open', async () => {
    const w = await world();
    const a = await submit(w);
    const b = await submit(w);
    expect(b).toMatchObject({ outcome: 'existing_run', runId: (a as any).runId, engine: 'extension', reason: 'extension_eligible', idempotent: true });
    expect(w.runs()).toHaveLength(1);
    expect(await submit(w, LIST2)).toEqual({ outcome: 'refused', reason: 'run_already_open', retryable: true });
    expect(w.runs()).toHaveLength(1);
  });
  it('the same list with different tracking params canonicalises to the same run', async () => {
    const w = await world();
    const a = await submit(w, LIST);
    const b = await submit(w, `${LIST}?page=4`);
    expect((b as any).runId).toBe((a as any).runId);
  });
  it('two CONCURRENT submits of the same list -> one run, both answers name it', async () => {
    const w = await world();
    const [a, b] = await Promise.all([submit(w), submit(w)]);
    expect(w.runs()).toHaveLength(1);
    expect((a as any).runId).toBe(w.runs()[0].id);
    expect((b as any).runId).toBe(w.runs()[0].id);
  });
  it('an intervention run is RE-EVALUATED on resubmit: once the extension is live the SAME run gets the extension', async () => {
    const w = await world();
    w.presence.liveSessions.mockResolvedValue([]);
    const first = await submit(w);
    expect(first).toMatchObject({ outcome: 'customer_intervention_required' });
    w.presence.liveSessions.mockResolvedValue([{ userId: USER, product: 'salesnav' }]);
    const second = await submit(w);
    expect(second).toMatchObject({ outcome: 'engine_selected', engine: 'extension', runId: (first as any).runId, idempotent: true });
    expect(w.runs()).toHaveLength(1);
    expect(w.runs()[0].status).toBe('running');
  });
  it('P0-5 (review finding 1): ANOTHER user resubmitting adopts the run but eligibility is evaluated for the RUN\'S user', async () => {
    const w = await world();
    const ctx2 = { organizationId: ORG, initiatedBy: USER2 };
    await bindSalesNavMember(ctx2, 'extension', M1, { table: w.db.table });          // USER2 bound to the same member
    w.presence.liveSessions.mockResolvedValue([]);
    const first = await submit(w);                                                   // USER's run, no live session
    expect(first).toMatchObject({ outcome: 'customer_intervention_required' });
    expect(w.runs()[0].initiated_by).toBe(USER);                                     // CONTROL: the run is USER's
    w.presence.liveSessions.mockResolvedValue([{ userId: USER2, product: 'salesnav' }]);   // only USER2 is live
    const second = await submit(w, LIST, ctx2);
    expect((second as any).runId).toBe((first as any).runId);                       // the same run was adopted
    expect(second).not.toMatchObject({ engine: 'extension' });                       // never USER2's session
    expect(w.runs()[0].status).toBe('queued');
  });
});

describe('C3: a member cooling down after a rate limit / checkpoint gets NO new run (default cool-down read)', () => {
  const signal = (over: Record<string, unknown>) => ({
    id: 'run-old', organization_id: 'org-other', transport: 'extension', member_id: M1, canonical_url: LIST2,
    created_at: '2026-11-28T09:00:00Z', ...over,
  });
  it('a site rate limit with a stated Retry-After in the future -> refused member_cooldown, no run created', async () => {
    const w = await world();
    w.db.t.salesnav_extraction_runs.push(signal({ status: 'rate_limited', status_code: 'site_rate_limit', last_activity_at: '2026-11-28T11:00:00Z', retry_after_at: '2026-11-28T13:00:00Z' }));
    expect(await submit(w)).toEqual({ outcome: 'refused', reason: 'member_cooldown', retryable: false, until: '2026-11-28T13:00:00.000Z', cause: 'site_rate_limit' });
    expect(w.runs()).toHaveLength(1);                                   // only the old run
  });
  it('a checkpoint pause within the window (in ANOTHER company) -> refused member_cooldown', async () => {
    const w = await world();
    w.db.t.salesnav_extraction_runs.push(signal({ status: 'auth_expired', status_code: 'checkpoint', last_activity_at: '2026-11-28T08:00:00Z', retry_after_at: null }));
    expect(await submit(w)).toMatchObject({ outcome: 'refused', reason: 'member_cooldown' });
  });
  it('CONTROL: the stated wait is over -> a run is created and an engine selected', async () => {
    const w = await world();
    w.db.t.salesnav_extraction_runs.push(signal({ status: 'rate_limited', status_code: 'site_rate_limit', last_activity_at: '2026-11-28T10:00:00Z', retry_after_at: '2026-11-28T11:00:00Z' }));
    expect(await submit(w)).toMatchObject({ outcome: 'engine_selected' });
  });
  it('an unreadable cool-down refuses (store_unreadable, retryable), never proceeds', async () => {
    const w = await world({ memberCooldown: async () => 'unreadable' });
    expect(await submit(w)).toEqual({ outcome: 'refused', reason: 'store_unreadable', retryable: true });
    expect(w.runs()).toHaveLength(0);
  });
});

describe('G-FLOW B-1: the checkpoint / rate-limit cool-down survives resume and cancel (durable signal)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { pauseSalesNavRun, closeSalesNavRun, loadRun } = require('../../services/salesNav/store');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { resumeExtraction } = require('../../services/automationControlPlane/salesNavEngineSelection');
  const H = 60 * 60_000;
  const at = (ms: number) => new Date(NOW.getTime() + ms);
  async function pausedOnCheckpoint() {
    const w = await world();
    w.db.t.companies.push({ id: ORG });
    const out = await submit(w);
    expect(out).toMatchObject({ outcome: 'engine_selected', engine: 'extension' });
    const runId = (out as { runId: string }).runId;
    const run = w.runs().find((r: any) => r.id === runId);
    run.status = 'running'; run.active_route = 'extension';
    expect(await pauseSalesNavRun(ctx, { runId, status: 'auth_expired', code: 'checkpoint' }, w.store)).toBe('ok');
    return { w, runId };
  }
  const depsAt = (w: Awaited<ReturnType<typeof world>>, ms: number) => ({ ...w.deps, store: { ...w.store, now: () => at(ms) } });

  it('a checkpoint pause records the durable signal (audit_events salesnav_member.cooldown, until +24 h)', async () => {
    const { w } = await pausedOnCheckpoint();
    expect(w.db.t.audit_events).toEqual([expect.objectContaining({
      company_id: ORG, action: 'salesnav_member.cooldown', resource_id: M1,
      metadata: expect.objectContaining({ cause: 'checkpoint', until: at(24 * H).toISOString() }),
    })]);
  });
  it('pause on checkpoint, then RESUME within 24 h -> refused member_cooldown with the end time (resume clears status_code, the signal holds)', async () => {
    const { w, runId } = await pausedOnCheckpoint();
    expect(await resumeExtraction(ctx, runId, depsAt(w, 2 * H))).toEqual({ resumed: false, reason: 'member_cooldown', until: at(24 * H).toISOString(), cause: 'checkpoint' });
    expect((await loadRun(ORG, runId, w.store)).status).toBe('auth_expired');
  });
  it('CONTROL: resume after 24 h succeeds', async () => {
    const { w, runId } = await pausedOnCheckpoint();
    expect(await resumeExtraction(ctx, runId, depsAt(w, 25 * H))).toMatchObject({ resumed: true });
  });
  it('cancel, then SUBMIT within 24 h -> refused member_cooldown (cancel overwrote status_code; the signal holds); CONTROL: after 24 h a run is created', async () => {
    const { w, runId } = await pausedOnCheckpoint();
    expect(await closeSalesNavRun(ctx, { runId, status: 'cancelled', code: 'user_cancelled' }, w.store)).toBe('ok');
    expect((await loadRun(ORG, runId, w.store)).status_code).toBe('user_cancelled');
    const refused = await submitSalesNavExtraction(req(ctx, { provider: 'linkedin_sales_navigator', url: LIST }), depsAt(w, 3 * H));
    expect(refused).toEqual({ outcome: 'refused', reason: 'member_cooldown', retryable: false, until: at(24 * H).toISOString(), cause: 'checkpoint' });
    expect(await submitSalesNavExtraction(req(ctx, { provider: 'linkedin_sales_navigator', url: LIST }), depsAt(w, 25 * H)))
      .toMatchObject({ outcome: 'engine_selected' });
  });
});
