/**
 * Agent D (2026-11-29) - the shared per-recipient outreach safeguard (backend/services/outreachSafeguard/*).
 * Acceptance (synthetic, no network), each with a control that differs only in the one fact under test:
 *   A1 equivalent messages from SEPARATE jobs (bulk + manual, case / whitespace / soft hyphen / zero-width) -> one;
 *   A2 concurrent duplicate creation -> one reservation (control: a read-then-insert commit lets several through);
 *   A3 an explicitly approved, distinct follow-up is allowed (control: the same automated send without approval);
 *   A4 a reply to a NEW inbound message is allowed (control: no inbound / our own text echoed back);
 *   A5 an uncertain outcome is never re-sent (control: a proven-unsent prior is released and does not block);
 *   A6 tenant isolation (control: the same tenant is refused);
 *   A7 the frequency limit from the tenant policy (control: below the limit; after the window it is allowed again);
 *   A8 a confirmed send does not prohibit future communication (after the duplicate window);
 *   A9 fail-closed: an unreadable store refuses; the switch off reads nothing.
 * The tables + commit are the in-memory stand-in (helpers/outreachSafeguardFakeDb); the real function is proven on
 * PostgreSQL in realschema/outreach_recipient_safeguard.test.ts. The person resolution is the REAL contact-governance
 * resolution (resolveEngagementPersons) over the same stand-in.
 */
import { fakeDb, fakeRpc, fakeTable, liveReservations, resetFakeDb, setActionRow } from '../helpers/outreachSafeguardFakeDb';

jest.mock('../../db/writeOwner', () => {
  const h = jest.requireActual('../helpers/outreachSafeguardFakeDb');
  return { ownedDbTable: (t: string) => h.fakeTable(t), ownedDbRpc: (fn: string, a: Record<string, unknown>) => h.fakeRpc(fn, a) };
});
const audits: any[] = [];
jest.mock('../../services/auditLoggingService', () => ({ logAuditEvent: async (e: unknown) => { audits.push(e); } }));

import { checkOutreachSafeguard, outreachRefusalExecutionResult } from '../../services/outreachSafeguard/outreachSafeguard';
import * as safeguardModule from '../../services/outreachSafeguard/outreachSafeguard';
import { readFileSync } from 'fs';
import { join } from 'path';
import { canonicalProfileUrl, normalizeOutreachText, outreachMessageHash, recipientKey } from '../../services/outreachSafeguard/outreachSafeguardPolicy';

const ORG_A = '00000000-0000-4000-8000-0000000000a1';
const ORG_B = '00000000-0000-4000-8000-0000000000b1';
const THREAD_UUID = '11111111-1111-4111-8111-111111111111';
const PLATFORM_THREAD = '2-QUFBQTExMTFCQkJC';
const PROFILE = 'https://www.linkedin.com/in/Jane-Doe/';
let n = 0;
const uuid = () => `00000000-0000-4000-9000-${String(++n).padStart(12, '0')}`;
let clock = Date.parse('2026-05-02T09:00:00.000Z');
const advance = (s: number) => { clock += s * 1000; };

/** A DM as engagement/reply.ts builds it (thread URL target + stamped recipient). */
const replyDm = (text: string, over: Record<string, unknown> = {}) => ({
  id: uuid(), organization_id: ORG_A, platform: 'linkedin', action_type: 'dm',
  target_id: `https://www.linkedin.com/messaging/thread/${PLATFORM_THREAD}/`, suggested_text: text,
  metadata: { dm_thread_ready: true, dm_thread_url: `https://www.linkedin.com/messaging/thread/${PLATFORM_THREAD}/`, recipient_profile_url: PROFILE },
  ...over,
});
/** A DM as bulkEngagementService builds it (target = the inbound message's platform id). */
const bulkDm = (text: string, over: Record<string, unknown> = {}) => ({
  id: uuid(), organization_id: ORG_A, platform: 'linkedin', action_type: 'dm', target_id: 'urn:li:msg:inbound-1', suggested_text: text,
  metadata: { recipient_profile_url: 'https://linkedin.com/in/jane-doe' }, ...over,
});

const check = (action: any, source = 'manual', extra: Record<string, unknown> = {}) =>
  checkOutreachSafeguard({ action, source, executionMode: 'browser', ...extra }, { enforced: () => true, now: () => clock });
/** The extension result for an allowed action (what /api/extension/action-result leaves on the row). */
const deliver = (a: any, status: 'executed' | 'failed' | 'skipped' = 'executed', over: Record<string, unknown> = {}) =>
  setActionRow({ id: a.id, organization_id: a.organization_id, status, ...over });
const inbound = (text: string, atMs: number, org = ORG_A) => fakeDb.tables.engagement_messages.push({
  id: uuid(), organization_id: org, thread_id: THREAD_UUID, platform: 'linkedin', platform_message_id: `urn:li:msg:${n}`,
  direction: 'incoming', content: text, raw_payload: { sender_profile_url: PROFILE }, author_id: null,
  platform_created_at: new Date(atMs).toISOString(), created_at: new Date(atMs).toISOString(),
});

beforeEach(() => {
  resetFakeDb();
  fakeDb.now = () => clock;
  audits.length = 0;
  for (const org of [ORG_A, ORG_B]) {
    fakeDb.tables.engagement_threads.push({ id: org === ORG_A ? THREAD_UUID : '22222222-2222-4222-8222-222222222222', organization_id: org, platform_thread_id: PLATFORM_THREAD });
  }
  // the person's first message, long before any send
  inbound('Hi, can you share the deck?', clock - 86_400_000);
  fakeDb.tables.engagement_messages.push({ id: uuid(), organization_id: ORG_A, thread_id: THREAD_UUID, platform: 'linkedin', platform_message_id: 'urn:li:msg:inbound-1',
    direction: 'incoming', content: 'deck please', raw_payload: { sender_profile_url: PROFILE }, author_id: null,
    platform_created_at: new Date(clock - 86_000_000).toISOString(), created_at: new Date(clock - 86_000_000).toISOString() });
});

describe('message equivalence', () => {
  it('case, whitespace, soft hyphen, zero-width and NFKC forms are the same message; a different word is not', () => {
    const a = 'Sending those details across now.';
    expect(normalizeOutreachText('  SENDING those­ details​   across now.\n')).toBe(normalizeOutreachText(a));
    expect(outreachMessageHash(ORG_A, 'Ｓending those details across now.')).toBe(outreachMessageHash(ORG_A, a));
    expect(outreachMessageHash(ORG_A, 'Sending these details across now.')).not.toBe(outreachMessageHash(ORG_A, a));
    // tenant-salted: the same text in another tenant is a different hash (no cross-tenant correlation)
    expect(outreachMessageHash(ORG_B, a)).not.toBe(outreachMessageHash(ORG_A, a));
  });
});

describe('A1 equivalent messages from separate jobs', () => {
  it('a bulk job and a manual reply to the same person with equivalent text: the second is DUPLICATE_MESSAGE', async () => {
    const first = bulkDm('Sending those details across now.');
    expect(await check(first, 'bulk')).toMatchObject({ allowed: true, code: 'ALLOWED' });
    deliver(first);
    advance(300);
    const second = replyDm('  sending THOSE de­tails across now. ');
    const d = await check(second, 'manual');
    expect(d).toMatchObject({ allowed: false, code: 'DUPLICATE_MESSAGE', priorActionId: first.id });
    expect((d as any).message).toMatch(/already received this exact message/);
    expect(audits.at(-1).metadata).toMatchObject({ code: 'DUPLICATE_MESSAGE', action_id: second.id });
    expect(JSON.stringify(audits)).not.toMatch(/details|jane|QUFBQ/i); // no content, no identifiers
  });

  it('CONTROL: a genuinely different message from a human is allowed (and both count as sends)', async () => {
    const first = bulkDm('Sending those details across now.');
    await check(first, 'bulk'); deliver(first); advance(300);
    expect(await check(replyDm('Here is the deck link as promised.'), 'manual')).toMatchObject({ allowed: true, basis: 'human_message' });
    expect(liveReservations(ORG_A)).toHaveLength(2);
  });
});

describe('A2 concurrent duplicate creation', () => {
  it('8 simultaneous equivalent DMs (separate action ids) reserve exactly one send', async () => {
    const actions = Array.from({ length: 8 }, () => replyDm('Sending those details across now.'));
    const out = await Promise.all(actions.map((a) => check(a, 'manual')));
    expect(out.filter((d) => d.allowed)).toHaveLength(1);
    expect(out.filter((d) => !d.allowed).every((d) => d.code === 'RECIPIENT_SEND_IN_FLIGHT')).toBe(true);
    expect(liveReservations(ORG_A)).toHaveLength(1);
  });

  it('FAILING CONTROL: a read-then-insert commit (no conflict check) lets several through - the test detects the race', async () => {
    fakeDb.naiveCommit = true;
    const out = await Promise.all(Array.from({ length: 8 }, () => check(replyDm('Sending those details across now.'), 'manual')));
    expect(out.filter((d) => d.allowed).length).toBeGreaterThan(1);
  });

  it('the same action re-checked (executor, then hand-out, then a chain step) is the same send, not a duplicate', async () => {
    const a = replyDm('Sending those details across now.');
    expect(await check(a, 'manual')).toMatchObject({ allowed: true, code: 'ALLOWED' });
    setActionRow({ id: a.id, organization_id: ORG_A, status: 'pending' });
    expect(await check({ ...a, metadata: null }, 'extension_handout')).toMatchObject({ allowed: true, code: 'ALLOWED_SAME_ACTION' });
    expect(await check({ ...a, metadata: null }, 'extension_handout')).toMatchObject({ allowed: true, code: 'ALLOWED_SAME_ACTION' });
    expect(liveReservations(ORG_A)).toHaveLength(1);
  });

  it('a queued (pending) DM to the person holds any other send to them: RECIPIENT_SEND_IN_FLIGHT', async () => {
    const a = replyDm('First message');
    await check(a, 'manual'); setActionRow({ id: a.id, organization_id: ORG_A, status: 'pending' });
    expect(await check(replyDm('Another message'), 'manual')).toMatchObject({ allowed: false, code: 'RECIPIENT_SEND_IN_FLIGHT', priorActionId: a.id });
  });
});

describe('A3 approved follow-up', () => {
  it('an automated distinct follow-up within the gap needs explicit approval; with it, it is allowed', async () => {
    const first = bulkDm('Sending those details across now.');
    await check(first, 'bulk'); deliver(first); advance(3_600);
    const followUp = bulkDm('Just checking you received the details?');
    expect(await check(followUp, 'auto')).toMatchObject({ allowed: false, code: 'FOLLOW_UP_REQUIRES_APPROVAL' });
    const approved = bulkDm('Just checking you received the details?');
    expect(await check(approved, 'auto', { followUpApproved: true })).toMatchObject({ allowed: true, basis: 'approved_follow_up' });
  });

  it('CONTROL: an approved follow-up with the SAME text is still a duplicate', async () => {
    const first = bulkDm('Sending those details across now.');
    await check(first, 'bulk'); deliver(first); advance(3_600);
    expect(await check(bulkDm('Sending those details across now.'), 'auto', { followUpApproved: true }))
      .toMatchObject({ allowed: false, code: 'DUPLICATE_MESSAGE' });
  });
});

describe('A4 reply to a new inbound message', () => {
  it('after the person writes again, a reply (even the same short text) is allowed', async () => {
    const first = replyDm('Thanks!');
    await check(first, 'manual'); deliver(first); advance(600);
    inbound('One more question about pricing', clock); advance(60);
    expect(await check(replyDm('Thanks!'), 'manual')).toMatchObject({ allowed: true, basis: 'reply_to_new_inbound' });
  });

  it('CONTROL: without a new inbound the same text is refused', async () => {
    const first = replyDm('Thanks!');
    await check(first, 'manual'); deliver(first); advance(660);
    expect(await check(replyDm('Thanks!'), 'manual')).toMatchObject({ allowed: false, code: 'DUPLICATE_MESSAGE' });
  });

  it('CONTROL: our own sent text ingested back as an "incoming" row is not a new inbound', async () => {
    const first = replyDm('Thanks!');
    await check(first, 'manual'); deliver(first); advance(600);
    inbound('Thanks!', clock); advance(60); // the inbox sync mislabelled our own DM
    expect(await check(replyDm('Thanks!'), 'manual')).toMatchObject({ allowed: false, code: 'DUPLICATE_MESSAGE' });
  });

  it('an automated reply after a new inbound needs no follow-up approval', async () => {
    const first = bulkDm('Sending those details across now.');
    await check(first, 'bulk'); deliver(first); advance(600);
    inbound('Got it, and the price list?', clock); advance(60);
    expect(await check(bulkDm('Here is the price list.'), 'bulk')).toMatchObject({ allowed: true, basis: 'reply_to_new_inbound' });
  });
});

describe('A5 an uncertain outcome is never re-sent', () => {
  it('a prior with an unknown outcome blocks the same text - also after the duplicate window and after a new inbound', async () => {
    const first = replyDm('Sending those details across now.');
    await check(first, 'manual');
    deliver(first, 'skipped', { skip_reason: 'OUTCOME_UNKNOWN' });
    advance(8 * 86_400);
    inbound('Hello?', clock); advance(60);
    expect(await check(replyDm('Sending those details across now.'), 'manual'))
      .toMatchObject({ allowed: false, code: 'PRIOR_SEND_OUTCOME_UNKNOWN', priorActionId: first.id });
  });

  it('a pre-W1 extension "failed" with an uncertain code is uncertain too', async () => {
    const first = replyDm('Sending those details across now.');
    await check(first, 'manual');
    deliver(first, 'failed', { execution_result: { source: 'extension', error: 'TIMEOUT', response: {} } });
    advance(600);
    expect(await check(replyDm('Sending those details across now.'), 'manual')).toMatchObject({ code: 'PRIOR_SEND_OUTCOME_UNKNOWN' });
  });

  it('CONTROL: a proven-unsent prior (a definite pre-click failure) is released and does not block', async () => {
    const first = replyDm('Sending those details across now.');
    await check(first, 'manual');
    deliver(first, 'failed', { execution_result: { source: 'extension', error: 'COMPOSER_NOT_FOUND', response: {} } });
    advance(600);
    expect(await check(replyDm('Sending those details across now.'), 'manual')).toMatchObject({ allowed: true, basis: 'first_contact' });
    expect(fakeDb.tables.outreach_recipient_sends.find((r) => r.action_id === first.id)).toMatchObject({ released_at: expect.any(String), release_reason: 'action_not_sent' });
  });
});

describe('A6 tenant isolation', () => {
  it("tenant A's sends to an identical person never count for tenant B", async () => {
    const a = replyDm('Sending those details across now.');
    await check(a, 'manual'); deliver(a); advance(60);
    expect(await check(replyDm('Sending those details across now.', { organization_id: ORG_B }), 'manual')).toMatchObject({ allowed: true, basis: 'first_contact' });
  });

  it('CONTROL: the same tenant is refused', async () => {
    const a = replyDm('Sending those details across now.');
    await check(a, 'manual'); deliver(a); advance(60);
    expect(await check(replyDm('Sending those details across now.'), 'manual')).toMatchObject({ allowed: false, code: 'DUPLICATE_MESSAGE' });
  });
});

describe('A7 frequency limit (tenant policy)', () => {
  it('max 3 per 24h: the 4th distinct message is refused with a retry time; after the window it is allowed again', async () => {
    fakeDb.tables.outreach_recipient_policies.push({ organization_id: ORG_A, max_sends_per_window: 3, frequency_window_seconds: 86_400 });
    for (const t of ['one', 'two', 'three']) {
      const a = replyDm(`message ${t}`);
      expect(await check(a, 'manual')).toMatchObject({ allowed: true });
      deliver(a); advance(600);
    }
    const d = await check(replyDm('message four'), 'manual');
    expect(d).toMatchObject({ allowed: false, code: 'FREQUENCY_LIMIT' });
    expect(Date.parse((d as any).retryAfter)).toBeGreaterThan(clock);
    advance(86_400);
    expect(await check(replyDm('message four'), 'manual')).toMatchObject({ allowed: true });
  });

  it('CONTROL: with the default policy (10 / 24h) the 4th is allowed', async () => {
    for (const t of ['one', 'two', 'three', 'four']) {
      const a = replyDm(`message ${t}`);
      expect(await check(a, 'manual')).toMatchObject({ allowed: true });
      deliver(a); advance(600);
    }
  });

  it('a tenant row outside the safe bounds is clamped (max 0 -> 1), never disables the limit', async () => {
    fakeDb.tables.outreach_recipient_policies.push({ organization_id: ORG_A, max_sends_per_window: 0 });
    const a = replyDm('one'); await check(a, 'manual'); deliver(a); advance(60);
    expect(await check(replyDm('two'), 'manual')).toMatchObject({ allowed: false, code: 'FREQUENCY_LIMIT' });
  });
});

describe('A8 a confirmed send never prohibits future communication permanently', () => {
  it('the same text after the duplicate window (7 days default) is allowed', async () => {
    const a = replyDm('Sending those details across now.');
    await check(a, 'manual'); deliver(a);
    advance(7 * 86_400 + 60);
    expect(await check(replyDm('Sending those details across now.'), 'manual')).toMatchObject({ allowed: true, basis: 'outside_windows' });
  });
});

describe('A9 fail-closed and the switch', () => {
  it('an unreadable ledger / action store / commit refuses OUTREACH_SAFEGUARD_UNAVAILABLE', async () => {
    fakeDb.failures.outreach_recipient_sends = { message: 'permission denied' };
    expect(await check(replyDm('x'), 'manual')).toMatchObject({ allowed: false, code: 'OUTREACH_SAFEGUARD_UNAVAILABLE', reason: 'ledger_unreadable' });
    resetFakeDb(); fakeDb.now = () => clock;
    fakeDb.rpcFailure = { message: 'function does not exist' };
    expect(await check(replyDm('x'), 'manual')).toMatchObject({ allowed: false, code: 'OUTREACH_SAFEGUARD_UNAVAILABLE', reason: 'commit_failed' });
  });

  it('a prior whose action row cannot be read refuses (never treated as unsent)', async () => {
    const a = replyDm('x'); await check(a, 'manual'); deliver(a);
    fakeDb.failures.community_ai_actions = { message: 'timeout' };
    expect(await check(replyDm('y'), 'manual')).toMatchObject({ allowed: false, code: 'OUTREACH_SAFEGUARD_UNAVAILABLE', reason: 'prior_actions_unreadable' });
  });

  it('CONTROL: switch off -> ENFORCEMENT_OFF and nothing is read or written', async () => {
    fakeDb.failures.outreach_recipient_sends = { message: 'would fail' };
    const d = await checkOutreachSafeguard({ action: replyDm('x'), source: 'manual', executionMode: 'browser' }, { enforced: () => false });
    expect(d).toEqual({ allowed: true, code: 'ENFORCEMENT_OFF' });
    expect(fakeDb.tables.outreach_recipient_sends).toHaveLength(0);
  });

  it('not governed: a comment reply, an inbox sync row (no text), the simulation lane', async () => {
    expect(await check({ ...replyDm('x'), action_type: 'reply' })).toMatchObject({ code: 'NOT_GOVERNED' });
    expect(await check({ ...replyDm(''), suggested_text: null })).toMatchObject({ code: 'NOT_GOVERNED' });
    expect(await checkOutreachSafeguard({ action: replyDm('x'), source: 'manual', executionMode: 'manual' }, { enforced: () => true })).toMatchObject({ code: 'NOT_GOVERNED' });
  });

  it('the env switch is exact: only "true" enforces', async () => {
    const { isOutreachSafeguardEnforced } = await import('../../services/outreachSafeguard/outreachSafeguard');
    const prev = process.env.OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED;
    try {
      process.env.OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED = 'TRUE';
      expect(isOutreachSafeguardEnforced()).toBe(false);
      process.env.OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED = 'true';
      expect(isOutreachSafeguardEnforced()).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED; else process.env.OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED = prev;
    }
  });
});

describe('review R-5: a prior whose action row is missing is NOT proven unsent', () => {
  it('a reservation without its community_ai_actions row blocks the same text (PRIOR_SEND_OUTCOME_UNKNOWN) and is not released', async () => {
    const first = replyDm('Sending those details across now.');
    expect(await check(first, 'manual')).toMatchObject({ allowed: true });
    // no setActionRow: the row the reservation points at is absent
    advance(600);
    expect(await check(replyDm('Sending those details across now.'), 'manual'))
      .toMatchObject({ allowed: false, code: 'PRIOR_SEND_OUTCOME_UNKNOWN', priorActionId: first.id });
    expect(fakeDb.tables.outreach_recipient_sends.find((r) => r.action_id === first.id && r.decision === 'allowed'))
      .toMatchObject({ released_at: null });
  });

  it('CONTROL: the same prior with a present, proven-unsent row is released and does not block', async () => {
    const first = replyDm('Sending those details across now.');
    await check(first, 'manual');
    deliver(first, 'failed', { execution_result: { source: 'extension', error: 'COMPOSER_NOT_FOUND', response: {} } });
    advance(600);
    expect(await check(replyDm('Sending those details across now.'), 'manual')).toMatchObject({ allowed: true });
  });
});

describe('review R-6: no identity of the recipient is ever dropped', () => {
  const GROUP = '44444444-4444-4444-8444-444444444444';
  const GROUP_PT = '2-R1JPVVBUSFJFQUQ5OQ';
  /** A group thread with `n` participants (each a distinct person the DM reaches). */
  function groupThread(n: number): string[] {
    fakeDb.tables.engagement_threads.push({ id: GROUP, organization_id: ORG_A, platform_thread_id: GROUP_PT });
    const urls: string[] = [];
    for (let i = 0; i < n; i += 1) {
      const url = `https://www.linkedin.com/in/participant-${i}`;
      urls.push(url);
      fakeDb.tables.engagement_messages.push({
        id: uuid(), organization_id: ORG_A, thread_id: GROUP, platform: 'linkedin', platform_message_id: `urn:li:msg:g-${i}`,
        direction: 'incoming', content: `hello ${i}`, raw_payload: { sender_profile_url: url }, author_id: null,
        platform_created_at: new Date(clock - 90_000_000 - i).toISOString(), created_at: new Date(clock - 90_000_000 - i).toISOString(),
      });
    }
    return urls;
  }
  const groupDm = (text: string) => ({
    id: uuid(), organization_id: ORG_A, platform: 'linkedin', action_type: 'dm',
    target_id: `https://www.linkedin.com/messaging/thread/${GROUP_PT}/`, suggested_text: text, metadata: null,
  });

  it('20 identities: a prior send recorded under the LAST-sorting person key (rank >= 20) is still found', async () => {
    const urls = groupThread(20);
    const lastKey = urls.map((u) => recipientKey('linkedin', 'person_url', canonicalProfileUrl(u) as string)).sort().at(-1) as string;
    const priorId = uuid();
    const text = 'Sending those details across now.';
    fakeDb.tables.outreach_recipient_sends.push({
      id: uuid(), organization_id: ORG_A, channel: 'linkedin', action_id: priorId, recipient_keys: [lastKey],
      message_hash: outreachMessageHash(ORG_A, text), source: 'manual', decision: 'allowed', code: 'ALLOWED_FIRST_CONTACT',
      created_at: new Date(clock - 600_000).toISOString(), released_at: null, release_reason: null,
    });
    setActionRow({ id: priorId, organization_id: ORG_A, status: 'executed' });
    expect(await check(groupDm(text), 'manual')).toMatchObject({ allowed: false, code: 'DUPLICATE_MESSAGE', priorActionId: priorId });
  });

  it('CONTROL: without that prior the same DM is allowed (all identities are reserved, none truncated)', async () => {
    groupThread(20);
    const a = groupDm('Sending those details across now.');
    expect(await check(a, 'manual')).toMatchObject({ allowed: true });
    expect(liveReservations(ORG_A)[0].recipient_keys.length).toBeGreaterThanOrEqual(20);
  });

  it('more than 64 identities is refused OUTREACH_SAFEGUARD_UNAVAILABLE, never truncated', async () => {
    groupThread(70);
    expect(await check(groupDm('hello all'), 'manual'))
      .toMatchObject({ allowed: false, code: 'OUTREACH_SAFEGUARD_UNAVAILABLE', reason: 'too_many_recipient_identities' });
    expect(liveReservations(ORG_A)).toHaveLength(0);
  });
});

describe('review N-2: every UNAVAILABLE reason is classified, and the executor follows the class', () => {
  const src = readFileSync(join(__dirname, '../../services/outreachSafeguard/outreachSafeguard.ts'), 'utf8');
  // every quoted reason inside an unavailable(...) call (a ternary names two)
  const reasons = [...new Set([...src.matchAll(/unavailable\(([^;]*?)\);/g)].flatMap((m) => [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1])))];

  it('every reason the module can return is in exactly one class (deterministic | transient)', () => {
    const det = (safeguardModule as any).OUTREACH_UNAVAILABLE_DETERMINISTIC as Set<string>;
    const tra = (safeguardModule as any).OUTREACH_UNAVAILABLE_TRANSIENT as Set<string>;
    expect(reasons.length).toBeGreaterThanOrEqual(10);
    for (const r of reasons) expect(Number(det.has(r)) + Number(tra.has(r))).toBe(1);
  });

  it('executor: a deterministic reason is terminal skipped; a transient one is retryable failed', async () => {
    fakeDb.failures.outreach_recipient_sends = { message: 'timeout' };
    const transient = await check(replyDm('x'), 'manual');
    expect(transient).toMatchObject({ code: 'OUTREACH_SAFEGUARD_UNAVAILABLE', deterministic: false });
    expect(outreachRefusalExecutionResult(transient as any)).toMatchObject({ status: 'failed' });
    const det = await check({ ...replyDm('x'), id: 'not-a-uuid' }, 'manual');
    expect(det).toMatchObject({ code: 'OUTREACH_SAFEGUARD_UNAVAILABLE', reason: 'invalid_request', deterministic: true });
    expect(outreachRefusalExecutionResult(det as any)).toMatchObject({ status: 'skipped', reason: 'OUTREACH_SAFEGUARD_UNAVAILABLE' });
  });
});

describe('review M-3: a reason that a later retry could change is TRANSIENT', () => {
  const threadKey = () => recipientKey('linkedin', 'platform_thread', PLATFORM_THREAD);
  function crowdLedger(n: number) {
    for (let i = 0; i < n; i += 1) {
      fakeDb.tables.outreach_recipient_sends.push({
        id: uuid(), organization_id: ORG_A, channel: 'linkedin', action_id: uuid(), recipient_keys: [threadKey()],
        message_hash: outreachMessageHash(ORG_A, `m${i}`), source: 'manual', decision: 'allowed', code: 'ALLOWED_FIRST_CONTACT',
        created_at: new Date(clock - 60_000 - i).toISOString(), released_at: null, release_reason: null,
      });
    }
  }

  it('history_too_large (> 200 live reservations) is transient: the executor answer is retryable failed', async () => {
    crowdLedger(201);
    const d = await check(replyDm('hello'), 'manual');
    expect(d).toMatchObject({ code: 'OUTREACH_SAFEGUARD_UNAVAILABLE', reason: 'history_too_large', deterministic: false });
    expect(outreachRefusalExecutionResult(d as any)).toMatchObject({ status: 'failed' });
  });

  it('recipient_unresolved is deterministic ONLY with no lookup input at all (no target, no metadata thread)', async () => {
    const d = await check({ ...replyDm('hello'), target_id: null, metadata: null }, 'manual');
    expect(d).toMatchObject({ code: 'OUTREACH_SAFEGUARD_UNAVAILABLE', reason: 'recipient_unresolved', deterministic: true });
    expect(outreachRefusalExecutionResult(d as any)).toMatchObject({ status: 'skipped' });
  });
});

describe('lost-response: the safeguard never refuses an action over its OWN earlier send', () => {
  it('an action already reserved, whose own row is now skipped / OUTCOME_UNKNOWN, answers ALLOWED_SAME_ACTION (no refusal row, no settle)', async () => {
    const a = replyDm('Sending those details across now.');
    await check(a, 'manual');
    deliver(a, 'skipped', { skip_reason: 'OUTCOME_UNKNOWN' });
    const before = fakeDb.tables.outreach_recipient_sends.length;
    expect(await check(a, 'manual')).toMatchObject({ allowed: true, code: 'ALLOWED_SAME_ACTION' });
    expect(fakeDb.tables.outreach_recipient_sends.length).toBe(before);
  });
});

export {};
