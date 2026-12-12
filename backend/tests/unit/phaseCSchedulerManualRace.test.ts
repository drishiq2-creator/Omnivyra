/**
 * Review SF-1 — scheduler vs manual execute on ONE approved row with a due
 * scheduled_at (the shape B-2 produces: refused -> approved -> "execute again").
 *
 * The real scheduler (runCommunityAiScheduler) and the real execute route run
 * over ONE in-memory community_ai_actions table whose update evaluates every
 * filter (id, tenant, org, status). executeAction is a spy that counts runs.
 * The other side's claim is injected at the exact interleaving point:
 *   - route first: at the scheduler's claim (review F-2: the claim is the first
 *     write, before every gate), the route executes the row;
 *   - scheduler first: inside the scheduler's executeAction, the route tries.
 * Exactly one execution in both orders. The scheduler's claim is the dispatch
 * lease (the real status CHECK has no 'executing'); the route's CAS requires
 * no live lease.
 */
import { orFilter } from '../helpers/rpaClaimQueueDouble';
type Row = Record<string, any>;
const db: { actions: Row[] } = { actions: [] };
// Review F-2: the scheduler now claims BEFORE its gates, so "the other side gets
// in first" is injected at the claim itself: the hook runs, then the claim's
// filters are evaluated against whatever the row looks like by then.
let beforeSchedulerClaim: (() => Promise<void>) | null = null;

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let patch: Row | null = null;
  const run = () => {
    const rows = table === 'community_ai_actions' ? db.actions : [];
    const hits = rows.filter((r) => filters.every((f) => f(r)));
    if (patch) { for (const h of hits) Object.assign(h, patch); }
    return hits;
  };
  const q: any = {
    select: () => q,
    insert: () => q,
    update: (p: Row) => { patch = p; return q; },
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
    in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return q; },
    or: (expr: string) => { filters.push(orFilter(expr)); return q; },
    is: (k: string, v: unknown) => { filters.push((r) => (r[k] ?? null) === v); return q; },
    gte: (k: string, v: string) => { filters.push((r) => r[k] != null && String(r[k]) >= v); return q; },
    lte: (k: string, v: string) => { filters.push((r) => r[k] != null && String(r[k]) <= v); return q; },
    order: () => q,
    limit: () => q,
    maybeSingle: async () => {
      if (patch?.dispatch_lease_holder_id === 'community_ai_scheduler' && beforeSchedulerClaim) {
        const f = beforeSchedulerClaim; beforeSchedulerClaim = null; await f();
      }
      const h = run(); return { data: h[0] ? { ...h[0] } : null, error: null }; },
    single: async () => { const h = run(); return { data: h[0] ? { ...h[0] } : null, error: null }; },
    then: (ok: any, ko: any) => Promise.resolve().then(() => ({ data: run().map((r) => ({ ...r })), error: null })).then(ok, ko),
  };
  return q;
}
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => query(t) } }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => query(t) }));
jest.mock('../../db/communityAiActionStore', () => ({
  getCommunityAiActionById: jest.fn(async (id: string) => {
    const hit = db.actions.find((r) => r.id === id);
    return hit ? { data: { ...hit }, error: null } : { data: null, error: new Error('nf') };
  }),
}));
jest.mock('../../../pages/api/community-ai/utils', () => ({
  requireTenantScope: jest.fn(async () => ({ tenantId: 'org-1', organizationId: 'org-1' })),
  enforceActionRole: jest.fn(async () => ({ userId: 'user-1', role: 'COMPANY_ADMIN' })),
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
const runs: string[] = [];
let onSchedulerExecute: (() => Promise<void>) | null = null;
// How the (spied) executor ends. 'executed' performs the REAL executor's
// terminal persist (persist:true): status executed + lease cleared, only while
// opts.lease_guard still matches the row (persistExecutionResult's CAS).
type ExecutorEnd = 'executed' | 'throw_after_send' | 'throw_before_send' | 'dedup' | 'persist_error' | 'persist_error_before_send' | 'persisted_unknown' | 'refused' | 'credentials_unavailable' | 'credentials_bug';
let executorEnd: ExecutorEnd = 'executed';
const leaseGuardsSeen: Array<{ source: string; guard: any }> = [];
jest.mock('../../services/communityAiActionExecutor', () => ({
  executeAction: jest.fn(async (a: any, _ok: boolean, opts: any) => {
    runs.push(opts?.source ?? 'unknown');
    leaseGuardsSeen.push({ source: opts?.source, guard: opts?.lease_guard ?? null });
    if (opts?.source === 'scheduler' && onSchedulerExecute) { const f = onSchedulerExecute; onSchedulerExecute = null; await f(); }
    if (executorEnd === 'throw_before_send') throw new Error('gate read failed');
    if (executorEnd === 'credentials_unavailable') {
      // Round 3 B-2: the REAL runtime's pre-send 'credentials' throw (PreSendUnavailableError, code CREDENTIALS_UNAVAILABLE).
      const { PreSendUnavailableError } = jest.requireActual('../../services/communityAiActionExecutorRuntime');
      throw new PreSendUnavailableError('credentials', 'TokenStoreReadError', 'the platform connection could not be checked');
    }
    if (executorEnd === 'credentials_bug') {
      // Round 5 item 4: the gate carrying the REAL cause of a bug in the token path.
      const { PreSendUnavailableError } = jest.requireActual('../../services/communityAiActionExecutorRuntime');
      throw new PreSendUnavailableError('credentials', 'TypeError', 'the platform connection could not be checked');
    }
    // A gate refusal (nothing sent) whose terminal write then failed: the real executor's persist_error shape.
    if (executorEnd === 'persist_error_before_send') return { ok: false, status: 'failed', error: 'STATE_MISMATCH', response: { persist_error: 'STATE_MISMATCH' } };
    if (opts?.send_boundary) opts.send_boundary.reached = true;
    if (executorEnd === 'throw_after_send') throw new Error('socket hang up');
    if (executorEnd === 'persisted_unknown') {
      // Review2 S1-7: the REAL executor's outcome-unknown shape (apiOutcomeUnknown), persisted by the executor
      // itself under the caller's lease guard (skipped + skip_reason OUTCOME_UNKNOWN, lease cleared).
      const r = db.actions.find((x) => x.id === a.id);
      const g = opts?.lease_guard;
      if (r && g && r.dispatch_lease_id === g.expectedLeaseId) {
        Object.assign(r, { status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN', dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null });
      }
      return { ok: false, status: 'skipped', reason: 'OUTCOME_UNKNOWN', error: { code: 'OUTCOME_UNKNOWN', cause: 'HTTP 504' }, response: { outcome_unknown: true, provider_call_started: true } };
    }
    if (executorEnd === 'refused') return { ok: false, status: 'failed', error: 'PROVIDER_REFUSED_422', response: { http_status: 422 } };
    if (executorEnd === 'dedup') return { ok: true, status: 'executed', deduplicated: true, prior_action_id: 'act-0' };
    // Review F-9: the REAL executor's failed-persist shape (ok:false, status:'failed', persist_error).
    if (executorEnd === 'persist_error') return { ok: false, status: 'failed', error: 'STATE_MISMATCH', response: { persist_error: 'STATE_MISMATCH' } };
    if (opts?.persist) {
      const r = db.actions.find((x) => x.id === a.id);
      const g = opts?.lease_guard;
      if (r && (!g || (r.dispatch_lease_id === g.expectedLeaseId && r.dispatch_lease_holder_id === g.expectedHolderId))) {
        Object.assign(r, { status: 'executed', dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null });
      } else {
        return { ok: false, status: 'failed', error: 'STATE_MISMATCH', response: { persist_error: 'STATE_MISMATCH' } };
      }
    }
    return { ok: true, status: 'executed' };
  }),
  // Review F-2: the REAL persistExecutionResult over the in-memory table (it applies id/status/lease filters).
  persistExecutionResult: (...a: any[]) =>
    jest.requireActual('../../services/communityAiActionExecutorRuntime').persistExecutionResult(...a),
  loadHistoryMetrics: jest.fn(async () => ({ replies_last_hour: 0, follows_today: 0, actions_today: 0 })),
}));
jest.mock('../../services/communityAiPlatformPolicyService', () =>
  jest.requireActual('../helpers/communityAiPolicyMock').policyServiceMock(() => ({ execution_enabled: true, auto_rules_enabled: true, require_human_approval: false })));
jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true })),
  contactGateAuditPayload: jest.fn(() => ({})),
}));
jest.mock('../../services/communityAiActionLogService', () => ({ logCommunityAiActionEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiNotificationService', () => ({ notifyCommunityAi: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiWebhookService', () => ({ sendCommunityAiWebhooks: jest.fn(async () => undefined) }));
jest.mock('../../services/playbooks/playbookService', () => ({ getPlaybookById: jest.fn(async () => ({ id: 'pb-1', status: 'active' })) }));
jest.mock('../../services/playbooks/playbookValidator', () => ({ validateActionAgainstPlaybook: jest.fn(() => ({ allowed: true, requires_approval: false })) }));
jest.mock('../../services/platformTokenService', () => ({ getToken: jest.fn(async () => null) }));
let onGuardrail: (() => Promise<void>) | null = null;
let guardrailAllowed = true;
jest.mock('../../services/executionGuardrailService', () => ({
  canExecuteAction: jest.fn(async () => {
    if (onGuardrail) { const f = onGuardrail; onGuardrail = null; await f(); }
    return guardrailAllowed ? { allowed: true } : { allowed: false, reason: 'DAILY_CAP' };
  }),
}));

import { runCommunityAiScheduler } from '../../services/communityAiScheduler';
import executeRoute from '../../../pages/api/community-ai/actions/execute';

const row = (): Row => ({
  id: 'act-1', tenant_id: 'org-1', organization_id: 'org-1', platform: 'linkedin', action_type: 'like',
  target_id: 'urn:li:share:1', suggested_text: 'hi', playbook_id: 'pb-1', execution_mode: 'manual',
  status: 'approved', requires_human_approval: true, approved_at: '2026-11-27T00:00:00Z', risk_level: 'low',
  scheduled_at: '2026-11-27T00:00:00Z', intent_classification: null,
  dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null,
});
async function routeExecute() {
  const res: any = { statusCode: 0 };
  res.setHeader = () => res;
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (p: any) => { res.body = p; return res; };
  await (executeRoute as any)({ method: 'POST', headers: {}, query: {}, body: { action_id: 'act-1', approved: true, execution_mode: 'manual' } }, res);
  return res;
}

beforeEach(() => {
  db.actions = [row()];
  runs.length = 0;
  leaseGuardsSeen.length = 0;
  executorEnd = 'executed';
  onGuardrail = null;
  onSchedulerExecute = null;
  beforeSchedulerClaim = null;
  guardrailAllowed = true;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'debug').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('SF-1: scheduler and manual execute claim the same row: exactly one runs', () => {
  it('the scenario exists: the scheduler alone loads and executes the due approved row', async () => {
    const out = await runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));
    expect(out.processed).toBe(1);
    expect(runs).toEqual(['scheduler']);
  });

  it('route claims first (between the scheduler load and its claim): the scheduler skips; one run', async () => {
    let routeStatus = 0;
    beforeSchedulerClaim = async () => { routeStatus = (await routeExecute()).statusCode; };
    await runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));
    expect(routeStatus).toBe(200);
    expect(runs).toEqual(['manual']);
  });

  it('scheduler claims first: the route answers 409 and does not run; one run; the scheduler lease is released after', async () => {
    let routeRes: any = null;
    let leaseDuringRun: string | null = null;
    let statusDuringRun: string | null = null;
    onSchedulerExecute = async () => {
      leaseDuringRun = db.actions[0].dispatch_lease_holder_id;
      statusDuringRun = db.actions[0].status;
      routeRes = await routeExecute();
    };
    await runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));
    expect(leaseDuringRun).toBe('community_ai_scheduler');
    expect(statusDuringRun).toBe('approved'); // claim never writes a status the CHECK refuses
    expect(routeRes.statusCode).toBe(409);
    // Integration (exec branch L-1): a live lease is refused before the CAS with ACTION_LEASED.
    expect(routeRes.body.error).toBe('ACTION_LEASED');
    expect(runs).toEqual(['scheduler']);
    expect(db.actions[0].dispatch_lease_id).toBeNull();
  });

  // Lease predicate (coordinator, scheduler-lease item): only a row with NO lease is claimable. An expired lease
  // that was never released (dispatch_lease_id still set) may already have sent - it blocks both sides.
  it('an EXPIRED but UNRELEASED lease (a tick that died / an extension that lost its result) blocks the route: 409, nothing runs', async () => {
    db.actions[0].dispatch_lease_id = 'dead';
    db.actions[0].dispatch_lease_holder_id = 'community_ai_scheduler';
    db.actions[0].dispatch_lease_expires_at = '2026-01-01T00:00:00.000Z';
    const r = await routeExecute();
    expect(r.statusCode).toBe(409);
    expect(runs).toEqual([]);
  });
});

describe('scheduler lease predicate: dispatch_lease_id IS NULL, never "expired"', () => {
  const tick = () => runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));

  it('expired-unreleased extension lease -> the scheduler skips the row (no run, lease untouched)', async () => {
    Object.assign(db.actions[0], { dispatch_lease_id: 'lease-ext', dispatch_lease_holder_id: 'holder-ext', dispatch_lease_expires_at: '2026-01-01T00:00:00.000Z' });
    await tick();
    expect(runs).toEqual([]);
    expect(db.actions[0]).toMatchObject({ dispatch_lease_id: 'lease-ext', dispatch_lease_holder_id: 'holder-ext' });
  });

  it('CONTROL: a RELEASED lease (all lease fields nulled, as every release does) -> claimable and run once', async () => {
    Object.assign(db.actions[0], { dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null, dispatch_acknowledged_at: null });
    await tick();
    expect(runs).toEqual(['scheduler']);
  });

  it('CONTROL: a never-leased row -> claimable; the scheduler releases its own lease after (dispatch_lease_id null)', async () => {
    await tick();
    expect(runs).toEqual(['scheduler']);
    expect(db.actions[0]).toMatchObject({ dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null });
  });

  it('CONTROL: a released row is executable by hand too (the route CAS uses the same predicate)', async () => {
    expect((await routeExecute()).statusCode).toBe(200);
    expect(runs).toEqual(['manual']);
  });

  it('the scheduler claim is tenant/org scoped: a row whose stored org differs is not claimed or run', async () => {
    db.actions = [{ ...row() }];
    beforeSchedulerClaim = async () => { db.actions[0].organization_id = 'org-2'; };
    await runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));
    expect(runs).toEqual([]);
    expect(db.actions[0]).toMatchObject({ status: 'approved', dispatch_lease_id: null });
  });
});

describe('owner 11-28 D3 blocker: the scheduler holds the same ownership safeguards as manual execute', () => {
  const tick = () => runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));

  it('the scheduler passes its lease as the terminal-write guard (fencing), like the route', async () => {
    await tick();
    expect(leaseGuardsSeen).toHaveLength(1);
    expect(leaseGuardsSeen[0].guard).toMatchObject({ expectedHolderId: 'community_ai_scheduler', expectedLeaseId: expect.any(String) });
    db.actions = [row()];
    await routeExecute();
    // CONTROL: the route does the same (one contract, both sides).
    expect(leaseGuardsSeen[1].guard).toMatchObject({ expectedHolderId: 'community_ai_manual_execute' });
  });

  it('throw AFTER the send boundary: quarantined skipped/OUTCOME_UNKNOWN; neither the next tick nor the route re-runs it', async () => {
    executorEnd = 'throw_after_send';
    await tick();
    expect(db.actions[0]).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN', dispatch_lease_id: null });
    expect(db.actions[0].execution_result).toMatchObject({ source: 'community_ai_scheduler', error: 'EXECUTOR_THREW' });
    executorEnd = 'executed';
    await tick();
    const r = await routeExecute();
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    expect(runs).toEqual(['scheduler']);
  });

  it('CONTROL: throw BEFORE the send boundary: provably unsent, lease released, the next tick runs it once', async () => {
    executorEnd = 'throw_before_send';
    await tick();
    expect(db.actions[0]).toMatchObject({ status: 'approved', dispatch_lease_id: null });
    executorEnd = 'executed';
    await tick();
    expect(runs).toEqual(['scheduler', 'scheduler']);
    expect(db.actions[0].status).toBe('executed');
  });

  it('deduplicated persist: quarantined, never released back to approved', async () => {
    executorEnd = 'dedup';
    await tick();
    expect(db.actions[0]).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN', dispatch_lease_id: null });
    expect(db.actions[0].execution_result).toMatchObject({ deduplicated: true, prior_action_id: 'act-0' });
    executorEnd = 'executed';
    await tick();
    expect(runs).toEqual(['scheduler']);
  });

  it('failed terminal write (persist_error): quarantined, the next tick does not re-run it', async () => {
    executorEnd = 'persist_error';
    await tick();
    expect(db.actions[0]).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' });
    executorEnd = 'executed';
    await tick();
    expect(runs).toEqual(['scheduler']);
  });

  it('lost ownership: the scheduler never quarantines or releases a lease that is no longer its own', async () => {
    executorEnd = 'throw_after_send';
    onSchedulerExecute = async () => {
      Object.assign(db.actions[0], { dispatch_lease_id: 'other-lease', dispatch_lease_holder_id: 'other' });
    };
    await tick();
    expect(db.actions[0]).toMatchObject({ status: 'approved', dispatch_lease_id: 'other-lease', dispatch_lease_holder_id: 'other' });
  });
});

describe('review F-2: a scheduler gate refusal never writes a row someone else holds', () => {
  const tick = () => runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));
  const { persistExecutionResult: realPersist } = jest.requireActual('../../services/communityAiActionExecutorRuntime');
  const MANUAL = { expectedLeaseId: 'manual-lease', expectedHolderId: 'community_ai_manual_execute' };
  const holdByManualRoute = () =>
    Object.assign(db.actions[0], {
      dispatch_lease_id: MANUAL.expectedLeaseId,
      dispatch_lease_holder_id: MANUAL.expectedHolderId,
      dispatch_lease_expires_at: '2099-01-01T00:00:00.000Z',
    });
  const gates: Array<[string, () => void, Row]> = [
    ['PLAYBOOK_REQUIRED', () => { db.actions[0].playbook_id = null; }, { status: 'failed' }],
    ['platform not connected (api mode, no token)', () => { db.actions[0].execution_mode = 'api'; }, { status: 'failed' }],
    ['guardrail refusal', () => { guardrailAllowed = false; }, { status: 'skipped', skip_reason: 'DAILY_CAP' }],
    ['TENANT_SCOPE_MISSING', () => { db.actions[0].tenant_id = null; }, { status: 'failed' }],
  ];

  it.each(gates)('CONTROL (scenario exists): %s on a FREE row is written terminal and the lease is clear', async (_n, arrange, terminal) => {
    arrange();
    await tick();
    expect(runs).toEqual([]);
    expect(db.actions[0]).toMatchObject({ ...terminal, dispatch_lease_id: null, dispatch_lease_holder_id: null });
  });

  it.each(gates)('%s while the manual route holds the lease: row untouched; the manual terminal write lands', async (_n, arrange) => {
    arrange();
    holdByManualRoute();
    const before = { ...db.actions[0] };
    await tick();
    expect(runs).toEqual([]);
    expect(db.actions[0]).toEqual(before);
    const manual = await realPersist({
      actionId: 'act-1', organizationId: 'org-1', correlationId: 'c-1',
      result: { ok: true, status: 'executed', execution_mode: 'manual' },
      leaseGuard: MANUAL,
    });
    expect(manual.ok).toBe(true);
    expect(db.actions[0]).toMatchObject({ status: 'executed', dispatch_lease_id: null });
  });

});

describe('review F-7: scheduler send-boundary honesty and tick accounting', () => {
  const tick = () => runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));

  it('(a) a failed terminal write BEFORE the send boundary releases the row (not quarantined); CONTROL: after the boundary it is quarantined', async () => {
    executorEnd = 'persist_error_before_send';
    await tick();
    expect(db.actions[0]).toMatchObject({ status: 'approved', dispatch_lease_id: null });
    expect(db.actions[0].skip_reason).toBeUndefined();
    db.actions = [row()];
    executorEnd = 'persist_error';
    await tick();
    expect(db.actions[0]).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' });
  });

  it('(e) a quarantined run counts as unknown, never failed', async () => {
    executorEnd = 'throw_after_send';
    const out = await tick();
    expect(db.actions[0]).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' });
    expect(out).toMatchObject({ processed: 1, executed: 0, failed: 0, unknown: 1 });
  });

  it('review2 S1-7: an outcome-unknown result the EXECUTOR persisted counts as unknown (not skipped-and-uncounted, not failed)', async () => {
    executorEnd = 'persisted_unknown';
    const out = await tick();
    // The scenario exists: the executor ran (send boundary reached) and persisted skipped/OUTCOME_UNKNOWN itself.
    expect(runs).toEqual(['scheduler']);
    expect(db.actions[0]).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN', dispatch_lease_id: null });
    expect(out).toMatchObject({ processed: 1, executed: 0, failed: 0, unknown: 1 });
  });

  it('review2 S1-7 CONTROL: a definite provider refusal still counts as failed, not unknown', async () => {
    executorEnd = 'refused';
    const out = await tick();
    expect(out).toMatchObject({ processed: 1, executed: 0, failed: 1, unknown: 0 });
  });

  it('(d) consecutive pre-send throws are recorded on the row and stop after SCHEDULER_MAX_PRE_SEND_FAILURES (terminal failed, nothing sent)', async () => {
    const { SCHEDULER_MAX_PRE_SEND_FAILURES } = jest.requireActual('../../services/communityAiScheduler');
    expect(SCHEDULER_MAX_PRE_SEND_FAILURES).toBe(5);
    executorEnd = 'throw_before_send';
    for (let n = 1; n < SCHEDULER_MAX_PRE_SEND_FAILURES; n += 1) {
      const out = await tick();
      expect(out.not_started).toBe(1);
      expect(db.actions[0]).toMatchObject({ status: 'approved', dispatch_lease_id: null });
      expect(db.actions[0].execution_result).toMatchObject({ scheduler_pre_send_failures: n, last_pre_send_error: 'gate read failed' });
    }
    const last = await tick();
    expect(last).toMatchObject({ failed: 1, not_started: 1 });
    expect(db.actions[0]).toMatchObject({ status: 'failed', dispatch_lease_id: null });
    expect(db.actions[0].execution_result).toMatchObject({ error: 'SCHEDULER_PRE_SEND_FAILURES_EXHAUSTED' });
    const ticksBefore = runs.length;
    await tick();
    expect(runs.length).toBe(ticksBefore); // a failed row is no longer loaded
  });

  it('(d) CONTROL: below the bound the row stays claimable and a later run executes normally', async () => {
    executorEnd = 'throw_before_send';
    await tick();
    expect(db.actions[0].execution_result).toMatchObject({ scheduler_pre_send_failures: 1 });
    executorEnd = 'executed';
    await tick();
    expect(db.actions[0].status).toBe('executed');
  });
});

// ── G pass (a) round 3 B-2 (2026-12-09): a token that cannot be READ defers; it is never "Platform not connected" ──
describe('round 3 B-2: the scheduler defers on an unreadable token, never fails or notifies', () => {
  const { getToken } = require('../../services/platformTokenService');
  const { notifyCommunityAi } = require('../../services/communityAiNotificationService');
  beforeEach(() => {
    db.actions = [{ ...row(), execution_mode: 'api' }];
    (notifyCommunityAi as jest.Mock).mockClear();
  });
  afterEach(() => { (getToken as jest.Mock).mockImplementation(async () => null); });

  it('CRITICAL: getToken THROWS (expired token + unreadable OAuth config) -> not failed, no notification, lease released, not run', async () => {
    (getToken as jest.Mock).mockImplementation(async () => { const e = new Error('expired'); e.name = 'TokenTemporarilyUnavailableError'; throw e; });
    await runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));
    expect(runs).toEqual([]);
    expect(db.actions[0]).toMatchObject({ status: 'approved', dispatch_lease_id: null });
    expect(notifyCommunityAi).not.toHaveBeenCalled();
  });
  it('CRITICAL: the executor throws the credentials pre-send gate -> released WITHOUT counting toward exhaustion', async () => {
    (getToken as jest.Mock).mockImplementation(async () => ({ access_token: 'tok' }));
    executorEnd = 'credentials_unavailable';
    for (let i = 0; i < 7; i += 1) await runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));
    expect(db.actions[0]).toMatchObject({ status: 'approved', dispatch_lease_id: null });
    expect(db.actions[0].execution_result?.scheduler_pre_send_failures).toBeUndefined();
    expect(notifyCommunityAi).not.toHaveBeenCalled();
  });
  it('CONTROL: a genuine "no token" (null) is still Platform not connected (final failed)', async () => {
    (getToken as jest.Mock).mockImplementation(async () => null);
    await runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));
    expect(db.actions[0].status).toBe('failed');
  });
});

describe('round 4 NB-c: deferral is only for KNOWN transient token-path errors, and it is bounded', () => {
  const { getToken } = require('../../services/platformTokenService');
  const { notifyCommunityAi } = require('../../services/communityAiNotificationService');
  const { SCHEDULER_MAX_CREDENTIALS_DEFERRALS, SCHEDULER_MAX_PRE_SEND_FAILURES } = require('../../services/communityAiScheduler');
  beforeEach(() => {
    db.actions = [{ ...row(), execution_mode: 'api' }];
    (notifyCommunityAi as jest.Mock).mockClear();
  });
  afterEach(() => { (getToken as jest.Mock).mockImplementation(async () => null); });

  it('a known transient error records the deferral count on the row (visible), the row stays approved', async () => {
    (getToken as jest.Mock).mockImplementation(async () => { throw Object.assign(new Error('x'), { name: 'TokenStoreReadError' }); });
    await runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));
    await runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));
    expect(db.actions[0]).toMatchObject({ status: 'approved', dispatch_lease_id: null });
    expect(db.actions[0].execution_result).toMatchObject({ scheduler_credentials_deferrals: 2, last_credentials_cause: 'TokenStoreReadError' });
  });
  it('CRITICAL: past SCHEDULER_MAX_CREDENTIALS_DEFERRALS it is SURFACED (failed CREDENTIALS_UNAVAILABLE_EXHAUSTED + notify), never deferred forever', async () => {
    (getToken as jest.Mock).mockImplementation(async () => { throw Object.assign(new Error('x'), { name: 'TokenTemporarilyUnavailableError' }); });
    db.actions[0].execution_result = { scheduler_credentials_deferrals: SCHEDULER_MAX_CREDENTIALS_DEFERRALS - 1 };
    await runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));
    expect(db.actions[0].status).toBe('failed');
    expect(JSON.stringify(db.actions[0])).toContain('CREDENTIALS_UNAVAILABLE_EXHAUSTED');
    expect(notifyCommunityAi).toHaveBeenCalled();
  });
  it('CRITICAL: an UNKNOWN error (a bug, e.g. TypeError) is NOT deferred: it takes the bounded pre-send failure path', async () => {
    (getToken as jest.Mock).mockImplementation(async () => { throw new TypeError('cannot read x of undefined'); });
    db.actions[0].execution_result = { scheduler_pre_send_failures: SCHEDULER_MAX_PRE_SEND_FAILURES - 1 };
    await runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));
    expect(db.actions[0].status).toBe('failed');
    expect(JSON.stringify(db.actions[0])).toContain('SCHEDULER_PRE_SEND_FAILURES_EXHAUSTED');
  });
});

describe('round 5 item 4: the executor gate is classified by its REAL cause', () => {
  const { getToken } = require('../../services/platformTokenService');
  beforeEach(() => { db.actions = [{ ...row(), execution_mode: 'api' }]; (getToken as jest.Mock).mockImplementation(async () => ({ access_token: 'tok' })); });
  afterEach(() => { (getToken as jest.Mock).mockImplementation(async () => null); });
  it('CRITICAL: a credentials gate whose cause is a BUG (TypeError) takes the bounded pre-send failure path, not a deferral', async () => {
    executorEnd = 'credentials_bug';
    await runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));
    expect(db.actions[0].execution_result).toMatchObject({ scheduler_pre_send_failures: 1 });
    expect(db.actions[0].execution_result?.scheduler_credentials_deferrals).toBeUndefined();
  });
  it('CONTROL: a credentials gate whose cause is a known transient error is a deferral, recording that cause', async () => {
    executorEnd = 'credentials_unavailable';
    await runCommunityAiScheduler(new Date('2026-11-28T00:00:00Z'));
    expect(db.actions[0].execution_result).toMatchObject({ scheduler_credentials_deferrals: 1, last_credentials_cause: 'TokenStoreReadError' });
  });
});
