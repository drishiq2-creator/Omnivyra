/**
 * Review2 S1-2: an extension's late result for a row an OPERATOR already
 * resolved (resolve-outcome) was silently dropped by /api/extension/action-result
 * ("idempotent no-op: command already terminal"). If the operator said not_sent
 * (failed) and the extension had in fact sent, the row stayed re-sendable
 * (confirmed_not_sent) and the evidence was lost.
 *
 * Fix: the result is recorded on the row (execution_result.late_extension_results)
 * and audited; the status never changes; a reported success makes the row
 * sent_unconfirmed. Only the reporter of the exact lease the operator resolved.
 * REAL route + REAL recorder over an in-memory table whose update applies every filter.
 */
import { createHash } from 'crypto';

type Row = Record<string, any>;
const db: Record<string, Row[]> = { community_ai_actions: [] };

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let patch: Row | null = null;
  const rows = () => (db[table] ??= []);
  const run = () => {
    const hits = rows().filter((r) => filters.every((f) => f(r)));
    if (patch) for (const h of hits) Object.assign(h, JSON.parse(JSON.stringify(patch)));
    return hits;
  };
  const q: any = {
    select: () => q,
    insert: () => q,
    update: (p: Row) => { patch = p; return q; },
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
    in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return q; },
    is: (k: string, v: unknown) => { filters.push((r) => (r[k] ?? null) === v); return q; },
    order: () => q,
    limit: () => q,
    maybeSingle: async () => { const h = run(); return { data: h[0] ? JSON.parse(JSON.stringify(h[0])) : null, error: null }; },
    single: async () => { const h = run(); return { data: h[0] ? JSON.parse(JSON.stringify(h[0])) : null, error: null }; },
    then: (ok: any, ko: any) => Promise.resolve().then(() => ({ data: run().map((r) => ({ ...r })), error: null })).then(ok, ko),
  };
  return q;
}
jest.mock('@/backend/db/supabaseClient', () => ({ supabase: { from: (t: string) => query(t) } }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => query(t) } }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => query(t) }));
jest.mock('@/backend/db/writeOwner', () => ({ ownedDbTable: (t: string) => query(t) }));
const audits: Row[] = [];
jest.mock('../../services/auditLoggingService', () => ({ logAuditEvent: jest.fn(async (e: Row) => { audits.push(e); }) }));

const ORG = 'org-1';
let session = { userId: 'user-1', orgId: ORG, hmacNonce: 'nonce-A' };
jest.mock('@/backend/middleware/extensionAuthMiddleware', () => ({
  requireExtensionAuth: async () => ({ session, membership: 'active' }),
}));
jest.mock('@/backend/middleware/extensionRawBody', () => ({ withExtensionRawBody: (h: unknown) => h }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('@/backend/services/extensionReliabilityService', () => ({ recordOutcome: jest.fn() }));
jest.mock('@/backend/services/engagementOutboundMirrorService', () => ({ mirrorOutboundDmAction: jest.fn(async () => ({})) }));

import handler from '../../../pages/api/extension/action-result';
import { classifyPersistedCertainty, mayAutoResend } from '../../services/communityAiPersistedStatus';

const holderFor = (s: { userId: string; orgId: string; hmacNonce: string }) =>
  createHash('sha256').update(`lease-holder:${s.userId}:${s.orgId}:${s.hmacNonce}`).digest('hex').slice(0, 32);
const HOLDER_A = holderFor({ userId: 'user-1', orgId: ORG, hmacNonce: 'nonce-A' });

/** A row the operator resolved as not_sent (failed) from an expired extension claim of HOLDER_A / lease-A. */
const seedResolved = (over: Row = {}) => {
  db.community_ai_actions = [{
    id: 'cmd-1', organization_id: ORG, status: 'failed', execution_mode: 'browser', platform: 'linkedin',
    action_type: 'dm', target_id: 'urn:li:dm:1', skip_reason: null, dispatch_lease_id: null, dispatch_lease_holder_id: null,
    dispatch_lease_expires_at: null, idempotency_key: null, execution_correlation_id: null, command_chain: null, command_chain_index: 0,
    execution_result: {
      ok: false, status: 'failed', source: 'operator_resolution', resolution: 'not_sent', error: 'OPERATOR_CONFIRMED_NOT_SENT',
      previous: { status: 'pending', lease_id: 'lease-A', lease_holder: HOLDER_A },
    },
    ...over,
  }];
  return db.community_ai_actions[0];
};

async function report(body: Row) {
  const res: any = { statusCode: 0, body: null };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = b; return res; };
  res.setHeader = () => res;
  await (handler as any)({ method: 'POST', headers: {}, body }, res);
  return res;
}

beforeEach(() => {
  session = { userId: 'user-1', orgId: ORG, hmacNonce: 'nonce-A' };
  audits.length = 0;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('S1-2: a late extension result after an operator resolution is recorded, never dropped', () => {
  it('the scenario exists: an operator-resolved not_sent row reads confirmed_not_sent (re-sendable)', () => {
    const row = seedResolved();
    expect(classifyPersistedCertainty(row)).toBe('confirmed_not_sent');
    expect(mayAutoResend(classifyPersistedCertainty(row))).toBe(true);
  });

  it('late SUCCESS on the resolved lease: recorded as evidence + audited; status stays failed; row becomes sent_unconfirmed (never re-sent)', async () => {
    const row = seedResolved();
    const res = await report({ commandId: 'cmd-1', leaseId: 'lease-A', status: 'success', result: { confirmed: true, platform_id: 'urn:li:msg:9' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true, operator_resolved: true, late_result_recorded: true, conflicts_with_resolution: true });
    expect(row.status).toBe('failed');
    expect(row.execution_result.late_extension_results).toEqual([
      expect.objectContaining({ reported_status: 'success', confirmed: true, platform_id: 'urn:li:msg:9', conflicts_with_resolution: true }),
    ]);
    expect(row.execution_result.source).toBe('operator_resolution');
    expect(classifyPersistedCertainty(row)).toBe('sent_unconfirmed');
    expect(mayAutoResend(classifyPersistedCertainty(row))).toBe(false);
    expect(audits).toEqual([expect.objectContaining({ companyId: ORG, metadata: expect.objectContaining({ action_id: 'cmd-1', conflict: true, recorded: true }) })]);
  });

  it('late FAILED report agreeing with not_sent: recorded, no conflict, still confirmed_not_sent', async () => {
    const row = seedResolved();
    const res = await report({ commandId: 'cmd-1', leaseId: 'lease-A', status: 'failed', result: { error_code: 'RECIPIENT_NOT_FOUND' } });
    expect(res.body).toMatchObject({ late_result_recorded: true, conflicts_with_resolution: false });
    expect(row.execution_result.late_extension_results).toHaveLength(1);
    expect(classifyPersistedCertainty(row)).toBe('confirmed_not_sent');
  });

  it('CONTROL: a different lease id / another session is NOT recorded (row unchanged)', async () => {
    const row = seedResolved();
    const before = JSON.parse(JSON.stringify(row));
    expect((await report({ commandId: 'cmd-1', leaseId: 'lease-OTHER', status: 'success', result: { confirmed: true } })).body.late_result_recorded).toBeUndefined();
    session = { userId: 'user-1', orgId: ORG, hmacNonce: 'nonce-B' };
    expect((await report({ commandId: 'cmd-1', leaseId: 'lease-A', status: 'success', result: { confirmed: true } })).body.late_result_recorded).toBeUndefined();
    expect(row).toEqual(before);
    expect(audits).toHaveLength(0);
  });

  it('CONTROL: a terminal row NOT resolved by an operator keeps the plain idempotent answer', async () => {
    const row = seedResolved({ execution_result: { ok: false, status: 'failed', source: 'extension' } });
    const before = JSON.parse(JSON.stringify(row));
    const res = await report({ commandId: 'cmd-1', leaseId: 'lease-A', status: 'success', result: { confirmed: true } });
    expect(res.body).toEqual({ success: true, idempotent: true, status: 'failed' });
    expect(row).toEqual(before);
  });
});
