/**
 * Review F-3: stuck outcome-unknown rows had no resolution path and expired
 * SERVER claims on 'approved' rows were invisible.
 *   (a) resolveOutcomeUnknownAction + POST /api/super-admin/community-ai/resolve-outcome:
 *       tenant-scoped, CAS on the exact lease id (only once expired), terminal
 *       statuses only, never a send; audited; platform write authority required.
 *   (b) listExpiredServerLeases: approved rows under an expired scheduler /
 *       manual-execute claim.
 * Real service + real route over an in-memory table whose update applies
 * every filter (eq / is / in / lt / not).
 *
 * Review2 S1-10: "never sends" is asserted after EVERY test against what the
 * code under test could actually reach - global fetch, every platform
 * connector module, the executor and the RPA task runner (each replaced by a
 * recorder). The old control mocked an executor the service never imports, so
 * it could not fail; the CONTROL at the bottom proves this one can.
 */
type Row = Record<string, any>;
const db = { actions: [] as Row[], audits: [] as Row[] };
/** Review2 S1-10: every send-capable module the service could reach records here. */
const sendLog: string[] = [];
function recordSend(name: string): Promise<{ success: boolean }> {
  sendLog.push(name);
  return Promise.resolve({ success: true });
}
/** CONTROL hook: runs inside the service's own write (its reachable execution path). */
let onUpdate: (() => void) | null = null;

function actionsTable() {
  const filters: Array<(r: Row) => boolean> = [];
  let patch: Row | null = null;
  const run = () => {
    const hits = db.actions.filter((r) => filters.every((f) => f(r)));
    if (patch) for (const h of hits) Object.assign(h, patch);
    return hits.map((r) => ({ ...r }));
  };
  const q: any = {
    select: () => q,
    update: (p: Row) => { patch = { ...p }; if (onUpdate) onUpdate(); return q; },
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
    is: (k: string, v: unknown) => { filters.push((r) => (r[k] ?? null) === v); return q; },
    in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return q; },
    lt: (k: string, v: string) => { filters.push((r) => r[k] != null && String(r[k]) < v); return q; },
    not: (k: string, op: string, v: unknown) => { filters.push((r) => (op === 'is' ? (r[k] ?? null) !== v : true)); return q; },
    order: () => q,
    limit: () => q,
    maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
    then: (ok: any, ko: any) => Promise.resolve().then(() => ({ data: run(), error: null })).then(ok, ko),
  };
  return q;
}
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: () => actionsTable() } }));
jest.mock('../../services/auditLoggingService', () => ({ logAuditEvent: jest.fn(async () => undefined) }));
let platformAuthority = true;
jest.mock('../../security/requireCapability', () => ({
  requireCapability: jest.fn(async () => ({ ok: true, principal: { userId: 'op-1', organizations: [] } })),
}));
jest.mock('../../security/platformWriteAuthority', () => ({
  enforcePlatformWriteAuthority: jest.fn(async (_req: unknown, res: any) => {
    if (platformAuthority) return true;
    res.status(403).json({ error: 'Forbidden', code: 'PLATFORM_SUPER_ADMIN_REQUIRED' });
    return false;
  }),
}));
jest.mock('../../services/requestAccessService', () => ({ requireAdminRateLimit: jest.fn(async () => true) }));
jest.mock('../../services/auditActorService', () => ({
  SYSTEM_USER_ID: '00000000-0000-0000-0000-000000000000',
  insertAuditLogStrict: jest.fn(async (a: Row) => { db.audits.push(a); return { ok: true }; }),
}));
jest.mock('../../services/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('../../services/communityAiActionExecutor', () => ({ executeAction: () => recordSend('communityAiActionExecutor') }));
jest.mock('../../services/rpaWorker/rpaWorkerService', () => ({ executeRpaTask: () => recordSend('rpaWorkerService') }));
for (const c of ['linkedin', 'facebook', 'instagram', 'reddit', 'twitter', 'youtube']) {
  jest.doMock(`../../services/platformConnectors/${c}Connector`, () => ({ executeAction: () => recordSend(`${c}Connector`) }));
}
const CONNECTORS = ['linkedin', 'facebook', 'instagram', 'reddit', 'twitter', 'youtube'];
const expectNothingSent = () => expect(sendLog).toEqual([]);
let controlMode = false;

import { resolveOutcomeUnknownAction, listExpiredServerLeases } from '../../services/engagementDispatchRecoveryService';
import resolveRoute from '../../../pages/api/super-admin/community-ai/resolve-outcome';

const ORG = 'org-1';
const PAST = '2026-01-01T00:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';
const NOTE = 'Checked the LinkedIn thread: reply is live.';
const claimedUnknown = (over: Row = {}): Row => ({
  id: 'act-1', organization_id: ORG, status: 'pending', execution_mode: 'browser', skip_reason: null, execution_result: null,
  dispatch_lease_id: 'lease-ext', dispatch_lease_holder_id: 'ext-holder-hash', dispatch_lease_expires_at: PAST,
  dispatch_acknowledged_at: PAST, platform: 'linkedin', action_type: 'dm', target_id: 't-1', ...over,
});
const resolve = (over: Row = {}) =>
  // Review2 S1-5: 'executed' requires the platform id the operator saw.
  resolveOutcomeUnknownAction({ organizationId: ORG, actionId: 'act-1', leaseId: 'lease-ext', resolution: 'executed', note: NOTE, platformId: 'urn:li:msg:1', actorUserId: 'op-1', ...over } as any);

beforeEach(() => {
  db.actions = [];
  db.audits = [];
  sendLog.length = 0;
  onUpdate = null;
  controlMode = false;
  platformAuthority = true;
  (global as any).fetch = jest.fn(() => recordSend('fetch'));
});
afterEach(() => {
  if (!controlMode) expectNothingSent();
});

describe('F-3(a) resolveOutcomeUnknownAction', () => {
  it('claimed-unknown (expired extension claim) -> executed on the exact lease; lease cleared; prior state kept as evidence', async () => {
    db.actions = [claimedUnknown()];
    const r = await resolve({ platformId: 'urn:li:msg:9' });
    expect(r).toMatchObject({ status: 'resolved', resolution: 'executed' });
    expect(db.actions[0]).toMatchObject({ status: 'executed', dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null });
    expect(db.actions[0].execution_result).toMatchObject({
      source: 'operator_resolution', resolution: 'executed', platform_id: 'urn:li:msg:9', operator_user_id: 'op-1',
      previous: { status: 'pending', lease_id: 'lease-ext', lease_holder: 'ext-holder-hash' },
    });
    expectNothingSent();
  });

  it('not_sent -> failed (OPERATOR_CONFIRMED_NOT_SENT); skipped -> skipped/OPERATOR_RESOLVED_NOT_SENT', async () => {
    db.actions = [claimedUnknown()];
    await resolve({ resolution: 'not_sent' });
    expect(db.actions[0]).toMatchObject({ status: 'failed', dispatch_lease_id: null });
    expect(db.actions[0].execution_result).toMatchObject({ error: 'OPERATOR_CONFIRMED_NOT_SENT' });
    db.actions = [claimedUnknown()];
    await resolve({ resolution: 'skipped' });
    expect(db.actions[0]).toMatchObject({ status: 'skipped', skip_reason: 'OPERATOR_RESOLVED_NOT_SENT' });
  });

  it('an expired SERVER claim on an approved row is resolvable too', async () => {
    db.actions = [claimedUnknown({ status: 'approved', execution_mode: 'api', dispatch_lease_id: 'lease-srv', dispatch_lease_holder_id: 'community_ai_scheduler', dispatch_acknowledged_at: null })];
    const r = await resolve({ leaseId: 'lease-srv', resolution: 'not_sent' });
    expect(r.status).toBe('resolved');
    expect(db.actions[0]).toMatchObject({ status: 'failed', dispatch_lease_id: null });
  });

  it('a quarantined skipped/OUTCOME_UNKNOWN row (no lease) is resolvable on that exact state', async () => {
    db.actions = [claimedUnknown({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN', dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null })];
    const r = await resolve({ leaseId: null, resolution: 'executed' });
    expect(r.status).toBe('resolved');
    expect(db.actions[0]).toMatchObject({ status: 'executed', skip_reason: null });
  });

  it('REFUSED: a different lease id than the row carries -> changed, row untouched', async () => {
    db.actions = [claimedUnknown()];
    const before = { ...db.actions[0] };
    expect((await resolve({ leaseId: 'lease-other' })).status).toBe('changed');
    expect(db.actions[0]).toEqual(before);
  });

  it('REFUSED: a LIVE lease (a run in flight) -> not_unknown/in_flight, row untouched', async () => {
    db.actions = [claimedUnknown({ dispatch_lease_expires_at: FUTURE })];
    const before = { ...db.actions[0] };
    expect(await resolve()).toEqual({ status: 'not_unknown', send_certainty: 'in_flight' });
    expect(db.actions[0]).toEqual(before);
  });

  it('REFUSED: a row whose outcome is known (executed / plain failed) -> not_unknown', async () => {
    db.actions = [claimedUnknown({ status: 'executed', dispatch_lease_id: null })];
    expect((await resolve()).status).toBe('not_unknown');
    db.actions = [claimedUnknown({ status: 'failed', dispatch_lease_id: null, execution_result: { source: 'extension' } })];
    expect((await resolve()).status).toBe('not_unknown');
  });

  it('tenant-scoped: another organization\'s row is not found; invalid resolution / short note refused', async () => {
    db.actions = [claimedUnknown({ organization_id: 'org-2' })];
    expect((await resolve()).status).toBe('not_found');
    db.actions = [claimedUnknown()];
    expect((await resolve({ resolution: 'retry' })).status).toBe('invalid');
    expect((await resolve({ note: 'ok' })).status).toBe('invalid');
    expect(db.actions[0].status).toBe('pending');
  });
});

describe('F-3(b) listExpiredServerLeases', () => {
  it('lists rows under an EXPIRED server claim only (review2 S1-3: pending too)', async () => {
    db.actions = [
      claimedUnknown({ id: 's-exp', status: 'approved', dispatch_lease_id: 'l1', dispatch_lease_holder_id: 'community_ai_manual_execute' }),
      claimedUnknown({ id: 's-live', status: 'approved', dispatch_lease_id: 'l2', dispatch_lease_holder_id: 'community_ai_scheduler', dispatch_lease_expires_at: FUTURE }),
      claimedUnknown({ id: 'ext', status: 'approved', dispatch_lease_id: 'l3', dispatch_lease_holder_id: 'ext-holder-hash' }),
      claimedUnknown({ id: 'pending-srv', status: 'pending', dispatch_lease_id: 'l4', dispatch_lease_holder_id: 'community_ai_scheduler' }),
    ];
    const rows = await listExpiredServerLeases({ organizationId: ORG });
    expect(rows.map((r) => r.action_id)).toEqual(['s-exp', 'pending-srv']);
    expect(rows[0]).toMatchObject({ holder: 'community_ai_manual_execute', lease_id: 'l1', delivery: 'unknown' });
  });
});

describe('F-3(a) POST /api/super-admin/community-ai/resolve-outcome', () => {
  const call = async (body: Row) => {
    const res: any = { statusCode: 0 };
    res.setHeader = () => res;
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (p: any) => { res.body = p; return res; };
    await (resolveRoute as any)({ method: 'POST', headers: {}, query: {}, body }, res);
    return res;
  };
  const body = { organization_id: ORG, action_id: 'act-1', lease_id: 'lease-ext', resolution: 'not_sent', note: NOTE };

  it('resolves and writes a strict audit row naming the operator, the prior claim and the note', async () => {
    db.actions = [claimedUnknown()];
    const res = await call(body);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ status: 'resolved', audit_recorded: true });
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0]).toMatchObject({
      actorUserId: 'op-1', action: 'SUPER_ADMIN_COMMUNITY_AI_OUTCOME_RESOLVE', companyId: ORG,
      metadata: expect.objectContaining({ action_id: 'act-1', resolution: 'not_sent', previous_lease_id: 'lease-ext', note: NOTE }),
    });
  });

  it('REFUSED without platform write authority: 403, nothing written, no audit', async () => {
    platformAuthority = false;
    db.actions = [claimedUnknown()];
    const before = { ...db.actions[0] };
    const res = await call(body);
    expect(res.statusCode).toBe(403);
    expect(db.actions[0]).toEqual(before);
    expect(db.audits).toHaveLength(0);
  });

  it('lease mismatch -> 409, nothing written; missing ids -> 400', async () => {
    db.actions = [claimedUnknown()];
    expect((await call({ ...body, lease_id: 'nope' })).statusCode).toBe(409);
    expect(db.actions[0].status).toBe('pending');
    expect((await call({ resolution: 'executed' })).statusCode).toBe(400);
  });
});

describe('S1-10 CONTROL: the never-sends assertion can fail', () => {
  it('a connector call made inside the service\'s own write is caught', async () => {
    controlMode = true;
    db.actions = [claimedUnknown()];
    onUpdate = () => { void require('../../services/platformConnectors/linkedinConnector').executeAction({}, 'tok'); };
    expect((await resolve({ platformId: 'urn:li:msg:9' })).status).toBe('resolved');
    expect(sendLog).toEqual(['linkedinConnector']);
    expect(() => expectNothingSent()).toThrow();
  });

  it('a global fetch made inside the service\'s own write is caught', async () => {
    controlMode = true;
    db.actions = [claimedUnknown()];
    onUpdate = () => { void fetch('https://api.linkedin.com/v2/ugcPosts'); };
    await resolve({ resolution: 'not_sent' });
    expect(() => expectNothingSent()).toThrow();
  });

  it.each(CONNECTORS)('the %sConnector recorder is the module the executor would load', (c) => {
    controlMode = true;
    void require(`../../services/platformConnectors/${c}Connector`).executeAction({}, 'tok');
    expect(sendLog).toEqual([`${c}Connector`]);
  });
});
