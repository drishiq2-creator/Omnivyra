/**
 * Workstream B - SESSION-STORE-ACTIVATION prerequisite 2: RpaTask.provider_account_id is resolved SERVER-SIDE and
 * carried through the in-process task queue and the durable retry queue (rpa_retry_queue.provider_account_id,
 * 20270314000001). Real rpaWorkerService + rpaRetryQueue + rpaTaskQueue + rpaProviderAccountResolver + the binding port,
 * over an in-memory table double whose eq/is/lte/lt filters APPLY and the claim-queue RPC double (helpers/
 * rpaClaimQueueDouble, which mirrors the SQL). The runner is a mock that records the task it is handed.
 *
 * Every assertion that an account is used is paired with a control (no binding / another user / a changed binding)
 * that must NOT use it. Synthetic ids only.
 */
import { createRpaClaimRpc, orFilter } from '../helpers/rpaClaimQueueDouble';

type Row = Record<string, any>;
const tables: Record<string, Row[]> = {};
const fail: { table: string | null } = { table: null };

function makeQuery(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let countMode = false;
  let single = false;
  const run = () => {
    if (fail.table === table) return { data: null, error: { message: 'synthetic read failure' } };
    const matched = (tables[table] || []).filter((r) => filters.every((f) => f(r)));
    if (countMode) return { data: null, count: matched.length, error: null };
    if (single) return { data: matched[0] ? { ...matched[0] } : null, error: null };
    return { data: matched.map((r) => ({ ...r })), error: null, status: 200 };
  };
  const q: any = {
    select: (_c?: string, opts?: { count?: string }) => { if (opts?.count) countMode = true; return q; },
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
    is: (k: string, v: unknown) => { filters.push((r) => (r[k] ?? null) === v); return q; },
    lte: (k: string, v: string) => { filters.push((r) => String(r[k]) <= v); return q; },
    lt: (k: string, v: number) => { filters.push((r) => Number(r[k]) < v); return q; },
    or: (expr: string) => { filters.push(orFilter(expr)); return q; },
    order: () => q,
    limit: () => q,
    maybeSingle: () => { single = true; return Promise.resolve(run()); },
    then: (res: any, rej: any) => Promise.resolve(run()).then(res, rej),
  };
  return q;
}

const queueRpc = createRpaClaimRpc(() => tables.rpa_retry_queue);
jest.mock('../../db/supabaseClient', () => ({
  supabase: { from: jest.fn((t: string) => makeQuery(t)), rpc: jest.fn((fn: string, args: any) => queueRpc.rpc(fn, args)) },
}));
const policy = { execution_enabled: true, auto_rules_enabled: true, require_human_approval: false };
jest.mock('../../services/communityAiPlatformPolicyService', () =>
  jest.requireActual('../helpers/communityAiPolicyMock').policyServiceMock(() => policy));
jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true })),
}));
jest.mock('../../services/rpaWorker/rpaEnv', () => ({
  rpaEnvReady: jest.fn(async () => ({ ok: true })),
  assertRpaEnvReady: jest.fn(async () => undefined),
  isProbeFailure: jest.fn((r: any) => r?.ok === false),
  getRpaEnvProbeDiagnostics: jest.fn(() => ({ failure_streak: 0, next_probe_in_s: 0 })),
}));
jest.mock('../../services/rpaWorker/rpaQueueState', () => ({
  admitRpaTask: jest.fn(async () => ({ admit: true, defer: false, status: 'READY', reason: null })),
  observeAllActiveOrgs: jest.fn(async () => undefined),
}));
jest.mock('../../services/rpaWorker/rpaPlatformScripts', () => ({
  buildScript: jest.fn(() => ({ targetUrl: 'https://www.example.invalid/post/1', steps: [] })),
}));
jest.mock('../../services/rpaWorker/rpaPlaywrightRunner', () => ({
  runRpaScript: jest.fn(async () => ({ success: true })),
}));
jest.mock('../../queue/bullmqClient', () => ({ withHeavyJobSlot: jest.fn((fn: () => unknown) => fn()) }));

import { executeRpaTask, rpaSchedulerHooks, type RpaTask } from '../../services/rpaWorker/rpaWorkerService';
import { runRpaScript } from '../../services/rpaWorker/rpaPlaywrightRunner';

const ORG = '00000000-0000-4000-8000-0000000000b1';
const OTHER_ORG = '00000000-0000-4000-8000-0000000000b2';
const USER = '00000000-0000-4000-8000-00000000c0c1';
const USER2 = '00000000-0000-4000-8000-00000000c0c2';
const ACT = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const MEMBER = 'ACoAAApropagation0001';

const task = (n: number, over: Partial<RpaTask> = {}): RpaTask => ({
  tenant_id: ORG, organization_id: ORG, platform: 'twitter', action_type: 'like',
  target_url: 'https://www.example.invalid/post/1', text: null, action_id: ACT(n), ...over,
});
const action = (n: number, over: Row = {}): Row => ({
  id: ACT(n), organization_id: ORG, acting_user_id: USER, status: 'approved', approved_at: '2026-11-01T00:00:00Z',
  platform: 'twitter', action_type: 'like', target_id: 'https://www.example.invalid/post/1', ...over,
});
const session = (over: Row = {}): Row => ({
  organization_id: ORG, platform: 'twitter', provider_account_id: 'acct-server-1', session_state: 'active', bound_by_user_id: USER, ...over,
});
const handedAccounts = () => (runRpaScript as jest.Mock).mock.calls.map((c) => (c[0] as RpaTask).provider_account_id);

const saved: Record<string, string | undefined> = {};
beforeAll(() => { saved.R = process.env.OMNIVYRA_BROWSER_RUNTIME; saved.V = process.env.VERCEL; });
afterAll(() => {
  if (saved.R === undefined) delete process.env.OMNIVYRA_BROWSER_RUNTIME; else process.env.OMNIVYRA_BROWSER_RUNTIME = saved.R;
  if (saved.V === undefined) delete process.env.VERCEL; else process.env.VERCEL = saved.V;
});
const asWorker = () => { process.env.OMNIVYRA_BROWSER_RUNTIME = 'worker'; delete process.env.VERCEL; };
const asWeb = () => { delete process.env.OMNIVYRA_BROWSER_RUNTIME; delete process.env.VERCEL; };

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k];
  tables.rpa_retry_queue = [];
  tables.community_ai_actions = [];
  tables.rpa_sessions = [];
  tables.salesnav_member_bindings = [];
  fail.table = null;
  queueRpc.calls.length = 0;
  (runRpaScript as jest.Mock).mockReset().mockImplementation(async () => ({ success: true }));
  const { supabase: sb } = jest.requireMock('../../db/supabaseClient');
  (sb.rpc as jest.Mock).mockImplementation((fn: string, args: any) => queueRpc.rpc(fn, args));
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('direct path (browser worker): the account is the server\'s, carried to the runner and onto the durable row', () => {
  it('the acting user\'s own binding -> the runner gets that account; the durable row stores it', async () => {
    asWorker();
    tables.community_ai_actions = [action(1)];
    tables.rpa_sessions = [session()];
    expect((await executeRpaTask(task(1))).success).toBe(true);
    expect(handedAccounts()).toEqual(['acct-server-1']);
    expect(queueRpc.calls.find((c) => c.fn === 'rpa_retry_queue_accept')!.args.p_provider_account_id).toBe('acct-server-1');
    expect(tables.rpa_retry_queue[0].provider_account_id).toBe('acct-server-1');
  });
  it('a caller-supplied provider_account_id is IGNORED (never trusted): the server value replaces it', async () => {
    asWorker();
    tables.community_ai_actions = [action(2)];
    tables.rpa_sessions = [session()];
    await executeRpaTask(task(2, { provider_account_id: 'acct-from-caller' }));
    expect(handedAccounts()).toEqual(['acct-server-1']);
  });
  it('CONTROL: no binding for the acting user (another user\'s binding, a revoked one, another org\'s) -> unbound (null)', async () => {
    asWorker();
    tables.community_ai_actions = [action(3)];
    tables.rpa_sessions = [
      session({ bound_by_user_id: USER2, provider_account_id: 'acct-of-user2' }),
      session({ session_state: 'revoked', provider_account_id: 'acct-revoked' }),
      session({ organization_id: OTHER_ORG, provider_account_id: 'acct-other-org' }),
    ];
    await executeRpaTask(task(3, { provider_account_id: 'acct-from-caller' }));
    expect(handedAccounts()).toEqual([null]);
    expect(tables.rpa_retry_queue[0].provider_account_id).toBeNull();
  });
  it('two non-revoked accounts for the acting user -> ambiguous, never guessed (unbound)', async () => {
    asWorker();
    tables.community_ai_actions = [action(4)];
    tables.rpa_sessions = [session(), session({ provider_account_id: 'acct-server-2' })];
    await executeRpaTask(task(4));
    expect(handedAccounts()).toEqual([null]);
  });
  it('the acting user comes from the action of RECORD in the same organization (another org\'s row names nobody)', async () => {
    asWorker();
    tables.community_ai_actions = [action(5, { organization_id: OTHER_ORG })];
    tables.rpa_sessions = [session()];
    await executeRpaTask(task(5));
    expect(handedAccounts()).toEqual([null]);
  });
  it('LinkedIn: the user\'s bound member through THE binding port is the account', async () => {
    asWorker();
    // W4 (integration): a LinkedIn task must name a target on E's navigation allow-list (validateTask refuses others)
    const LI_POST = 'https://www.linkedin.com/feed/update/urn:li:activity:1';
    tables.community_ai_actions = [action(6, { platform: 'linkedin', target_id: LI_POST })];
    tables.salesnav_member_bindings = [{ organization_id: ORG, user_id: USER, transport: 'extension', member_id: MEMBER }];
    await executeRpaTask(task(6, { platform: 'linkedin', target_url: LI_POST }));
    expect(handedAccounts()).toEqual([MEMBER]);
  });
  it('an unreadable binding refuses BEFORE any durable row (not attempted); control: readable -> executed', async () => {
    asWorker();
    tables.community_ai_actions = [action(7)];
    tables.rpa_sessions = [session()];
    fail.table = 'rpa_sessions';
    expect(await executeRpaTask(task(7))).toEqual({ success: false, not_attempted: true, error: 'RPA_SESSION_ACCOUNT_UNREADABLE' });
    expect(tables.rpa_retry_queue).toEqual([]);
    expect(runRpaScript).not.toHaveBeenCalled();
    fail.table = null;
    expect((await executeRpaTask(task(7))).success).toBe(true);
  });
});

describe('queued path (web) -> durable row -> worker flush: the SAME account reaches the runner', () => {
  it('the web process queues the server account; the flush hands it to the runner', async () => {
    asWeb();
    tables.community_ai_actions = [action(11)];
    tables.rpa_sessions = [session()];
    expect((await executeRpaTask(task(11))).queued_for_worker).toBe(true);
    expect(tables.rpa_retry_queue[0].provider_account_id).toBe('acct-server-1');
    asWorker();
    const out = await rpaSchedulerHooks.flushRetries();
    expect(out.succeeded).toBe(1);
    expect(handedAccounts()).toEqual(['acct-server-1']);
  });
  it('the binding moved to another account since the accept -> TERMINAL RPA_SESSION_ACCOUNT_CHANGED, the runner never called', async () => {
    asWeb();
    tables.community_ai_actions = [action(12)];
    tables.rpa_sessions = [session()];
    await executeRpaTask(task(12));
    tables.rpa_sessions = [session({ provider_account_id: 'acct-server-NEW' })];
    asWorker();
    const out = await rpaSchedulerHooks.flushRetries();
    expect(out.failed).toBe(1);
    expect(runRpaScript).not.toHaveBeenCalled();
    expect(tables.rpa_retry_queue[0]).toMatchObject({ last_error: 'RPA_SESSION_ACCOUNT_CHANGED', attempts: 5 });
  });
  it('a legacy row with no stored account takes the current server resolution', async () => {
    asWorker();
    tables.community_ai_actions = [action(13)];
    tables.rpa_sessions = [session()];
    tables.rpa_retry_queue = [{
      id: 'q-legacy', action_id: ACT(13), organization_id: ORG, platform: 'twitter', action_type: 'like',
      target_url: 'https://www.example.invalid/post/1', text: null, attempts: 1, max_attempts: 5, last_error: null,
      next_retry_at: new Date(Date.now() - 60_000).toISOString(), claim_token: null, claimed_by: null, claimed_at: null,
      claim_expires_at: null, completed_at: null, release_count: 0, provider_account_id: null,
    }];
    expect((await rpaSchedulerHooks.flushRetries()).succeeded).toBe(1);
    expect(handedAccounts()).toEqual(['acct-server-1']);
  });
});
