/**
 * G delta (revocation): a REVOKED session's outcome report on an intermediate chain step stops the chain with reason
 * SESSION_REVOKED (not MEMBERSHIP_INACTIVE); CONTROL: a membership denial still reports MEMBERSHIP_INACTIVE.
 * Harness copied from extensionActionResultLateReportF4.test.ts.
 *
 * (original header) Review F-4: /api/extension/action-result refused LEASE_EXPIRED even though,
 * since R3, a lapsed lease is never re-claimed (every hand-out and claim needs
 * dispatch_lease_id IS NULL; the reaper keeps a claimed pending+browser row
 * leased). The row therefore still carries exactly the reporter's lease id +
 * holder, and its late result — the only evidence of what happened — was
 * discarded, leaving the row "claimed / delivery unknown" forever.
 *
 * The REAL route and the REAL persistExecutionResult run over one in-memory
 * table whose update applies every filter (id, status, lease id, holder).
 */
import { createHash } from 'crypto';

type Row = Record<string, any>;
const db: Record<string, Row[]> = { community_ai_actions: [] };

function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let patch: Row | null = null;
  let inserting = false;
  const rows = () => (db[table] ??= []);
  const run = () => {
    if (inserting) return [];
    const hits = rows().filter((r) => filters.every((f) => f(r)));
    if (patch) for (const h of hits) Object.assign(h, patch);
    return hits;
  };
  const q: any = {
    select: () => q,
    insert: (r: Row | Row[]) => { inserting = true; rows().push(...(Array.isArray(r) ? r : [r])); return q; },
    update: (p: Row) => { patch = p; return q; },
    eq: (k: string, v: unknown) => { filters.push((r) => r[k] === v); return q; },
    in: (k: string, v: unknown[]) => { filters.push((r) => v.includes(r[k])); return q; },
    is: (k: string, v: unknown) => { filters.push((r) => (r[k] ?? null) === v); return q; },
    order: () => q,
    limit: () => q,
    maybeSingle: async () => { const h = run(); return { data: h[0] ? { ...h[0] } : null, error: null }; },
    single: async () => { const h = run(); return { data: h[0] ? { ...h[0] } : null, error: null }; },
    then: (ok: any, ko: any) => Promise.resolve().then(() => ({ data: run().map((r) => ({ ...r })), error: null })).then(ok, ko),
  };
  return q;
}
jest.mock('@/backend/db/supabaseClient', () => ({ supabase: { from: (t: string) => query(t) } }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => query(t) } }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => query(t) }));
jest.mock('@/backend/db/writeOwner', () => ({ ownedDbTable: (t: string) => query(t) }));

const ORG = 'org-1';
let session = { userId: 'user-1', orgId: ORG, hmacNonce: 'nonce-A' };
let mockReportOnlyReason: string = 'session_revoked';
jest.mock('@/backend/middleware/extensionAuthMiddleware', () => ({
  requireExtensionAuth: async () => ({ session, membership: 'report-only', reportOnlyReason: mockReportOnlyReason }),
}));
jest.mock('@/backend/middleware/extensionRawBody', () => ({ withExtensionRawBody: (h: unknown) => h }));
jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));
jest.mock('@/backend/services/extensionReliabilityService', () => ({ recordOutcome: jest.fn() }));
jest.mock('@/backend/services/engagementOutboundMirrorService', () => ({ mirrorOutboundDmAction: jest.fn(async () => ({})) }));

import handler from '../../../pages/api/extension/action-result';

const holderFor = (s: { userId: string; orgId: string; hmacNonce: string }) =>
  createHash('sha256').update(`lease-holder:${s.userId}:${s.orgId}:${s.hmacNonce}`).digest('hex').slice(0, 32);
const HOLDER_A = holderFor({ userId: 'user-1', orgId: ORG, hmacNonce: 'nonce-A' });
const past = () => new Date(Date.now() - 10 * 60_000).toISOString();
const future = () => new Date(Date.now() + 10 * 60_000).toISOString();

const seed = (over: Row = {}) => {
  db.community_ai_actions = [{
    id: 'cmd-1', organization_id: ORG, status: 'pending', execution_mode: 'browser', platform: 'linkedin',
    action_type: 'like', target_id: 'urn:li:activity:1', dispatch_lease_id: 'lease-A', dispatch_lease_holder_id: HOLDER_A,
    dispatch_lease_expires_at: past(), dispatch_acknowledged_at: past(), idempotency_key: null,
    execution_correlation_id: null, command_chain: null, command_chain_index: 0,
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
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('chain stop reason for a report-only session', () => {
  const chained = () => seed({ dispatch_lease_expires_at: future(), command_chain: [{ action_type: 'like' }, { action_type: 'reply' }], command_chain_index: 0 });
  it('a REVOKED session: CHAIN_STOPPED_SESSION_REVOKED, row failed with that reason, no next step handed out', async () => {
    mockReportOnlyReason = 'session_revoked';
    const row = chained();
    const res = await report({ commandId: 'cmd-1', leaseId: 'lease-A', status: 'success', result: { confirmed: true } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ chain_stopped: true, error: 'CHAIN_STOPPED_SESSION_REVOKED' });
    expect(row.status).toBe('failed');
    expect(JSON.stringify(row)).toContain('SESSION_REVOKED');
  });
  it('CONTROL: a membership denial still reports CHAIN_STOPPED_MEMBERSHIP_INACTIVE', async () => {
    mockReportOnlyReason = 'membership_inactive';
    chained();
    const res = await report({ commandId: 'cmd-1', leaseId: 'lease-A', status: 'success', result: { confirmed: true } });
    expect(res.body).toMatchObject({ chain_stopped: true, error: 'CHAIN_STOPPED_MEMBERSHIP_INACTIVE' });
  });
});
