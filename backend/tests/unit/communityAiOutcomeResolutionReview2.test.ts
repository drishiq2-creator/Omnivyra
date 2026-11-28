/**
 * Review2 (second independent review) of the F-3 operator resolution path.
 *   S1-3  listExpiredServerLeases lists every status a server claimant can
 *         claim (pending / approved / scheduled), any mode.
 *   S1-6  a lease with NULL dispatch_lease_expires_at is lapsed: listed and
 *         resolvable (CAS still on the exact lease id).
 * Real service + real route over an in-memory table whose reads and updates
 * apply every filter (eq / is / in / lt / not).
 */
type Row = Record<string, any>;
const db = { actions: [] as Row[], audits: [] as Row[] };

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
    update: (p: Row) => { patch = { ...p }; return q; },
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
jest.mock('../../security/requireCapability', () => ({
  requireCapability: jest.fn(async () => ({ ok: true, principal: { userId: 'op-1', organizations: [] } })),
}));
jest.mock('../../security/platformWriteAuthority', () => ({ enforcePlatformWriteAuthority: jest.fn(async () => true) }));
jest.mock('../../services/requestAccessService', () => ({ requireAdminRateLimit: jest.fn(async () => true) }));
jest.mock('../../services/auditActorService', () => ({
  SYSTEM_USER_ID: '00000000-0000-0000-0000-000000000000',
  insertAuditLogStrict: jest.fn(async (a: Row) => { db.audits.push(a); return { ok: true }; }),
}));
jest.mock('../../services/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import {
  resolveOutcomeUnknownAction,
  listClaimedUnknownDispatches,
  listExpiredServerLeases,
} from '../../services/engagementDispatchRecoveryService';

const ORG = 'org-1';
const PAST = '2026-01-01T00:00:00.000Z';
const NOTE = 'Checked the LinkedIn thread: nothing was posted.';
const leased = (over: Row = {}): Row => ({
  id: 'act-1', organization_id: ORG, status: 'pending', execution_mode: 'browser', skip_reason: null, execution_result: null,
  dispatch_lease_id: 'lease-ext', dispatch_lease_holder_id: 'ext-holder-hash', dispatch_lease_expires_at: PAST,
  dispatch_acknowledged_at: PAST, updated_at: PAST, platform: 'linkedin', action_type: 'dm', target_id: 't-1', ...over,
});
const resolve = (over: Row = {}) =>
  resolveOutcomeUnknownAction({ organizationId: ORG, actionId: 'act-1', leaseId: 'lease-ext', resolution: 'skipped', note: NOTE, actorUserId: 'op-1', ...over } as any);

beforeEach(() => {
  db.actions = [];
  db.audits = [];
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('S1-6: a lease with NULL expiry is lapsed', () => {
  it('the scenario exists: a leased row with NULL expiry classifies outcome_unknown', () => {
    const { classifyPersistedCertainty } = jest.requireActual('../../services/communityAiPersistedStatus');
    expect(classifyPersistedCertainty(leased({ dispatch_lease_expires_at: null }))).toBe('outcome_unknown');
  });

  it('is resolvable on the exact lease id (an extension claim)', async () => {
    db.actions = [leased({ dispatch_lease_expires_at: null })];
    const r = await resolve();
    expect(r.status).toBe('resolved');
    expect(db.actions[0]).toMatchObject({ status: 'skipped', dispatch_lease_id: null });
  });

  it('is resolvable on the exact lease id (a server claim on an approved row)', async () => {
    db.actions = [leased({ status: 'approved', execution_mode: 'api', dispatch_lease_id: 'lease-srv', dispatch_lease_holder_id: 'community_ai_scheduler', dispatch_lease_expires_at: null, dispatch_acknowledged_at: null })];
    const r = await resolve({ leaseId: 'lease-srv', resolution: 'executed', platformId: 'urn:li:share:1' });
    expect(r.status).toBe('resolved');
    expect(db.actions[0]).toMatchObject({ status: 'executed', dispatch_lease_id: null });
  });

  it('still CAS on the exact lease id: a different lease id -> changed, row untouched', async () => {
    db.actions = [leased({ dispatch_lease_expires_at: null })];
    const before = { ...db.actions[0] };
    expect((await resolve({ leaseId: 'lease-other' })).status).toBe('changed');
    expect(db.actions[0]).toEqual(before);
  });

  it('is listed: claimed-unknown (extension) and expired-server-lease listings include NULL-expiry leases', async () => {
    db.actions = [
      leased({ id: 'ext-null', dispatch_lease_expires_at: null }),
      leased({ id: 'srv-null', status: 'approved', dispatch_lease_id: 'l2', dispatch_lease_holder_id: 'community_ai_manual_execute', dispatch_lease_expires_at: null }),
    ];
    expect((await listClaimedUnknownDispatches({ organizationId: ORG })).map((r) => r.action_id)).toEqual(['ext-null']);
    expect((await listExpiredServerLeases({ organizationId: ORG })).map((r) => r.action_id)).toEqual(['srv-null']);
  });
});

describe('S1-3: expired server claims are listed for every claimable status, any mode', () => {
  const srv = (id: string, status: string, over: Row = {}) =>
    leased({ id, status, dispatch_lease_id: `l-${id}`, dispatch_lease_holder_id: 'community_ai_manual_execute', dispatch_acknowledged_at: null, ...over });

  it.each([
    ['pending', 'browser'], ['pending', 'api'], ['approved', 'api'], ['approved', 'manual'], ['scheduled', 'api'],
  ])('a %s row (%s mode) under an expired manual-execute / scheduler claim is listed', async (status, mode) => {
    db.actions = [srv('a', status, { execution_mode: mode }), srv('b', status, { execution_mode: mode, dispatch_lease_holder_id: 'community_ai_scheduler' })];
    const rows = await listExpiredServerLeases({ organizationId: ORG });
    expect(rows.map((r) => r.action_id).sort()).toEqual(['a', 'b']);
    expect(rows[0]).toMatchObject({ status, execution_mode: mode, delivery: 'unknown' });
  });

  it('CONTROL: terminal rows, live server claims and extension holders are not listed', async () => {
    db.actions = [
      srv('exec', 'executed'), srv('fail', 'failed'), srv('skip', 'skipped'),
      srv('live', 'pending', { dispatch_lease_expires_at: '2099-01-01T00:00:00.000Z' }),
      srv('ext', 'pending', { dispatch_lease_holder_id: 'ext-holder-hash' }),
      srv('other-org', 'pending', { organization_id: 'org-2' }),
    ];
    expect(await listExpiredServerLeases({ organizationId: ORG })).toEqual([]);
  });
});
