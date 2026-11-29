/**
 * Agent D (2026-11-29) - the 2026-05-02 INCIDENT PATTERN through the REAL executor (executeAction), wired gate:
 *   N separate DM actions (distinct ids, as engagement/reply.ts creates one per Send click with a fresh randomUUID and
 *   idempotency key `engagement-reply:<id>`), the SAME text, to ONE recipient, minutes apart (108-351 s), each
 *   delivered by the extension. Before this change the executor dispatched every one of them; nothing in the row-level
 *   guards (idempotency key, lease CAS, R1-R3, entitlement) relates two different rows to one person.
 * After: the first is dispatched; once it is confirmed (executed) every later equivalent action is refused
 * DUPLICATE_MESSAGE (status 'skipped' - terminal, never queued), and while it is still queued they are refused
 * RECIPIENT_SEND_IN_FLIGHT. The ledger holds ONE live reservation.
 * FAILING CONTROL on 69eefa570: the same scenario dispatches all 31 (asserted below with the switch off, which is
 * byte-for-byte the base behaviour - the gate returns before any read).
 */
import { fakeDb, liveReservations, resetFakeDb, setActionRow } from '../helpers/outreachSafeguardFakeDb';

jest.mock('../../db/writeOwner', () => {
  const h = jest.requireActual('../helpers/outreachSafeguardFakeDb');
  return { ownedDbTable: (t: string) => h.fakeTable(t), ownedDbRpc: (fn: string, a: Record<string, unknown>) => h.fakeRpc(fn, a) };
});
jest.mock('../../db/supabaseClient', () => {
  const h = jest.requireActual('../helpers/outreachSafeguardFakeDb');
  return { supabase: { from: (t: string) => h.fakeTable(t), rpc: (fn: string, a: Record<string, unknown>) => h.fakeRpc(fn, a) } };
});
// contact governance is its own boundary (suppressionCommunity*.test.ts): held at "allowed" here
jest.mock('../../services/communityAiContactGovernanceGate', () => ({
  ...jest.requireActual('../../services/communityAiContactGovernanceGate'),
  checkCommunityActionContactGovernance: jest.fn(async () => ({ allowed: true, reason: 'not_suppressed', checked: 1 })),
  contactGateAuditPayload: jest.fn(() => ({})),
}));
jest.mock('../../services/communityAiPlatformPolicyService', () =>
  jest.requireActual('../helpers/communityAiPolicyMock').policyServiceMock(() => ({ execution_enabled: true, auto_rules_enabled: true, require_human_approval: false })));
jest.mock('../../services/entitlement/entitlementDecision', () => require('../helpers/entitlementDoubles').allowAllEntitlementModule());
jest.mock('../../services/communityAiNotificationService', () => ({ notifyCommunityAi: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiWebhookService', () => ({ sendCommunityAiWebhooks: jest.fn(async () => undefined) }));
jest.mock('../../services/communityAiActionLogService', () => ({ logCommunityAiActionEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/auditLoggingService', () => ({ logAuditEvent: jest.fn(async () => undefined) }));
jest.mock('../../services/rpaWorker/rpaWorkerService', () => ({ executeRpaTask: jest.fn(async () => ({ success: true })) }));

import { executeAction } from '../../services/communityAiActionExecutor';

const ORG = '00000000-0000-4000-8000-0000000000c1';
const THREAD_UUID = '33333333-3333-4333-8333-333333333333';
const PLATFORM_THREAD = '2-SU5DSURFTlQxMjM0';
const THREAD_URL = `https://www.linkedin.com/messaging/thread/${PLATFORM_THREAD}/`;
const TEXT = 'Hi! Following up with the details we discussed.';
const GAPS_S = [108, 351, 140, 233, 190, 120, 300, 175]; // the observed executed-pair spacing range, cycled
let n = 0;
let clock = Date.parse('2026-05-02T10:00:00.000Z');

/** What engagement/reply.ts builds for one Send click (fresh id each time, no playbook, browser mode). */
const sendClick = () => ({
  id: `00000000-0000-4000-9000-${String(++n).padStart(12, '0')}`,
  tenant_id: ORG, organization_id: ORG, platform: 'linkedin', action_type: 'dm', target_id: THREAD_URL,
  suggested_text: TEXT, playbook_id: null, execution_mode: 'browser' as const,
  metadata: { dm_thread_ready: true, dm_thread_url: THREAD_URL, dm_thread_id: PLATFORM_THREAD, recipient_profile_url: 'https://www.linkedin.com/in/recipient-x' },
});

async function replayIncident(clicks: number, confirmEach: boolean) {
  const statuses: string[] = [];
  const reasons: string[] = [];
  for (let i = 0; i < clicks; i += 1) {
    const action = sendClick();
    // auto_insert: the row exists (pending) before the executor decides, exactly as on the real path
    setActionRow({ id: action.id, organization_id: ORG, status: 'pending', target_id: THREAD_URL, action_type: 'dm' });
    const r = await executeAction(action as any, true, { source: 'manual', notify: false, webhook: false });
    statuses.push(String(r.status));
    reasons.push(String((r as any).reason ?? ''));
    if (r.status === 'dispatched') {
      // the extension claims it and confirms delivery (status executed, no provider message id - as in May)
      if (confirmEach) setActionRow({ id: action.id, status: 'executed' });
    } else {
      // a refusal is persisted terminal by the executor's persist step
      setActionRow({ id: action.id, status: 'skipped', skip_reason: (r as any).reason ?? null });
    }
    clock += GAPS_S[i % GAPS_S.length] * 1000;
  }
  return { statuses, reasons };
}

beforeEach(() => {
  resetFakeDb();
  fakeDb.now = () => clock;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  fakeDb.tables.engagement_threads.push({ id: THREAD_UUID, organization_id: ORG, platform_thread_id: PLATFORM_THREAD });
  fakeDb.tables.engagement_messages.push({
    id: 'm-in-1', organization_id: ORG, thread_id: THREAD_UUID, platform: 'linkedin', platform_message_id: 'urn:li:msg:in-1',
    direction: 'incoming', content: 'Can you send the details?', raw_payload: { sender_profile_url: 'https://www.linkedin.com/in/recipient-x' },
    author_id: null, platform_created_at: new Date(clock - 3_600_000).toISOString(), created_at: new Date(clock - 3_600_000).toISOString(),
  });
});
afterEach(() => { jest.restoreAllMocks(); delete process.env.OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED; });

describe('incident pattern: 31 same-text DM actions to one recipient, minutes apart', () => {
  it('safeguard on: ONE dispatch; every later equivalent action is refused DUPLICATE_MESSAGE (terminal skipped)', async () => {
    process.env.OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED = 'true';
    const { statuses, reasons } = await replayIncident(31, true);
    expect(statuses.filter((s) => s === 'dispatched')).toHaveLength(1);
    expect(statuses[0]).toBe('dispatched');
    expect(statuses.slice(1).every((s) => s === 'skipped')).toBe(true);
    expect(new Set(reasons.slice(1))).toEqual(new Set(['DUPLICATE_MESSAGE']));
    expect(liveReservations(ORG)).toHaveLength(1);
  });

  it('safeguard on, first still queued (not yet confirmed): the repeats are refused RECIPIENT_SEND_IN_FLIGHT', async () => {
    process.env.OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED = 'true';
    const { statuses, reasons } = await replayIncident(5, false);
    expect(statuses.filter((s) => s === 'dispatched')).toHaveLength(1);
    expect(new Set(reasons.slice(1))).toEqual(new Set(['RECIPIENT_SEND_IN_FLIGHT']));
  });

  it('safeguard on: after the person replies, the next reply goes out (one, not a burst)', async () => {
    process.env.OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED = 'true';
    await replayIncident(3, true);
    fakeDb.tables.engagement_messages.push({
      id: 'm-in-2', organization_id: ORG, thread_id: THREAD_UUID, platform: 'linkedin', platform_message_id: 'urn:li:msg:in-2',
      direction: 'incoming', content: 'Thanks - got it?', raw_payload: {}, author_id: null,
      platform_created_at: new Date(clock).toISOString(), created_at: new Date(clock).toISOString(),
    });
    clock += 60_000;
    const { statuses } = await replayIncident(3, true);
    expect(statuses).toEqual(['dispatched', 'skipped', 'skipped']);
  });

  it('CONTROL (= base 69eefa570 behaviour, switch off): all 31 equivalent actions are dispatched', async () => {
    const { statuses } = await replayIncident(31, true);
    expect(statuses.filter((s) => s === 'dispatched')).toHaveLength(31);
    expect(fakeDb.tables.outreach_recipient_sends).toHaveLength(0);
  });
});

export {};
