/**
 * Agent D (2026-11-29) - the outreach safeguard at the EXTENSION HAND-OUT (pages/api/extension/commands.ts), the last
 * point before the browser sends. Rows that never passed the executor gate (queued before the switch was turned on,
 * or by any path that writes a pending row directly) are decided here:
 *   - several pending same-text DMs to ONE person in one poll: exactly one is handed out; the rest are terminalized
 *     'skipped' + RECIPIENT_SEND_IN_FLIGHT (never re-offered);
 *   - a pending DM whose text the person already received (an executed row): skipped DUPLICATE_MESSAGE;
 *   - a row the executor already reserved is handed out (the same send), on every poll / chain step;
 *   - an unreadable ledger leaves the row UNCLAIMED and not terminalized (provably unsent);
 *   - CONTROL (= base): switch off, every pending DM is handed out.
 */
import { fakeDb, liveReservations, resetFakeDb, setActionRow, type Row } from '../helpers/outreachSafeguardFakeDb';

const ORG = '00000000-0000-4000-8000-0000000000d1';
const currentOrg = { value: ORG };
jest.mock('../../db/writeOwner', () => {
  const h = jest.requireActual('../helpers/outreachSafeguardFakeDb');
  return { ownedDbTable: (t: string) => h.fakeTable(t), ownedDbRpc: (fn: string, a: Record<string, unknown>) => h.fakeRpc(fn, a) };
});
jest.mock('@/backend/db/supabaseClient', () => {
  const h = jest.requireActual('../helpers/outreachSafeguardFakeDb');
  return { supabase: { from: (t: string) => h.fakeTable(t), rpc: (fn: string, a: Record<string, unknown>) => h.fakeRpc(fn, a) } };
});
jest.mock('../../db/supabaseClient', () => {
  const h = jest.requireActual('../helpers/outreachSafeguardFakeDb');
  return { supabase: { from: (t: string) => h.fakeTable(t), rpc: (fn: string, a: Record<string, unknown>) => h.fakeRpc(fn, a) } };
});
jest.mock('../../services/entitlement/entitlementDecision', () => require('../helpers/entitlementDoubles').allowAllEntitlementModule());
jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  ...jest.requireActual('../../services/communityAiContactGovernanceGate'),
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true, reason: 'not_suppressed', checked: 1 })),
}));
jest.mock('../../services/communityAiPlatformPolicyService', () =>
  jest.requireActual('../helpers/communityAiPolicyMock').policyServiceMock(() => ({ execution_enabled: true, auto_rules_enabled: true, require_human_approval: false })));
jest.mock('@/backend/middleware/extensionAuthMiddleware', () => ({
  requireExtensionAuth: async () => ({ session: { userId: 'user-1', orgId: currentOrg.value, hmacNonce: 'nonce' } }),
}));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('@/backend/services/engagementCapabilityMap', () => ({ CAPABILITY_MAP_VERSION: 'cap-test', resolveEngagementCapability: () => ({ status: 'api_verified' }) }));
jest.mock('@/backend/services/extensionReliabilityService', () => ({ isCurrentlyDisabled: () => false }));
jest.mock('@/backend/services/extensionCommandSchema', () => ({
  COMMAND_SCHEMA_VERSION: 'schema-test', validateCommandPayload: (_p: string, _a: string, payload: Row) => ({ ok: true, payload }),
}));
const persisted: Row[] = [];
jest.mock('@/backend/services/communityAiExecutionResultService', () => ({
  recordExecutionMetric: async () => undefined,
  persistExecutionResult: async (input: Row) => {
    persisted.push(input);
    const h = jest.requireActual('../helpers/outreachSafeguardFakeDb');
    h.setActionRow({ id: input.actionId, status: input.result.status, skip_reason: input.result.reason ?? null });
    return { ok: true };
  },
}));
jest.mock('@/backend/services/rpaWorker/rpaAccountTier', () => ({ resolveAccountTier: async () => 'business' }));
jest.mock('@/backend/services/extensionHeartbeat', () => ({ recordExtensionHeartbeat: async () => undefined }));
jest.mock('../../services/auditLoggingService', () => ({ logAuditEvent: jest.fn(async () => undefined) }));

import commandsRoute from '../../../pages/api/extension/commands';
import { checkOutreachSafeguard } from '../../services/outreachSafeguard/outreachSafeguard';

const THREAD_URL = 'https://www.linkedin.com/messaging/thread/2-SEFORE9VVQxMjM0/';
let n = 0;
const id = () => `00000000-0000-4000-9000-${String(++n).padStart(12, '0')}`;
let clock = Date.parse('2026-05-02T12:00:00.000Z');
const pendingDm = (over: Row = {}): Row => ({
  id: id(), organization_id: ORG, tenant_id: ORG, platform: 'linkedin', action_type: 'dm', target_id: THREAD_URL,
  suggested_text: 'Following up with the details.', execution_mode: 'browser', status: 'pending', approved_at: '2026-05-02T00:00:00Z',
  created_at: new Date(clock - 1000 * ++n).toISOString(), dispatch_lease_id: null, dispatch_lease_expires_at: null,
  execution_correlation_id: 'corr', command_chain: null, command_chain_index: 0, ...over,
});

async function poll(): Promise<string[]> {
  const res: any = { statusCode: 0, body: undefined };
  res.setHeader = () => res;
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (p: any) => { res.body = p; return res; };
  await commandsRoute({ method: 'GET', headers: { 'x-omnivyra-capability-version': 'cap-test' }, query: {}, body: {} } as any, res);
  expect(res.statusCode).toBe(200);
  return (res.body?.commands ?? []).map((c: Row) => c.id);
}

beforeEach(() => {
  resetFakeDb();
  fakeDb.now = () => clock;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  persisted.length = 0;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  process.env.OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED = 'true';
});
afterEach(() => { jest.restoreAllMocks(); delete process.env.OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED; });

describe('outreach safeguard at the extension hand-out', () => {
  it('four queued same-text DMs to one person: ONE is handed out; three are terminalized RECIPIENT_SEND_IN_FLIGHT', async () => {
    const rows = [pendingDm(), pendingDm(), pendingDm(), pendingDm()];
    rows.forEach((r) => setActionRow(r));
    const handed = await poll();
    expect(handed).toHaveLength(1);
    expect(persisted).toHaveLength(3);
    expect(persisted.every((p) => p.result.status === 'skipped' && p.result.reason === 'RECIPIENT_SEND_IN_FLIGHT')).toBe(true);
    expect(persisted.every((p) => p.expectedFromStatuses?.[0] === 'pending')).toBe(true);
    // the next poll offers nothing more: the refused rows are terminal, the handed one is claimed
    expect(await poll()).toEqual([]);
    expect(liveReservations(ORG)).toHaveLength(1);
  });

  it('a queued DM whose text the person already received (executed) is skipped DUPLICATE_MESSAGE', async () => {
    const first = pendingDm();
    setActionRow(first);
    expect(await poll()).toEqual([first.id]);
    setActionRow({ id: first.id, status: 'executed', dispatch_lease_id: null });
    clock += 240_000;
    const later = pendingDm();
    setActionRow(later);
    expect(await poll()).toEqual([]);
    expect(persisted.at(-1)).toMatchObject({ actionId: later.id, result: { status: 'skipped', reason: 'DUPLICATE_MESSAGE' } });
  });

  it('a row the executor already reserved is handed out as the same send', async () => {
    const r = pendingDm();
    setActionRow(r);
    expect(await checkOutreachSafeguard({ action: r as any, source: 'manual', executionMode: 'browser' })).toMatchObject({ allowed: true, code: 'ALLOWED' });
    expect(await poll()).toEqual([r.id]);
    expect(persisted).toHaveLength(0);
  });

  it('an unreadable ledger leaves the row UNCLAIMED and not terminalized', async () => {
    const r = pendingDm();
    setActionRow(r);
    fakeDb.failures.outreach_recipient_sends = { message: 'permission denied' };
    expect(await poll()).toEqual([]);
    expect(fakeDb.queried).toContain('outreach_recipient_sends'); // control for the sync test below: a DM row IS decided
    expect(persisted).toHaveLength(0);
    expect(fakeDb.tables.community_ai_actions.find((x) => x.id === r.id)).toMatchObject({ status: 'pending', dispatch_lease_id: null });
  });

  it('an inbox sync row (no text) never reaches the safeguard', async () => {
    fakeDb.failures.outreach_recipient_sends = { message: 'would fail' };
    setActionRow(pendingDm({ target_id: 'sync-dm-inbox:linkedin', suggested_text: null, command_chain: [{ action_type: 'sync_dm_inbox', payload: { navigate: true } }] }));
    await poll(); // (whether a sync is offered is the ingestion-suspension switch's business, not this gate's)
    expect(fakeDb.queried).not.toContain('outreach_recipient_sends');
    expect(persisted).toHaveLength(0);
  });

  it('CONTROL (= base 69eefa570, switch off): all four queued same-text DMs are handed out', async () => {
    delete process.env.OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED;
    [pendingDm(), pendingDm(), pendingDm(), pendingDm()].forEach((r) => setActionRow(r));
    expect(await poll()).toHaveLength(4);
    expect(persisted).toHaveLength(0);
  });
});

export {};
