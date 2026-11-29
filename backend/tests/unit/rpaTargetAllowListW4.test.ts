/**
 * W4 (integration, 2026-11-29): A's accepted cross-owner edits that waited on Agent E (RESULT-REPORTING 12.4).
 *   - validateTask refuses, on a platform with an identity probe (linkedin), a target off E's navigation allow-list
 *     (isAllowedRpaTarget) with RPA_TARGET_URL_NOT_ALLOWED, NOT attempted, before any queue row exists or a runner is
 *     asked. Unprobed platforms keep today's path (the runner refuses them terminal, before launch);
 *   - RpaResult carries the informational target_visited flag (the runner's results type-check against it).
 * Every refusal has a CONTROL differing in one input. Failing control: remove the validateTask check -> the refused
 * rows below get a queue row / reach the runner and the first two tests fail.
 */
import fs from 'fs';
import path from 'path';
import { orFilter, createRpaClaimRpc } from '../helpers/rpaClaimQueueDouble';

type Row = Record<string, any>;
const tables: Record<string, Row[]> = { rpa_retry_queue: [], community_ai_actions: [] };

function makeQuery(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let countMode = false;
  let single = false;
  const run = () => {
    const matched = (tables[table] || []).filter((r) => filters.every((f) => f(r)));
    if (countMode) return { data: null, count: matched.length, error: null };
    if (single) return { data: matched[0] ?? null, error: null };
    return { data: matched.map((r) => ({ ...r })), error: null };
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
  buildScript: jest.fn(() => ({ targetUrl: 'https://www.linkedin.com/feed/update/urn:1', steps: [] })),
}));
jest.mock('../../services/rpaWorker/rpaPlaywrightRunner', () => ({
  runRpaScript: jest.fn(async () => ({ success: true, platform_id: 'p-1' })),
}));
jest.mock('../../queue/bullmqClient', () => ({
  withHeavyJobSlot: jest.fn((fn: () => unknown) => fn()),
}));

import { executeRpaTask, type RpaResult, type RpaTask } from '../../services/rpaWorker/rpaWorkerService';
import { runRpaScript } from '../../services/rpaWorker/rpaPlaywrightRunner';
import { SYNTHETIC_PAGE_CHECK_PLATFORM } from '../../services/rpaWorker/syntheticPageCheckHandler';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const ACT = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const task = (n: number, over: Partial<RpaTask> = {}): RpaTask => ({
  tenant_id: ORG, organization_id: ORG, platform: 'linkedin', action_type: 'like',
  target_url: 'https://www.linkedin.com/feed/update/urn:li:activity:1', text: null, action_id: ACT(n), ...over,
});

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ['OMNIVYRA_BROWSER_RUNTIME', 'VERCEL']) saved[k] = process.env[k];
  delete process.env.OMNIVYRA_BROWSER_RUNTIME; process.env.VERCEL = '1';   // a web process: accepted -> queued
  tables.rpa_retry_queue = []; tables.community_ai_actions = [];
  (runRpaScript as jest.Mock).mockClear();
});
afterEach(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

describe('W4: validateTask target allow-list (E navigationPolicy)', () => {
  it.each([
    ['a LinkedIn profile (profiles refused)', 'linkedin', 'https://www.linkedin.com/in/someone/'],
    ['a non-LinkedIn host on linkedin', 'linkedin', 'https://evil.example.com/feed/update/1'],
    ['plain http', 'linkedin', 'http://www.linkedin.com/feed/update/urn:li:activity:1'],
    ['an internal address', 'linkedin', 'https://169.254.169.254/latest/meta-data'],
    ['LinkedIn platform spelled with case/space', ' LinkedIn ', 'https://www.linkedin.com/in/someone/'],
  ])('%s -> RPA_TARGET_URL_NOT_ALLOWED, not attempted, nothing queued or run', async (_l, platform, url) => {
    const r = await executeRpaTask(task(1, { platform, target_url: url }));
    expect(r).toEqual({ success: false, not_attempted: true, error: 'RPA_TARGET_URL_NOT_ALLOWED' });
    expect(tables.rpa_retry_queue).toHaveLength(0);
    expect(runRpaScript).not.toHaveBeenCalled();
  });

  it('CONTROL: an allowed LinkedIn post target passes validation and is queued for the worker', async () => {
    const r = await executeRpaTask(task(2));
    expect(r.error).not.toBe('RPA_TARGET_URL_NOT_ALLOWED');
    expect(r).toMatchObject({ not_attempted: true, queued_for_worker: true });
    expect(tables.rpa_retry_queue).toHaveLength(1);
  });

  it('CONTROL: a platform without an identity probe is unchanged here (the runner refuses it terminal before launch)', async () => {
    const r = await executeRpaTask(task(4, { platform: 'reddit', target_url: 'https://www.reddit.com/r/x/comments/1/' }));
    expect(r.error).not.toBe('RPA_TARGET_URL_NOT_ALLOWED');
    expect(tables.rpa_retry_queue).toHaveLength(1);
  });

  it('CONTROL: the synthetic pipeline check keeps its own loopback/data: guard (not refused by the allow-list)', async () => {
    const r = await executeRpaTask(task(3, { platform: SYNTHETIC_PAGE_CHECK_PLATFORM, target_url: 'data:text/plain,x' }));
    expect(r.error).not.toBe('RPA_TARGET_URL_NOT_ALLOWED');
  });
});

describe('W4: RpaResult.target_visited', () => {
  it('is a declared RpaResult field (the runner no longer needs a widened local type for it)', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../services/rpaWorker/rpaWorkerService.ts'), 'utf8');
    const block = src.slice(src.indexOf('export type RpaResult = {'), src.indexOf('};', src.indexOf('export type RpaResult = {')));
    expect(block).toMatch(/\n\s*target_visited\?: boolean;/);
    const r: RpaResult = { success: false, terminal: true, target_visited: false, error: 'RPA_SESSION_LOGIN_WALL' };
    expect(r.target_visited).toBe(false);
  });
});
