/**
 * Review4 F-1: an outcome the EXTENSION reported (W1: skipped / OUTCOME_UNKNOWN
 * written by pages/api/extension/action-result.ts, or a pre-W1 uncertain
 * 'failed') has no lease left - the terminal persist cleared it - but the
 * extension handler that timed out may still act in its tab. "Not on the
 * platform" (not_sent / skipped) on such a row waits out the same 24 h cut-off
 * as an extension claim, measured from updated_at, and the CAS re-checks it.
 * CONTROL: a non-extension (RPA / executor) outcome-unknown row is resolvable
 * immediately, as before.
 * Real service over an in-memory table whose reads and updates apply every filter.
 */
type Row = Record<string, any>;
const db = { actions: [] as Row[] };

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

import { resolveOutcomeUnknownAction } from '../../services/communityAiOutcomeResolution';
import { classifyPersistedCertainty } from '../../services/communityAiPersistedStatus';

const ORG = 'org-1';
const NOTE = 'Checked the LinkedIn thread: nothing was posted.';
const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** Exactly what action-result.ts persists for an uncertain extension report (W1). */
const w1Row = (over: Row = {}): Row => ({
  id: 'act-1', organization_id: ORG, status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN', execution_mode: 'browser',
  execution_result: {
    ok: false, status: 'skipped', reason: 'OUTCOME_UNKNOWN', execution_mode: 'browser', source: 'extension',
    response: { source: 'extension', confirmed: false, error_code: 'TIMEOUT', outcome_unknown: true },
    error: 'TIMEOUT',
  },
  dispatch_lease_id: null, dispatch_lease_holder_id: null, dispatch_lease_expires_at: null, dispatch_acknowledged_at: null,
  updated_at: ago(1 * HOUR), ...over,
});
const resolve = (over: Row = {}) =>
  resolveOutcomeUnknownAction({ organizationId: ORG, actionId: 'act-1', leaseId: null, resolution: 'not_sent', note: NOTE, actorUserId: 'op-1', ...over } as any);

beforeEach(() => { db.actions = []; });

describe('F-1: an extension-reported outcome waits out the 24 h not-sent cut-off', () => {
  it('the scenario exists: a W1 row has no lease and classifies outcome_unknown', () => {
    const r = w1Row();
    expect(r.dispatch_lease_id).toBeNull();
    expect(classifyPersistedCertainty(r)).toBe('outcome_unknown');
  });

  it.each(['not_sent', 'skipped'])('%s 1 h after the W1 report -> too_early, row untouched', async (resolution) => {
    db.actions = [w1Row()];
    const before = JSON.parse(JSON.stringify(db.actions[0]));
    const r = await resolve({ resolution });
    expect(r.status).toBe('too_early');
    expect((r as any).not_before).toBe(new Date(Date.parse(before.updated_at) + 24 * HOUR).toISOString());
    expect(db.actions[0]).toEqual(before);
  });

  it('a pre-W1 uncertain extension "failed" row (TIMEOUT) is held the same way', async () => {
    db.actions = [w1Row({ status: 'failed', skip_reason: null, execution_result: { source: 'extension', response: { error_code: 'TIMEOUT' }, error: 'TIMEOUT' } })];
    expect(classifyPersistedCertainty(db.actions[0])).toBe('outcome_unknown');
    expect((await resolve()).status).toBe('too_early');
    expect(db.actions[0].status).toBe('failed');
  });

  it('executed (the operator SAW it on the platform) is not held', async () => {
    db.actions = [w1Row()];
    const r = await resolve({ resolution: 'executed', platformId: 'urn:li:msg:1' });
    expect(r.status).toBe('resolved');
    expect(db.actions[0].status).toBe('executed');
  });

  it('after 24 h the not-sent resolution is accepted', async () => {
    db.actions = [w1Row({ updated_at: ago(25 * HOUR) })];
    const r = await resolve();
    expect(r.status).toBe('resolved');
    expect(db.actions[0]).toMatchObject({ status: 'failed', skip_reason: null });
  });

  it('the DB CAS re-checks the cut-off: the row was touched after the read -> changed, nothing written', async () => {
    db.actions = [w1Row({ updated_at: ago(25 * HOUR) })];
    const fresh = ago(1000);
    const r = await resolve({
      beforeWrite: async () => { db.actions[0].updated_at = fresh; return true; },
    });
    expect(r.status).toBe('changed');
    expect(db.actions[0]).toMatchObject({ status: 'skipped', skip_reason: 'OUTCOME_UNKNOWN', updated_at: fresh });
  });

  it('CONTROL: a non-extension (RPA / executor) outcome-unknown row is resolvable not_sent immediately', async () => {
    db.actions = [w1Row({ execution_result: { ok: false, status: 'skipped', reason: 'OUTCOME_UNKNOWN', source: 'executor', response: {} } })];
    expect(classifyPersistedCertainty(db.actions[0])).toBe('outcome_unknown');
    const r = await resolve();
    expect(r.status).toBe('resolved');
    expect(db.actions[0].status).toBe('failed');
  });
});
