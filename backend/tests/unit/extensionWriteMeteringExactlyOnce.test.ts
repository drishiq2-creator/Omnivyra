/**
 * Fifth review, finding 2 (Agent C, ENTITLEMENT 2026-11-29): an extension-executed write is METERED exactly once per
 * canonical action - and exactly once even when its result is reported twice, reported late, or reported after an
 * operator resolution; a crash between the terminal write and its settlement is repaired by the next report.
 *
 * REAL route (pages/api/extension/action-result), REAL persistExecutionResult, REAL recorder, REAL settlement, over a
 * filter-applying in-memory table (postgrest-js statuses) and makeClaimRegister - the in-memory model of
 * 20270315000040 whose rules are proven on real PostgreSQL (realschema/entitlement_usage_meter_claims.test.ts).
 * Before this change nothing in this path metered: the meter assertions below were 0 for every case.
 */
import { createHash } from 'crypto';
import { makeClaimRegister } from '../helpers/entitlementDoubles';

type Row = Record<string, any>;
const db: Record<string, Row[]> = { community_ai_actions: [] };
let register = makeClaimRegister();
let claimStoreDown = false;

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let patch: Row | null = null;
  const rows = () => (db[table] ??= []);
  const run = () => {
    const hits = rows().filter((r) => filters.every((f) => f(r)));
    if (patch) for (const h of hits) Object.assign(h, JSON.parse(JSON.stringify(patch)));
    return hits;
  };
  const copy = (r: Row) => JSON.parse(JSON.stringify(r));
  const q: any = {
    select: () => q,
    insert: () => q,
    update: (p: Row) => { patch = p; return q; },
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
    in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return q; },
    is: (k: string, v: unknown) => { filters.push((r) => (r[k] ?? null) === v); return q; },
    lt: (k: string, v: string) => { filters.push((r) => String(r[k]) < v); return q; },
    order: () => q,
    limit: () => q,
    maybeSingle: async () => { const h = run(); return { data: h[0] ? copy(h[0]) : null, error: null, status: 200 }; },
    single: async () => { const h = run(); return { data: h[0] ? copy(h[0]) : null, error: null, status: 200 }; },
    then: (ok: any, ko: any) => Promise.resolve().then(() => ({ data: run().map(copy), error: null, status: 200 })).then(ok, ko),
  };
  return q;
}
const rpc = (fn: string, args: Record<string, unknown>) => (claimStoreDown
  ? Promise.resolve({ data: null, error: { code: '08006', message: 'connection failure' }, status: 503 })
  : register.rpc(fn, args));
jest.mock('@/backend/db/supabaseClient', () => ({ supabase: { from: (t: string) => query(t), rpc: (f: string, a: any) => rpc(f, a) } }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => query(t), rpc: (f: string, a: any) => rpc(f, a) } }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => query(t), ownedDbRpc: (f: string, a: any) => rpc(f, a) }));
jest.mock('@/backend/db/writeOwner', () => ({ ownedDbTable: (t: string) => query(t), ownedDbRpc: (f: string, a: any) => rpc(f, a) }));
const audits: Row[] = [];
jest.mock('../../services/auditLoggingService', () => ({ logAuditEvent: jest.fn(async (e: Row) => { audits.push(e); }) }));
jest.mock('../../services/usageLedgerService', () => ({ logUsageEvent: jest.fn(async () => undefined) }));

const ORG = '0000000a-0000-4000-8000-00000000a0a0';
const CMD = '00000000-0000-4000-8000-0000000000a1';
let session = { userId: 'user-1', orgId: ORG, hmacNonce: 'nonce-A' };
jest.mock('@/backend/middleware/extensionAuthMiddleware', () => ({
  requireExtensionAuth: async () => ({ session, membership: 'active' }),
}));
jest.mock('@/backend/middleware/extensionRawBody', () => ({ withExtensionRawBody: (h: unknown) => h }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('@/backend/services/extensionReliabilityService', () => ({ recordOutcome: jest.fn() }));
jest.mock('@/backend/services/engagementOutboundMirrorService', () => ({ mirrorOutboundDmAction: jest.fn(async () => ({})) }));

import handler from '../../../pages/api/extension/action-result';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { logUsageEvent } = require('../../services/usageLedgerService');

const holderFor = (s: { userId: string; orgId: string; hmacNonce: string }) =>
  createHash('sha256').update(`lease-holder:${s.userId}:${s.orgId}:${s.hmacNonce}`).digest('hex').slice(0, 32);
const HOLDER_A = holderFor({ userId: 'user-1', orgId: ORG, hmacNonce: 'nonce-A' });
const future = () => new Date(Date.now() + 10 * 60_000).toISOString();
const KEY = `community_ai_action:${CMD}`;
const claimState = () => register.claims.find((c) => c.key === KEY)?.state ?? null;

/** A handed-out write: leased to A, with the hand-out's reservation already taken (as commands.ts does). */
async function seedHandedOut(over: Row = {}) {
  db.community_ai_actions = [{
    id: CMD, organization_id: ORG, status: 'pending', skip_reason: null, execution_mode: 'browser', platform: 'linkedin',
    action_type: 'reply', target_id: 'urn:li:comment:1', dispatch_lease_id: 'lease-A', dispatch_lease_holder_id: HOLDER_A,
    dispatch_lease_expires_at: future(), dispatch_acknowledged_at: null, idempotency_key: null, execution_result: null,
    execution_correlation_id: null, command_chain: null, command_chain_index: 0, updated_at: '2026-11-29T10:00:00Z',
    ...over,
  }];
  await register.rpc('usage_claim_reserve', { p_organization_id: ORG, p_resource_key: 'automation_executions', p_request_key: KEY, p_units: 1, p_allowed_until: 10 });
  return db.community_ai_actions[0];
}

async function report(body: Row, headers: Row = {}) {
  const res: any = { statusCode: 0, body: null };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  res.setHeader = () => res;
  await (handler as any)({ method: 'POST', headers, body }, res);
  return res;
}
const success = { commandId: CMD, leaseId: 'lease-A', status: 'success', result: { confirmed: true, platform_id: 'urn:li:comment:9' } };

beforeEach(() => {
  session = { userId: 'user-1', orgId: ORG, hmacNonce: 'nonce-A' };
  register = makeClaimRegister(); claimStoreDown = false;
  (logUsageEvent as jest.Mock).mockClear();
  audits.length = 0;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('an extension-executed write is metered exactly once', () => {
  it('the scenario exists: a handed-out write holds a reservation and nothing is metered yet', async () => {
    await seedHandedOut();
    expect(claimState()).toBe('reserved');
    expect(register.metered(ORG)).toBe(0);
  });

  it('a confirmed success meters ONE (and makes no cost-less usage_events call the ledger would refuse)', async () => {
    const row = await seedHandedOut();
    const res = await report(success);
    expect(res.body).toMatchObject({ success: true, status: 'executed' });
    expect(row.status).toBe('executed');
    expect(claimState()).toBe('consumed');
    expect(register.metered(ORG)).toBe(1);
    expect(logUsageEvent).not.toHaveBeenCalled();
  });

  it('the SAME report twice (retrying extension, same Idempotency-Key) still meters ONE', async () => {
    await seedHandedOut();
    await report(success, { 'idempotency-key': 'idem-1' });
    const again = await report(success, { 'idempotency-key': 'idem-1' });
    expect(again.body).toMatchObject({ success: true, idempotent: true });
    expect(register.metered(ORG)).toBe(1);
  });

  it('a LATE second report (different key, row already terminal) still meters ONE', async () => {
    await seedHandedOut();
    await report(success);
    await report({ ...success, result: { confirmed: false } });
    expect(register.metered(ORG)).toBe(1);
  });

  it('an unconfirmed success (sent_unverified) is metered too - the write may have gone out', async () => {
    const row = await seedHandedOut();
    await report({ ...success, result: { confirmed: false } });
    expect(row).toMatchObject({ status: 'skipped', skip_reason: 'SENT_UNVERIFIED' });
    expect(register.metered(ORG)).toBe(1);
  });

  it('control: a definite failure is NOT metered and its reservation is released', async () => {
    await seedHandedOut();
    await report({ commandId: CMD, leaseId: 'lease-A', status: 'failed', result: { error_code: 'COMPOSER_NOT_FOUND' } });
    expect(claimState()).toBe('released');
    expect(register.metered(ORG)).toBe(0);
  });

  it('an uncertain failure holds the reservation (counted, not metered)', async () => {
    await seedHandedOut();
    await report({ commandId: CMD, leaseId: 'lease-A', status: 'failed', result: { error_code: 'TIMEOUT' } });
    expect(claimState()).toBe('held');
    expect(register.metered(ORG)).toBe(0);
  });

  it('a crash between the terminal write and its settlement is repaired by the next (duplicate) report - completed work is never lost', async () => {
    const row = await seedHandedOut();
    claimStoreDown = true;
    const first = await report(success);
    expect(first.body).toMatchObject({ success: true, status: 'executed' }); // the report itself still succeeds
    expect(row.status).toBe('executed');
    expect(claimState()).toBe('reserved'); // still counted, not lost
    claimStoreDown = false;
    await report(success);
    expect(claimState()).toBe('consumed');
    expect(register.metered(ORG)).toBe(1);
  });

  it('a DM chain: the intermediate step meters nothing, the final step meters ONE', async () => {
    await seedHandedOut({
      action_type: 'dm',
      command_chain: [{ action_type: 'open_thread', payload: {} }, { action_type: 'continue_thread', payload: { text: 'hi' } }],
      command_chain_index: 0,
    });
    const step = await report({ commandId: CMD, leaseId: 'lease-A', status: 'success', result: { confirmed: true } });
    expect(step.body).toMatchObject({ chain_advanced: true });
    expect(register.metered(ORG)).toBe(0);
    // the next poll re-leases the same row for step 2 (same canonical key: no second reservation)
    Object.assign(db.community_ai_actions[0], { dispatch_lease_id: 'lease-A2', dispatch_lease_holder_id: HOLDER_A, dispatch_lease_expires_at: future() });
    await report({ commandId: CMD, leaseId: 'lease-A2', status: 'success', result: { confirmed: true } });
    expect(register.metered(ORG)).toBe(1);
    expect(register.claims).toHaveLength(1);
  });

  it('a late SUCCESS after an operator called the write "not sent" (claim released) is metered ONCE', async () => {
    await seedHandedOut();
    await register.rpc('usage_claim_settle', { p_organization_id: ORG, p_resource_key: 'automation_executions', p_request_key: KEY, p_outcome: 'release' });
    Object.assign(db.community_ai_actions[0], {
      status: 'failed', dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null,
      execution_result: {
        ok: false, status: 'failed', source: 'operator_resolution', resolution: 'not_sent', error: 'OPERATOR_CONFIRMED_NOT_SENT',
        previous: { status: 'pending', lease_id: 'lease-A', lease_holder: HOLDER_A },
      },
    });
    expect(claimState()).toBe('released');
    const res = await report(success);
    expect(res.body).toMatchObject({ late_result_recorded: true });
    expect(claimState()).toBe('consumed');
    expect(register.metered(ORG)).toBe(1);
    // F40-3: released ("not done") then consumed is an operator-visible anomaly naming the canonical key
    expect(audits.filter((a) => a.metadata?.anomaly === 'consumed_after_release')).toEqual([
      expect.objectContaining({ table: 'usage_meter_claims', metadata: { anomaly: 'consumed_after_release', request_key: KEY, action_id: CMD } }),
    ]);
    await report(success); // and again
    expect(register.metered(ORG)).toBe(1);
  });
});
