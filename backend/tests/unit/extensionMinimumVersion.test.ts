/**
 * Agent E task 3 - minimum extension version, server half (backend/services/extensionVersionPolicy.ts).
 *   - ONE parser / comparison for X-Omnivyra-Extension-Version (Sales Navigator bodies may carry extension_version);
 *     a missing version = a released (old) build;
 *   - enforcement is OFF by default (each surface's switch is enabled only by the exact string 'true'), so released
 *     builds keep working the moment this deploys - proven with the REAL env read;
 *   - Sales Navigator: ON refuses a lease-managed operation (claim / renew; /next, /pages of a lease-managed run) from a
 *     build below 1.0.1 with 409 EXTENSION_UPGRADE_REQUIRED before anything is reserved, read or ingested; a LEGACY
 *     (generation 0) run and the stop calls are never refused by version;
 *   - /api/extension/commands: ON hands WRITE commands only to builds >= 1.5.3; a refused row stays UNCLAIMED.
 * Every refusal is paired with an accepted control.
 */
type Row = Record<string, any>;

const ORG = 'org-ver';
const USER = 'user-ver';
// -- /api/extension/commands doubles (filter-applying; the claim is a CAS over the filters) ------------------------
const cmdDb: { actions: Row[] } = { actions: [] };
function actionsQuery() {
  const filters: Array<(r: Row) => boolean> = [];
  let patch: Row | null = null;
  let limit = Infinity;
  const q: any = {
    select: () => q,
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
    is: (k: string, v: unknown) => { filters.push((r) => (r[k] ?? null) === v); return q; },
    order: () => q,
    limit: (n: number) => { limit = n; return q; },
    update: (p: Row) => { patch = p; return q; },
    maybeSingle: async () => {
      const hit = cmdDb.actions.find((r) => filters.every((f) => f(r)));
      if (hit && patch) Object.assign(hit, patch);
      return { data: hit ? { id: hit.id } : null, error: null };
    },
    then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
      Promise.resolve({ data: cmdDb.actions.filter((r) => filters.every((f) => f(r))).slice(0, limit).map((r) => ({ ...r })), error: null }).then(ok, ko),
  };
  return q;
}
const policyQuery = () => {
  const q: any = { select: () => q, order: () => q, limit: async () => ({ data: [{ execution_enabled: true, auto_rules_enabled: true, require_human_approval: false, updated_at: '2026-11-01T00:00:00Z', updated_by: null }], error: null }) };
  return q;
};
const heartbeatQuery = () => { const q: any = { update: () => q, eq: () => q, is: () => q, select: () => q, limit: async () => ({ data: [{ id: 's' }], error: null }), insert: async () => ({ error: null }) }; return q; };
const from = (t: string) => (t === 'community_ai_actions' ? actionsQuery() : t === 'community_ai_platform_policy' ? policyQuery() : heartbeatQuery());

jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true, reason: 'not_suppressed', checked: 1 })),
  contactGateAuditPayload: jest.fn(() => ({})),
}));
jest.mock('@/backend/db/supabaseClient', () => ({ supabase: { from: (t: string) => from(t) } }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => from(t) } }));
jest.mock('@/backend/middleware/extensionAuthMiddleware', () => ({
  requireExtensionAuth: async () => ({ session: { userId: 'user-ver', orgId: 'org-ver', hmacNonce: 'nonce', product: 'linkedin_engagement' } }),
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('@/backend/services/engagementCapabilityMap', () => ({
  CAPABILITY_MAP_VERSION: 'cap-test', resolveEngagementCapability: () => ({ status: 'api_verified' }),
}));
jest.mock('@/backend/services/extensionReliabilityService', () => ({ isCurrentlyDisabled: () => false }));
jest.mock('@/backend/services/extensionCommandSchema', () => ({
  COMMAND_SCHEMA_VERSION: 'schema-test', validateCommandPayload: (_p: string, _a: string, payload: Row) => ({ ok: true, payload }),
}));
jest.mock('@/backend/services/communityAiExecutionResultService', () => ({
  recordExecutionMetric: async () => undefined, persistExecutionResult: async () => ({ ok: true }),
}));
jest.mock('@/backend/services/rpaWorker/rpaAccountTier', () => ({ resolveAccountTier: async () => 'business' }));
jest.mock('@/backend/services/usageEnforcementService', () => ({ checkUsageBeforeExecution: async () => ({ allowed: true }) }));
// ENTITLEMENT (Agent C 2026-11-29): the executor / hand-out now decide through entitlementDecision; plan entitlement is
// not under test here - the allow-all double is the successor of the checkUsageBeforeExecution: allowed mock above.
jest.mock('../../services/entitlement/entitlementDecision', () => require('../helpers/entitlementDoubles').allowAllEntitlementModule());

import commandsRoute from '../../../pages/api/extension/commands';
import { __resetCommunityAiPlatformPolicyCacheForTests } from '../../services/communityAiPlatformPolicyService';
import {
  compareExtensionVersions, engagementWriteMinimumVersionPolicy, meetsMinimumVersion, parseExtensionVersion,
  readExtensionVersion, salesNavMinimumVersionPolicy,
} from '../../services/extensionVersionPolicy';
import { leaseHandler, nextHandler, pagesHandler, pauseHandler, type SalesNavExtensionDeps } from '../../apiHandlers/salesNav/extensionRoutes';
import { handoffRunLease } from '../../services/salesNav/runLease';
import { bindSalesNavMember, startSalesNavRun } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { TPIG_PASS_THROUGH } from '../helpers/tpigPassThrough';

const ENV_KEYS = ['SALESNAV_EXTENSION_MIN_VERSION_ENFORCED', 'SALESNAV_EXTENSION_MIN_VERSION',
  'ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION_ENFORCED', 'ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION'];
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe('the one parser and comparison', () => {
  it.each([['1.0.1', [1, 0, 1]], ['1.5.3', [1, 5, 3]], [' 2.0 ', [2, 0]], ['1.2.3.4', [1, 2, 3, 4]], ['0', [0]]])('parses %p', (v, out) => {
    expect(parseExtensionVersion(v)).toEqual(out);
  });
  it.each([[''], ['1.0.01'], ['1..0'], ['1.0.0.0.0'], ['v1.0.1'], ['1.0.1-beta'], ['70000.0'], [null], [101]])('refuses %p', (v) => {
    expect(parseExtensionVersion(v)).toBeNull();
  });
  it('compares numerically, missing parts are 0', () => {
    const c = (a: string, b: string) => compareExtensionVersions(parseExtensionVersion(a)!, parseExtensionVersion(b)!);
    expect(c('1.10.0', '1.9.9')).toBe(1);
    expect(c('1.0', '1.0.0')).toBe(0);
    expect(c('1.5.2', '1.5.3')).toBe(-1);
  });
  it('header first, then the signed body\'s extension_version; malformed = not stated', () => {
    expect(readExtensionVersion({ headers: { 'x-omnivyra-extension-version': '1.0.2' }, body: { extension_version: '0.9' } })).toEqual([1, 0, 2]);
    expect(readExtensionVersion({ headers: { 'x-omnivyra-extension-version': 'junk' }, body: { extension_version: '1.0.1' } })).toEqual([1, 0, 1]);
    expect(readExtensionVersion({ headers: {} })).toBeNull();
  });
});

describe('enforcement is OFF by default (the REAL env read): released builds keep working', () => {
  it.each([[undefined], ['false'], ['TRUE'], ['1'], [' true']])('switch %p -> off; a missing version is allowed', (v) => {
    if (v !== undefined) { process.env.SALESNAV_EXTENSION_MIN_VERSION_ENFORCED = v; process.env.ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION_ENFORCED = v; }
    expect(meetsMinimumVersion(salesNavMinimumVersionPolicy(), null)).toEqual({ allowed: true });
    expect(meetsMinimumVersion(engagementWriteMinimumVersionPolicy(), null)).toEqual({ allowed: true });
  });
  it('control: exactly "true" enforces the documented defaults 1.0.1 / 1.5.3; a junk threshold falls back to the default', () => {
    process.env.SALESNAV_EXTENSION_MIN_VERSION_ENFORCED = 'true';
    process.env.ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION_ENFORCED = 'true';
    process.env.ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION = 'latest';
    expect(meetsMinimumVersion(salesNavMinimumVersionPolicy(), null)).toEqual({ allowed: false, reason: 'version_missing', minimumVersion: '1.0.1' });
    expect(meetsMinimumVersion(salesNavMinimumVersionPolicy(), [1, 0, 0])).toMatchObject({ allowed: false, reason: 'version_below_minimum' });
    expect(meetsMinimumVersion(salesNavMinimumVersionPolicy(), [1, 0, 1])).toEqual({ allowed: true });
    expect(meetsMinimumVersion(engagementWriteMinimumVersionPolicy(), [1, 5, 2])).toMatchObject({ allowed: false, minimumVersion: '1.5.3' });
    expect(meetsMinimumVersion(engagementWriteMinimumVersionPolicy(), [1, 5, 3])).toEqual({ allowed: true });
  });
});

// -- Sales Navigator: lease-managed operations ---------------------------------------------------------------------
const M1 = 'ACoAAAversionMem0001';
const URN = `urn:li:fsd_profile:${M1}`;
const LIST = 'https://www.linkedin.com/sales/lists/people/9090';
const NOW = new Date('2026-11-28T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const ON = salesNavMinimumVersionPolicy({ SALESNAV_EXTENSION_MIN_VERSION_ENFORCED: 'true' });

function call(body: unknown, query: Record<string, string>, version?: string) {
  const res: any = { _status: 0, _json: undefined };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._json = b; return res; };
  res.setHeader = () => undefined;
  return { req: { method: 'POST', query, body, headers: version ? { 'x-omnivyra-extension-version': version } : {} } as any, res };
}
async function snWorld(policy = ON) {
  const db = fakeDb();
  const quota = jest.fn(async (_fn: string, a: any) => ({ data: [{ granted: Math.min(a.p_count, 25), consumed: 1, remaining: 100 }], error: null, status: 200 }));
  const rpc = leaseRpc(db, quota as never, () => NOW);
  const store = { table: db.table, rpc: rpc as never, now: () => NOW };
  await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
  const r = await startSalesNavRun(ctx, { transport: 'extension', url: LIST }, { table: db.table, now: () => NOW });
  if (!('runId' in r)) throw new Error('no run');
  const ingest = jest.fn(async () => ({ outcomes: [] }));
  const deps: SalesNavExtensionDeps = {
    auth: async () => ({ session: { userId: USER, orgId: ORG, expiresAt: 9e12, hmacNonce: 'n', product: 'salesnav' } }),
    legalCleared: () => true, gate: async () => ({ allowed: true, reason: 'cleared' }), governance: TPIG_PASS_THROUGH as never, store, now: () => NOW,
    secretFor: () => 'test-only-secret', ingest: ingest as never, screen: (async ({ records }: any) => ({ toIngest: records, skippedDuplicates: 0, heldForReview: 0, probeUnknown: 0 })) as never,
    heartbeat: async () => undefined, minVersion: policy,
  };
  return { db, quota, ingest, deps, runId: r.runId, run: () => db.t.salesnav_extraction_runs[0] };
}
const INST = 'inst-version-0001';
const claimWith = async (w: Awaited<ReturnType<typeof snWorld>>, version?: string, body: Record<string, unknown> = {}) => {
  const c = call({ action: 'claim', leaseInstance: INST, ...body }, { id: w.runId }, version);
  await leaseHandler(c.req, c.res, w.deps);
  return c.res;
};

describe('Sales Navigator: lease-managed operations need the minimum build (enforcement ON in the test only)', () => {
  it('claim from 1.0.0 or with no version -> 409 EXTENSION_UPGRADE_REQUIRED, no lease taken; control: 1.0.1 claims', async () => {
    const w = await snWorld();
    expect((await claimWith(w, '1.0.0'))._json).toEqual({ error: 'EXTENSION_UPGRADE_REQUIRED', reason: 'version_below_minimum', minimumVersion: '1.0.1' });
    expect((await claimWith(w))._status).toBe(409);
    expect(w.run()).toMatchObject({ lease_generation: 0, lease_owner: null });
    const ok = await claimWith(w, '1.0.1');
    expect(ok._json).toMatchObject({ outcome: 'claimed', leaseGeneration: 1 });
  });
  it('the signed body\'s extension_version counts when the header is absent', async () => {
    const w = await snWorld();
    expect((await claimWith(w, undefined, { extension_version: '1.0.1' }))._json).toMatchObject({ outcome: 'claimed' });
  });
  it('/next and /pages of a LEASE-MANAGED run from an old build: 409 before any quota or ingest', async () => {
    const w = await snWorld();
    expect((await claimWith(w, '1.0.1'))._status).toBe(200);
    const gen = w.run().lease_generation;
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, leaseGeneration: gen, leaseInstance: INST }, { id: w.runId }, '1.0.0');
    await nextHandler(n.req, n.res, w.deps);
    expect(n.res._status).toBe(409);
    expect(n.res._json.error).toBe('EXTENSION_UPGRADE_REQUIRED');
    expect(w.quota).not.toHaveBeenCalled();
    const p = call({ pageIndex: 0, finalUrl: LIST, outcome: 'ok', leads: [{ lead_key: 'k1' }], reader_version: 'snr-1', attestedMemberId: URN, leaseGeneration: gen, leaseInstance: INST }, { id: w.runId });
    await pagesHandler(p.req, p.res, w.deps);
    expect(p.res._json.error).toBe('EXTENSION_UPGRADE_REQUIRED');
    expect(w.ingest).not.toHaveBeenCalled();
    // CONTROL: the same /next from 1.0.1 reads
    const ok = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, leaseGeneration: gen, leaseInstance: INST }, { id: w.runId }, '1.0.1');
    await nextHandler(ok.req, ok.res, w.deps);
    expect(ok.res._json.command).toBe('read');
  });
  it('a LEGACY run (generation 0) is unaffected: /next from a build with no version still reads', async () => {
    const w = await snWorld();
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN }, { id: w.runId });
    await nextHandler(n.req, n.res, w.deps);
    expect(n.res._json.command).toBe('read');
    expect(w.run().lease_generation).toBe(0);
  });
  it('a STOP call (/pause) is never refused by version, even on a lease-managed run', async () => {
    const w = await snWorld();
    await claimWith(w, '1.0.1');
    const gen = w.run().lease_generation;
    const p = call({ status: 'auth_expired', code: 'logged_out', leaseGeneration: gen, leaseInstance: INST }, { id: w.runId }, '0.9.0');
    await pauseHandler(p.req, p.res, w.deps);
    expect(p.res._json).toEqual({ paused: true });
  });
  it('enforcement OFF (the default policy, env unset): an old build claims as today', async () => {
    const w = await snWorld(salesNavMinimumVersionPolicy());
    expect((await claimWith(w, '0.1.0'))._json).toMatchObject({ outcome: 'claimed' });
  });
  it('a run whose engine the Control Plane SELECTED (lease-managed, no holder yet) is refused to an old build', async () => {
    const w = await snWorld();
    await handoffRunLease(ctx, w.runId, { expectedGeneration: 0, fromOwner: null, toEngine: 'extension', toOwner: null }, w.deps.store!);
    const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN }, { id: w.runId });
    await nextHandler(n.req, n.res, w.deps);
    expect(n.res._json.error).toBe('EXTENSION_UPGRADE_REQUIRED');
  });
  it('fifth review F4: a same-company NON-OWNER gets the same answer with enforcement ON as OFF (no lease-managed oracle)', async () => {
    const asOther = async (policy: MinimumVersionPolicyLike) => {
      const w = await snWorld(policy);
      await claimWith(w, '1.0.1');                                     // the owner holds the lease: lease-managed
      expect(w.run().lease_generation).toBeGreaterThan(0);             // the scenario EXISTS before its refusal
      const other = { organizationId: ORG, initiatedBy: 'user-ver-other' };
      await bindSalesNavMember(other, 'extension', 'ACoAAAversionMem0002', { table: w.db.table });
      const deps: SalesNavExtensionDeps = { ...w.deps, auth: async () => ({ session: { userId: 'user-ver-other', orgId: ORG, expiresAt: 9e12, hmacNonce: 'n', product: 'salesnav' } }) };
      const n = call({ attestation: { source: 'linkedin_tab', observedAgeMs: 0 }, attestedMemberId: URN, leaseGeneration: 1, leaseInstance: 'inst-other-0001' }, { id: w.runId }, '1.0.0');
      await nextHandler(n.req, n.res, deps);
      const p = call({ pageIndex: 0, finalUrl: LIST, outcome: 'ok', leads: [{ lead_key: 'k1' }], reader_version: 'snr-1', attestedMemberId: URN, leaseGeneration: 1, leaseInstance: 'inst-other-0001' }, { id: w.runId }, '1.0.0');
      await pagesHandler(p.req, p.res, deps);
      expect(w.quota).not.toHaveBeenCalled();
      expect(w.ingest).not.toHaveBeenCalled();
      return { next: [n.res._status, n.res._json], pages: [p.res._status, p.res._json] };
    };
    const on = await asOther(ON);
    const off = await asOther(salesNavMinimumVersionPolicy());
    expect(on.next[1]?.error).not.toBe('EXTENSION_UPGRADE_REQUIRED');
    expect(on.pages[1]?.error).not.toBe('EXTENSION_UPGRADE_REQUIRED');
    expect(on).toEqual(off);
  });
});
type MinimumVersionPolicyLike = ReturnType<typeof salesNavMinimumVersionPolicy>;

// -- /api/extension/commands: write commands only to >= 1.5.3 -------------------------------------------------------
const reply = (over: Row = {}): Row => ({
  id: 'reply-1', organization_id: ORG, status: 'pending', execution_mode: 'browser', platform: 'linkedin',
  action_type: 'reply', target_id: 'comment-1', suggested_text: 'Thanks!', created_at: '2026-11-03T10:00:00Z',
  dispatch_lease_id: null, dispatch_lease_expires_at: null, execution_correlation_id: 'corr-1',
  command_chain: null, command_chain_index: 0, approved_at: '2026-11-03T09:59:00Z', ...over,
});
async function poll(version?: string): Promise<string[]> {
  const res: any = { statusCode: 0, body: undefined };
  res.setHeader = () => res;
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (p: any) => { res.body = p; return res; };
  const headers: Record<string, string> = { 'x-omnivyra-capability-version': 'cap-test' };
  if (version) headers['x-omnivyra-extension-version'] = version;
  await (commandsRoute as any)({ method: 'GET', headers, query: {}, body: {} }, res);
  return (res.body?.commands ?? []).map((c: Row) => c.id);
}
const claimed = (id: string) => cmdDb.actions.find((r) => r.id === id)?.dispatch_lease_id != null;

describe('/api/extension/commands: WRITE commands only to engagement builds >= 1.5.3 (when enforced)', () => {
  beforeEach(() => { __resetCommunityAiPlatformPolicyCacheForTests(); cmdDb.actions = [reply()]; jest.spyOn(console, 'warn').mockImplementation(() => undefined); });
  afterEach(() => jest.restoreAllMocks());
  it('OFF (env unset): a build with no version is handed the reply, as today', async () => {
    expect(await poll()).toEqual(['reply-1']);
    expect(claimed('reply-1')).toBe(true);
  });
  it.each([[undefined], ['1.5.2'], ['1.4.9']])('ON: version %p is handed NO write; the row stays unclaimed (provably unsent)', async (v) => {
    process.env.ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION_ENFORCED = 'true';
    expect(await poll(v)).toEqual([]);
    expect(claimed('reply-1')).toBe(false);
    expect(cmdDb.actions[0].status).toBe('pending');
  });
  it.each([['1.5.3'], ['1.6.0']])('ON: control - version %p is handed the reply', async (v) => {
    process.env.ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION_ENFORCED = 'true';
    expect(await poll(v)).toEqual(['reply-1']);
    expect(claimed('reply-1')).toBe(true);
  });
});
