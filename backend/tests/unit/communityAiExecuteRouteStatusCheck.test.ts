/**
 * Manual execute route vs Production's status CHECK.
 *
 * Production (live constraint, 2026-11-28) and the repo baseline
 * (supabase/_schema/baseline.sql:205):
 *   community_ai_actions_status_check CHECK (status IN
 *     ('pending','approved','executed','failed','skipped'))
 *
 * The in-memory table below ENFORCES that CHECK exactly like PostgREST does:
 * an UPDATE whose status is outside the set changes nothing and returns
 * { data: null, error: { code: '23514' } }. The former route claimed the row
 * with status 'executing' and therefore answered 500 STATE_TRANSITION_FAILED
 * on every call (control: run this suite against origin/main d9d047ae8).
 *
 * The claim is now the dispatch lease. Covered here:
 *   - an executable row is executed exactly once and no write is refused;
 *   - two concurrent executes: one runs, the other gets 409, executor once;
 *   - a live lease held by someone else (scheduler / extension) is respected;
 *     an expired one is free;
 *   - a browser dispatch releases OUR lease so the extension can hand it out;
 *   - lost response (persist failed / executor threw): never success, never
 *     retryable, the row is quarantined skipped/OUTCOME_UNKNOWN and is not
 *     executed again; if the quarantine write also fails the live lease still
 *     blocks a second run.
 */

type Row = Record<string, any>;

const PROD_STATUSES = new Set(['pending', 'approved', 'executed', 'failed', 'skipped']);

const db = {
  actions: [] as Row[],
  /** every UPDATE attempted on community_ai_actions, with its outcome */
  writes: [] as Array<{ patch: Row; error: string | null; matched: number; eqs: Row }>,
  /** inject a failure for an UPDATE whose patch satisfies the predicate */
  failWhen: null as null | ((patch: Row) => boolean),
  /** inject a failure for a plain READ (no patch) on community_ai_actions */
  failReads: false,
  /** the route's FIRST read (getCommunityAiActionById) returns this snapshot instead of the live row: the race
   *  where another executor leases the row between our read and our claim */
  staleFirstRead: null as null | Row,
};

const checkViolation = (patch: Row) =>
  Object.prototype.hasOwnProperty.call(patch, 'status') && !PROD_STATUSES.has(patch.status)
    ? {
        code: '23514',
        message: 'new row for relation "community_ai_actions" violates check constraint "community_ai_actions_status_check"',
      }
    : null;

/** PostgREST or() subset: "col.is.null,col.lt.<v>,col.eq.<v>" */
function parseOr(expr: string): (r: Row) => boolean {
  const parts = expr.split(',').map((p) => {
    const i = p.indexOf('.');
    const j = p.indexOf('.', i + 1);
    return { col: p.slice(0, i), op: p.slice(i + 1, j), val: p.slice(j + 1) };
  });
  return (r: Row) =>
    parts.some(({ col, op, val }) => {
      const v = r[col] ?? null;
      if (op === 'is' && val === 'null') return v === null;
      if (op === 'lt') return v !== null && String(v) < val;
      if (op === 'eq') return String(v) === val;
      throw new Error(`fake or(): unsupported ${op}`);
    });
}

function actionsTable() {
  const filters: Array<(r: Row) => boolean> = [];
  const eqs: Row = {};
  let patch: Row | null = null;
  const run = async (single: boolean) => {
    await Promise.resolve();
    // From here to the return is synchronous: one UPDATE is atomic, exactly as
    // a single-row conditional UPDATE is in Postgres (READ COMMITTED re-check).
    const hits = db.actions.filter((r) => filters.every((f) => f(r)));
    if (!patch && db.failReads) return { data: null, error: { code: '08006', message: 'injected read failure' } };
    if (patch) {
      const violation = checkViolation(patch);
      if (violation) {
        db.writes.push({ patch, error: violation.code, matched: 0, eqs });
        return { data: null, error: violation };
      }
      if (db.failWhen && db.failWhen(patch)) {
        db.writes.push({ patch, error: 'INJECTED', matched: 0, eqs });
        return { data: null, error: { code: '08006', message: 'injected connection failure' } };
      }
      const key = patch.idempotency_key;
      if (key && hits.length > 0 && db.actions.some((r) => r !== hits[0] && r.organization_id === hits[0].organization_id && r.idempotency_key === key)) {
        db.writes.push({ patch, error: '23505', matched: 0, eqs });
        return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
      }
      for (const h of hits) Object.assign(h, patch);
      db.writes.push({ patch, error: null, matched: hits.length, eqs });
    }
    const out = hits.map((r) => ({ ...r }));
    return single ? { data: out[0] ?? null, error: null } : { data: out, error: null };
  };
  const q: any = {
    select: () => q,
    update: (p: Row) => { patch = { ...p }; return q; },
    eq: (k: string, v: unknown) => { eqs[k] = v; filters.push((r) => r[k] === v); return q; },
    is: (k: string, v: unknown) => { filters.push((r) => (r[k] ?? null) === v); return q; },
    in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return q; },
    or: (expr: string) => { filters.push(parseOr(expr)); return q; },
    maybeSingle: () => run(true),
    then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => run(false).then(ok, ko),
  };
  return q;
}
function otherTable() {
  const q: any = { select: () => q, eq: () => q, gte: () => q, then: (ok: any, ko: any) => Promise.resolve({ data: [], error: null }).then(ok, ko) };
  return q;
}
const from = (t: string) => (t === 'community_ai_actions' ? actionsTable() : otherTable());
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => from(t) } }));

jest.mock('../../db/communityAiActionStore', () => ({
  getCommunityAiActionById: jest.fn(async (id: string) => {
    if (db.staleFirstRead && db.staleFirstRead.id === id) return { data: { ...db.staleFirstRead }, error: null };
    const hit = db.actions.find((r) => r.id === id);
    return hit ? { data: { ...hit }, error: null } : { data: null, error: new Error('nf') };
  }),
}));
jest.mock('../../../pages/api/community-ai/utils', () => ({
  requireTenantScope: jest.fn(async () => ({ tenantId: ORG, organizationId: ORG })),
  enforceActionRole: jest.fn(async () => ({ userId: 'user-1', role: 'COMPANY_ADMIN' })),
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../services/communityAiActionExecutor', () => ({ executeAction: jest.fn() }));
jest.mock('../../services/communityAiActionLogService', () => ({ logCommunityAiActionEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiNotificationService', () => ({ notifyCommunityAi: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiWebhookService', () => ({ sendCommunityAiWebhooks: jest.fn(async () => undefined) }));
jest.mock('../../services/playbooks/playbookService', () => ({ getPlaybookById: jest.fn(async () => ({ id: 'pb-1' })) }));
jest.mock('../../services/playbooks/playbookValidator', () => ({ validateActionAgainstPlaybook: jest.fn(() => ({ allowed: true })) }));
jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true })),
  contactGateAuditPayload: jest.fn(() => ({})),
}));

const ORG = '00000000-0000-4000-8000-00000000000a';

import executeRoute from '../../../pages/api/community-ai/actions/execute';
import { executeAction } from '../../services/communityAiActionExecutor';
import { getCommunityAiActionById } from '../../db/communityAiActionStore';
import { logCommunityAiActionEvent } from '../../services/communityAiActionLogService';

const logEvent = logCommunityAiActionEvent as unknown as jest.Mock;
const executeMock = executeAction as unknown as jest.Mock;

const row = (over: Row = {}): Row => ({
  id: 'act-1', tenant_id: ORG, organization_id: ORG, platform: 'linkedin', action_type: 'like',
  target_id: 'urn:li:activity:1', suggested_text: 'x', playbook_id: null, execution_mode: 'api',
  status: 'pending', requires_human_approval: false, approved_at: null, risk_level: 'low',
  idempotency_key: null, skip_reason: null, execution_result: null,
  dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null,
  dispatch_acknowledged_at: null,
  ...over,
});
const theRow = () => db.actions[0];

/** The executor's terminal persist, through the same CHECK-enforcing table. */
async function persist(id: string, patch: Row) {
  const terminal = ['executed', 'failed', 'skipped'].includes(patch.status);
  const lease = terminal ? { dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null } : {};
  return from('community_ai_actions').update({ ...patch, ...lease }).eq('id', id).select('id, status').maybeSingle();
}

async function execute(body: Row = { action_id: 'act-1', approved: true }) {
  const res: any = { statusCode: 0, body: undefined };
  res.setHeader = () => res;
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (p: any) => { res.body = p; return res; };
  await (executeRoute as any)({ method: 'POST', headers: {}, query: {}, body }, res);
  return res;
}

const refusedWrites = () => db.writes.filter((w) => w.error === '23514');

beforeEach(() => {
  jest.clearAllMocks();
  db.actions = [];
  db.writes = [];
  db.failWhen = null;
  db.failReads = false;
  db.staleFirstRead = null;
  executeMock.mockImplementation(async (action: Row) => {
    await persist(action.id, { status: 'executed', execution_result: { ok: true } });
    return { ok: true, status: 'executed', execution_mode: 'api' };
  });
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('the fake enforces the Production status CHECK', () => {
  it.each(['executing', 'dispatched', 'acknowledged', 'scheduled', 'sent_unverified', 'blocked'])(
    "a write of status '%s' is refused 23514 and changes nothing",
    async (status) => {
      db.actions = [row()];
      const { data, error } = await from('community_ai_actions').update({ status }).eq('id', 'act-1').select('id').maybeSingle();
      expect(data).toBeNull();
      expect(error).toMatchObject({ code: '23514' });
      expect(theRow().status).toBe('pending');
    },
  );

  it.each([...PROD_STATUSES])("CONTROL: a write of status '%s' is accepted", async (status) => {
    db.actions = [row()];
    const { error } = await from('community_ai_actions').update({ status }).eq('id', 'act-1').select('id').maybeSingle();
    expect(error).toBeNull();
    expect(theRow().status).toBe(status);
  });
});

describe('manual execute against the Production CHECK', () => {
  it.each(['pending', 'approved'])('an executable %s row is executed once; no write is refused', async (status) => {
    db.actions = [row({ status, approved_at: status === 'approved' ? '2026-11-01T00:00:00Z' : null })];
    const res = await execute();
    expect(refusedWrites()).toEqual([]);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ action_id: 'act-1', status: 'executed' });
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(theRow()).toMatchObject({ status: 'executed', dispatch_lease_id: null, dispatch_lease_holder_id: null });
  });

  it('every write the route makes stays inside the CHECK (the claim does not touch status)', async () => {
    db.actions = [row()];
    await execute();
    const claim = db.writes.find((w) => w.patch.dispatch_lease_holder_id === 'community_ai_manual_execute');
    expect(claim).toBeDefined();
    expect(claim!.patch).not.toHaveProperty('status');
    expect(claim!.matched).toBe(1);
    expect(db.writes.every((w) => !('status' in w.patch) || PROD_STATUSES.has(w.patch.status))).toBe(true);
  });

  it('a terminal row is not executed again (409, executor not called)', async () => {
    db.actions = [row()];
    expect((await execute()).statusCode).toBe(200);
    const again = await execute();
    expect(again.statusCode).toBe(409);
    expect(again.body).toMatchObject({ error: 'ACTION_NOT_PENDING' });
    expect(executeMock).toHaveBeenCalledTimes(1);
  });
});

describe('concurrency: exactly one run', () => {
  it('two concurrent executes of the same row: one runs, the other gets 409', async () => {
    db.actions = [row()];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    executeMock.mockImplementation(async (action: Row) => {
      await gate;
      await persist(action.id, { status: 'executed' });
      return { ok: true, status: 'executed' };
    });
    const a = execute();
    const b = execute();
    // let both reach the claim before the executor finishes
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    release();
    const both = await Promise.all([a, b]);
    const codes = both.map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 409]);
    // N-1: the loser read the row before the winner's claim, lost the CAS and
    // re-read it: it is now leased.
    expect(both.find((r) => r.statusCode === 409)!.body).toMatchObject({ error: 'ACTION_LEASED' });
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(refusedWrites()).toEqual([]);
  });

  it('a live lease held by another executor (scheduler / extension) is respected: 409, nothing runs', async () => {
    const live = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    db.actions = [row({ status: 'approved', approved_at: '2026-11-01T00:00:00Z', dispatch_lease_id: 'other', dispatch_lease_holder_id: 'community_ai_scheduler', dispatch_lease_expires_at: live })];
    const res = await execute();
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ error: 'ACTION_LEASED' });
    expect(executeMock).not.toHaveBeenCalled();
    expect(theRow()).toMatchObject({ dispatch_lease_id: 'other', status: 'approved' });
  });

  it('CONTROL: lost the claim (leased between read and claim), re-read works: 409 ACTION_LEASED', async () => {
    const live = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    db.staleFirstRead = row({ status: 'approved', approved_at: '2026-11-01T00:00:00Z' });
    db.actions = [row({ status: 'approved', approved_at: '2026-11-01T00:00:00Z', dispatch_lease_id: 'other', dispatch_lease_holder_id: 'community_ai_scheduler', dispatch_lease_expires_at: live })];
    const res = await execute();
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ error: 'ACTION_LEASED' });
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('lost the claim and the re-read FAILS: 503 ACTION_STATE_UNREADABLE (never "not pending"), nothing runs', async () => {
    const live = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    db.staleFirstRead = row({ status: 'approved', approved_at: '2026-11-01T00:00:00Z' });
    db.actions = [row({ status: 'approved', approved_at: '2026-11-01T00:00:00Z', dispatch_lease_id: 'other', dispatch_lease_holder_id: 'community_ai_scheduler', dispatch_lease_expires_at: live })];
    db.failReads = true;
    const res = await execute();
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ error: 'ACTION_STATE_UNREADABLE' });
    expect(executeMock).not.toHaveBeenCalled();
    expect(theRow()).toMatchObject({ dispatch_lease_id: 'other', status: 'approved' });
  });
});

describe('L-1: a lease that expired without a release is never re-claimed (the holder may have sent)', () => {
  const expired = () => new Date(Date.now() - 60 * 1000).toISOString();

  it('extension lease expired WITHOUT an ack on a pending browser row: 409 DISPATCH_OUTCOME_UNKNOWN, nothing runs, row untouched', async () => {
    db.actions = [row({ execution_mode: 'browser', action_type: 'dm', dispatch_lease_id: 'lease-ext', dispatch_lease_holder_id: 'ext-holder', dispatch_lease_expires_at: expired() })];
    const before = { ...theRow() };
    const res = await execute();
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ error: 'DISPATCH_OUTCOME_UNKNOWN', acknowledged: false, retryable: false });
    expect(executeMock).not.toHaveBeenCalled();
    expect(theRow()).toEqual(before);
  });

  it('acknowledged and then expired: also refused (the extension certainly received it)', async () => {
    db.actions = [row({ execution_mode: 'browser', dispatch_lease_id: 'lease-ext', dispatch_lease_holder_id: 'ext-holder', dispatch_lease_expires_at: expired(), dispatch_acknowledged_at: '2026-11-28T00:00:00Z' })];
    const res = await execute();
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ error: 'DISPATCH_OUTCOME_UNKNOWN', acknowledged: true });
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('the CAS itself refuses an expired lease (the read-side check is only for the code)', async () => {
    db.actions = [row({ dispatch_lease_id: 'old', dispatch_lease_holder_id: 'community_ai_scheduler', dispatch_lease_expires_at: expired() })];
    const { data, error } = await from('community_ai_actions')
      .update({ dispatch_lease_id: 'mine' }).eq('id', 'act-1').is('dispatch_lease_id', null).select('id').maybeSingle();
    expect(error).toBeNull();
    expect(data).toBeNull();
    expect(theRow().dispatch_lease_id).toBe('old');
  });

  it('CONTROL: a never-leased row is claimable', async () => {
    db.actions = [row({ dispatch_lease_expires_at: expired() /* stale expiry without a lease id = released */ })];
    expect((await execute()).statusCode).toBe(200);
    expect(executeMock).toHaveBeenCalledTimes(1);
  });

  it('CONTROL: a row OUR release left (browser dispatch) is claimable again', async () => {
    db.actions = [row({ execution_mode: 'browser', action_type: 'dm' })];
    executeMock.mockImplementation(async (action: Row) => {
      await persist(action.id, { status: 'pending' });
      return { ok: true, status: 'dispatched', execution_mode: 'browser' };
    });
    expect((await execute()).statusCode).toBe(200);
    expect(theRow().dispatch_lease_id).toBeNull();
    expect((await execute()).statusCode).toBe(200);
    expect(executeMock).toHaveBeenCalledTimes(2);
  });
});

describe('L-2: a deduplicated persist never leaves the row executable', () => {
  const dedup = () =>
    executeMock.mockImplementation(async () => ({
      ok: true, status: 'executed', deduplicated: true, prior_action_id: 'act-0',
    }));

  it('row quarantined skipped/OUTCOME_UNKNOWN with the prior row as evidence; a second execute does not run', async () => {
    db.actions = [row()];
    dedup();
    const res = await execute();
    expect(res.statusCode).toBe(200);
    // S-4: the answer describes THIS row (quarantined), not the prior one.
    expect(res.body).toMatchObject({ status: 'sent_unverified', deduplicated: true, prior_action_id: 'act-0', prior_status: 'executed' });
    expect(logEvent).toHaveBeenCalledWith(expect.objectContaining({ event_type: 'skipped' }));
    expect(logEvent).not.toHaveBeenCalledWith(expect.objectContaining({ event_type: 'executed' }));
    expect(theRow()).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN', dispatch_lease_id: null });
    expect(theRow().execution_result).toMatchObject({ deduplicated: true, prior_action_id: 'act-0', prior_status: 'executed' });
    expect((await execute()).statusCode).toBe(409);
    expect(executeMock).toHaveBeenCalledTimes(1);
  });

  it('quarantine write fails: our lease is kept, and even after it expires the row is refused', async () => {
    db.actions = [row()];
    dedup();
    db.failWhen = (p) => p.status === 'skipped';
    await execute();
    expect(theRow().dispatch_lease_holder_id).toBe('community_ai_manual_execute');
    theRow().dispatch_lease_expires_at = new Date(Date.now() - 1000).toISOString();
    const again = await execute();
    expect(again.statusCode).toBe(409);
    expect(again.body).toMatchObject({ error: 'DISPATCH_OUTCOME_UNKNOWN' });
    expect(executeMock).toHaveBeenCalledTimes(1);
  });
});

describe('browser dispatch hands the row to the extension', () => {
  it("'dispatched' is stored as pending and OUR lease is released (the extension offers only unleased rows)", async () => {
    db.actions = [row({ execution_mode: 'browser', action_type: 'dm' })];
    executeMock.mockImplementation(async (action: Row) => {
      await persist(action.id, { status: 'pending', command_chain: [{ action_type: 'dm' }], command_chain_index: 0 });
      return { ok: true, status: 'dispatched', execution_mode: 'browser' };
    });
    const res = await execute();
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ status: 'pending' });
    expect(theRow()).toMatchObject({ status: 'pending', dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null });
    expect(refusedWrites()).toEqual([]);
  });

  it('the release only clears OUR lease: a lease someone else took in between is kept', async () => {
    db.actions = [row({ execution_mode: 'browser', action_type: 'dm' })];
    executeMock.mockImplementation(async () => {
      Object.assign(theRow(), { dispatch_lease_id: 'ext-lease', dispatch_lease_holder_id: 'ext' });
      return { ok: true, status: 'dispatched', execution_mode: 'browser' };
    });
    await execute();
    expect(theRow()).toMatchObject({ dispatch_lease_id: 'ext-lease', dispatch_lease_holder_id: 'ext' });
  });
});

describe('lost response: never success, never retryable, never re-run', () => {
  // "After the provider call": the real executor sets send_boundary.reached
  // before the provider call (review F-7(a): a persist failure BEFORE it is a
  // provable non-send and is released instead).
  const lostPersist = () =>
    executeMock.mockImplementation(async (_a: unknown, _ok: unknown, opts: any) => {
      if (opts?.send_boundary) opts.send_boundary.reached = true;
      return { ok: false, status: 'failed', error: 'PERSIST_FAILED', response: { persist_error: 'PERSIST_FAILED' } };
    });

  it('persist failed after the provider call: 500, retryable false, row quarantined skipped/OUTCOME_UNKNOWN', async () => {
    db.actions = [row()];
    lostPersist();
    const res = await execute();
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ error: 'TERMINAL_WRITE_FAILED', retryable: false });
    expect(theRow()).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN', dispatch_lease_id: null });
    expect(theRow().status).not.toBe('failed');
    const again = await execute();
    expect(again.statusCode).toBe(409);
    expect(executeMock).toHaveBeenCalledTimes(1);
  });

  it('S-5: a throw BEFORE the send boundary: 503 retryable, our lease and key released, the row runs on retry', async () => {
    db.actions = [row()];
    executeMock.mockImplementationOnce(async () => { throw new Error('usage service down'); });
    const res = await execute({ action_id: 'act-1', approved: true, idempotency_key: 'k-1' });
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ error: 'EXECUTION_NOT_STARTED', retryable: true });
    expect(theRow()).toMatchObject({ status: 'pending', dispatch_lease_id: null, idempotency_key: null, skip_reason: null });
    const retry = await execute({ action_id: 'act-1', approved: true, idempotency_key: 'k-1' });
    expect(retry.statusCode).toBe(200);
    expect(executeMock).toHaveBeenCalledTimes(2);
  });

  it('the executor threw AFTER the send boundary: 500 EXECUTION_OUTCOME_UNKNOWN, retryable false, quarantined', async () => {
    db.actions = [row()];
    executeMock.mockImplementation(async (_a: Row, _ok: boolean, opts: Row) => {
      opts.send_boundary.reached = true;
      throw new Error('socket hang up');
    });
    const res = await execute();
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ error: 'EXECUTION_OUTCOME_UNKNOWN', retryable: false });
    expect(theRow()).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN' });
    expect((await execute()).statusCode).toBe(409);
    expect(executeMock).toHaveBeenCalledTimes(1);
  });

  it('quarantine write ALSO fails: the live lease is kept, so a second execute still does not run', async () => {
    db.actions = [row()];
    lostPersist();
    db.failWhen = (p) => p.status === 'skipped';
    const res = await execute();
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ retryable: false });
    expect(theRow().status).toBe('pending');
    expect(theRow().dispatch_lease_holder_id).toBe('community_ai_manual_execute');
    expect(Date.parse(theRow().dispatch_lease_expires_at)).toBeGreaterThan(Date.now());
    const again = await execute();
    expect(again.statusCode).toBe(409);
    expect(again.body).toMatchObject({ error: 'ACTION_LEASED' });
    // after the lease lapses the row is still refused (L-1), never re-run
    theRow().dispatch_lease_expires_at = new Date(Date.now() - 1000).toISOString();
    expect((await execute()).body).toMatchObject({ error: 'DISPATCH_OUTCOME_UNKNOWN' });
    expect(executeMock).toHaveBeenCalledTimes(1);
  });

  it('CONTROL: a confirmed executor failure (persisted failed) is not quarantined', async () => {
    db.actions = [row()];
    executeMock.mockImplementation(async (action: Row) => {
      await persist(action.id, { status: 'failed', execution_result: { ok: false } });
      return { ok: false, status: 'failed', error: 'PLATFORM_REJECTED' };
    });
    const res = await execute();
    expect(res.statusCode).toBe(400);
    expect(theRow()).toMatchObject({ status: 'failed', skip_reason: null });
  });
});

describe('S-2: the terminal write is lease-guarded', () => {
  it('the executor is handed OUR lease as its persist guard', async () => {
    db.actions = [row()];
    let seen: Row | null = null;
    executeMock.mockImplementation(async (action: Row, _ok: boolean, opts: Row) => {
      seen = { guard: opts.lease_guard, rowLease: theRow().dispatch_lease_id };
      await persist(action.id, { status: 'executed' });
      return { ok: true, status: 'executed' };
    });
    await execute();
    expect(seen).not.toBeNull();
    expect(seen!.guard).toEqual({ expectedLeaseId: seen!.rowLease, expectedHolderId: 'community_ai_manual_execute' });
  });
});

describe('S-3: our expired lease on a non-browser row leaves pending as outcome-unknown', () => {
  const expired = () => new Date(Date.now() - 60 * 1000).toISOString();

  it('api row with OUR expired lease: quarantined skipped/OUTCOME_UNKNOWN (CAS on that lease id), 409, nothing runs', async () => {
    db.actions = [row({ dispatch_lease_id: 'ours-old', dispatch_lease_holder_id: 'community_ai_manual_execute', dispatch_lease_expires_at: expired() })];
    const res = await execute();
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ error: 'DISPATCH_OUTCOME_UNKNOWN', quarantined: true, retryable: false });
    expect(theRow()).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN', dispatch_lease_id: null });
    const q = db.writes.find((w) => w.patch.skip_reason === 'OUTCOME_UNKNOWN')!;
    expect(q.eqs).toMatchObject({ id: 'act-1', organization_id: ORG, dispatch_lease_id: 'ours-old' });
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('CONTROL: a browser row with our expired lease is left for the reaper', async () => {
    db.actions = [row({ execution_mode: 'browser', dispatch_lease_id: 'ours-old', dispatch_lease_holder_id: 'community_ai_manual_execute', dispatch_lease_expires_at: expired() })];
    const res = await execute();
    expect(res.body).toMatchObject({ error: 'DISPATCH_OUTCOME_UNKNOWN', quarantined: false });
    expect(theRow()).toMatchObject({ status: 'pending', dispatch_lease_id: 'ours-old' });
  });

  it("CONTROL: another holder's expired lease on an api row is not touched", async () => {
    db.actions = [row({ dispatch_lease_id: 'sched', dispatch_lease_holder_id: 'community_ai_scheduler', dispatch_lease_expires_at: expired() })];
    const res = await execute();
    expect(res.body).toMatchObject({ error: 'DISPATCH_OUTCOME_UNKNOWN', quarantined: false });
    expect(theRow()).toMatchObject({ status: 'pending', dispatch_lease_id: 'sched' });
  });
});

describe('S-6 / N-2 / N-3: idempotency and tenant scoping', () => {
  it('pre-check replay: a prior row with the key answers idempotently, presented status, nothing runs', async () => {
    db.actions = [row(), row({ id: 'act-0', status: 'skipped', skip_reason: 'SENT_UNVERIFIED', idempotency_key: 'k-9' })];
    const res = await execute({ action_id: 'act-1', approved: true, idempotency_key: 'k-9' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ action_id: 'act-0', idempotent: true, status: 'sent_unverified' });
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('keyed claim collision (23505): the prior row answers, presented status, nothing runs', async () => {
    db.actions = [row()];
    // A concurrent request stamps the same key on another row between our
    // pre-check and our claim.
    (getCommunityAiActionById as jest.Mock).mockImplementationOnce(async (id: string) => {
      const hit = db.actions.find((r) => r.id === id)!;
      const snapshot = { ...hit };
      db.actions.push(row({ id: 'act-0', status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN', idempotency_key: 'k-7' }));
      return { data: snapshot, error: null };
    });
    const res = await execute({ action_id: 'act-1', approved: true, idempotency_key: 'k-7' });
    expect(db.writes.some((w) => w.error === '23505')).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ action_id: 'act-0', idempotent: true, status: 'sent_unverified' });
    expect(executeMock).not.toHaveBeenCalled();
    expect(theRow()).toMatchObject({ status: 'pending', dispatch_lease_id: null, idempotency_key: null });
  });

  it('CONTROL: a key nobody holds is stamped by the claim and the row runs', async () => {
    db.actions = [row()];
    const res = await execute({ action_id: 'act-1', approved: true, idempotency_key: 'k-new' });
    expect(res.statusCode).toBe(200);
    expect(theRow().idempotency_key).toBe('k-new');
    expect(executeMock).toHaveBeenCalledTimes(1);
  });

  it('N-2: claim, release and quarantine writes are all scoped to the organization', async () => {
    db.actions = [row({ execution_mode: 'browser', action_type: 'dm' })];
    executeMock.mockImplementation(async (action: Row) => {
      await persist(action.id, { status: 'pending' });
      return { ok: true, status: 'dispatched', execution_mode: 'browser' };
    });
    await execute();
    const leaseWrites = db.writes.filter((w) => 'dispatch_lease_id' in w.patch);
    expect(leaseWrites.length).toBeGreaterThanOrEqual(2);
    for (const w of leaseWrites) expect(w.eqs.organization_id).toBe(ORG);
  });
});
