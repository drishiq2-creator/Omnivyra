/**
 * G pass (a) round 3 N5 (2026-12-09): a BEHAVIOUR model for tokenStore.dualWriteSocialAccount's relaxed lookup
 * (round 2 NB-6), not just a pin of the filter string. The DB double EVALUATES eq / or(is.null, not.like) / order
 * desc / limit with SQL semantics (NULL NOT LIKE x is NULL -> excluded by a bare not-like; the or() keeps NULL rows).
 * Real dualWriteSocialAccount; only the DB, the TPIG gate and token encryption are fixtures.
 */
export {};

type Row = Record<string, any>;
let rows: Row[] = [];
const updatedIds: string[] = [];
const inserted: Row[] = [];

jest.mock('@/config', () => ({ config: { ENCRYPTION_KEY: '0'.repeat(64) } }));
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('../../lib/encryption', () => ({ encrypt: (v: string) => v, decrypt: (v: string) => v }), { virtual: true });
jest.mock('../../services/tpig/integrationGate', () => ({
  assertIntegrationAgreements: jest.fn(async () => undefined),
  socialProviderKey: (p: string) => `social:${p}`,
}));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: () => {
    const preds: Array<(r: Row) => boolean> = [];
    let orderDesc: string | null = null;
    let patch: Row | null = null;
    const match = () => rows.filter((r) => preds.every((p) => p(r)))
      .sort((a, b) => (orderDesc ? String(b[orderDesc]).localeCompare(String(a[orderDesc])) : 0));
    const b: any = {
      select: () => b, limit: () => b,
      eq: (k: string, v: unknown) => { preds.push((r) => r[k] === v); return b; },
      or: (expr: string) => {
        const m = /^(\w+)\.is\.null,(\w+)\.not\.like\.(.+)$/.exec(expr);
        if (!m || m[1] !== m[2]) throw new Error(`unmodelled or ${expr}`);
        const prefix = m[3].replace(/%$/, '');
        preds.push((r) => r[m[1]] == null || !String(r[m[1]]).startsWith(prefix));
        return b;
      },
      not: (k: string, op: string, v: string) => {
        if (op !== 'like') throw new Error(`unmodelled not ${op}`);
        const prefix = v.replace(/%$/, '');
        preds.push((r) => typeof r[k] === 'string' && !r[k].startsWith(prefix)); // SQL: NULL excluded
        return b;
      },
      order: (k: string, o: { ascending: boolean }) => { if (!o.ascending) orderDesc = k; return b; },
      maybeSingle: async () => ({ data: match()[0] ?? null, error: null }),
      update: (p: Row) => { patch = p; return b; },
      then: (ok: any, ko: any) => {
        if (patch) for (const r of match()) { updatedIds.push(r.id); Object.assign(r, patch); }
        return Promise.resolve({ data: null, error: null }).then(ok, ko);
      },
      insert: (p: Row) => {
        const row = { ...p, id: `new-${inserted.length + 1}` };
        inserted.push(row); rows.push(row);
        return { select: () => ({ single: async () => ({ data: { id: row.id }, error: null }) }), then: (ok: any) => Promise.resolve({ error: null }).then(ok) };
      },
    };
    return b;
  },
}));

let dualWriteSocialAccount: typeof import('../../auth/tokenStore').dualWriteSocialAccount;
beforeAll(async () => { ({ dualWriteSocialAccount } = await import('../../auth/tokenStore')); });
beforeEach(() => {
  rows = []; updatedIds.length = 0; inserted.length = 0;
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const base = { user_id: 'u-1', company_id: 'co-1', platform: 'facebook' };
const connect = () => dualWriteSocialAccount({
  userId: 'u-1', companyId: 'co-1', platform: 'facebook', platformUserId: 'fb-new', accountName: 'Page',
  token: { access_token: 'fresh', expires_at: '2099-01-01T00:00:00.000Z' },
} as never);

describe('relaxed lookup behaviour (filters evaluated)', () => {
  it('CRITICAL: the deletion record is the NEWEST row -> the older LIVE row is re-used; the record is untouched', async () => {
    rows = [
      { ...base, id: 'scrubbed', platform_user_id: 'deleted-0123456789abcdef01234567', updated_at: '2026-12-09T10:00:00Z', is_active: false },
      { ...base, id: 'live', platform_user_id: 'fb-old', updated_at: '2026-12-01T10:00:00Z', is_active: false },
    ];
    await connect();
    expect(updatedIds).toContain('live');
    expect(updatedIds).not.toContain('scrubbed');
    expect(inserted).toEqual([]);
  });
  it('CRITICAL: a NULL platform_user_id row stays eligible (a bare NOT LIKE would drop it)', async () => {
    rows = [
      { ...base, id: 'scrubbed', platform_user_id: 'deleted-0123456789abcdef01234567', updated_at: '2026-12-09T10:00:00Z' },
      { ...base, id: 'null-id', platform_user_id: null, updated_at: '2026-12-01T10:00:00Z' },
    ];
    await connect();
    expect(updatedIds).toContain('null-id');
    expect(inserted).toEqual([]);
  });
  it('CONTROL: only a deletion record exists -> a fresh row is inserted', async () => {
    rows = [{ ...base, id: 'scrubbed', platform_user_id: 'deleted-0123456789abcdef01234567', updated_at: '2026-12-09T10:00:00Z' }];
    await connect();
    expect(updatedIds).not.toContain('scrubbed');
    expect(inserted).toHaveLength(1);
  });
});
