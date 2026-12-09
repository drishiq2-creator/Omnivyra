/**
 * G pass (a) BL-1 (2026-12-09, privacy): metaDerivedAccountsService.upsertSocialAccount (Instagram / Threads rows
 * derived on every Facebook, Instagram and Meta-connector connect) never skipped a row scrubbed by a Meta
 * data-deletion request. The scrub is an UPDATE (updated_at = now), so the relaxed (user, company, platform)
 * lookup picked the scrubbed row as the newest and the next connect RE-ACTIVATED the deletion record in place.
 * Same bug 70bbdfbeb fixed in tokenStore.dualWriteSocialAccount only.
 * Drives the REAL syncInstagramAndThreadsFromMeta; the DB (filters EVALUATED: eq / is / not-like / order), Graph
 * and the token store writes are fixtures. Not live provider evidence.
 */
type Row = Record<string, any>;
let accounts: Row[] = [];
const updatedIds: string[] = [];
const inserted: Row[] = [];
let lookupFails = false;

function socialAccounts() {
  const q = { eqs: [] as Array<[string, unknown]>, isNull: [] as string[], notLike: [] as Array<[string, string]>, orNullOrNotLike: [] as Array<[string, string]>, orderDesc: null as string | null, mode: 'select' as 'select' | 'update', patch: null as Row | null };
  const match = () => accounts
    .filter((r) => q.eqs.every(([k, v]) => r[k] === v) && q.isNull.every((k) => r[k] === null || r[k] === undefined)
      // SQL semantics: NULL NOT LIKE x is NULL, so a NULL row is EXCLUDED by a bare not-like.
      && q.notLike.every(([k, pat]) => typeof r[k] === 'string' && !r[k].startsWith(pat.replace(/%$/, '')))
      && q.orNullOrNotLike.every(([k, pat]) => r[k] === null || r[k] === undefined || !String(r[k]).startsWith(pat.replace(/%$/, ''))))
    .sort((a, b) => (q.orderDesc ? String(b[q.orderDesc]).localeCompare(String(a[q.orderDesc])) : 0));
  const b: any = {
    select: () => b, limit: () => b, in: () => b,
    eq: (k: string, v: unknown) => { q.eqs.push([k, v]); return b; },
    is: (k: string, v: unknown) => { if (v === null) q.isNull.push(k); return b; },
    not: (k: string, op: string, v: string) => { if (op !== 'like') throw new Error(`unmodelled not ${op}`); q.notLike.push([k, v]); return b; },
    or: (expr: string) => {
      // Only the shape the service uses: '<col>.is.null,<col>.not.like.<pattern>'.
      const m = /^(\w+)\.is\.null,(\w+)\.not\.like\.(.+)$/.exec(expr);
      if (m && m[1] !== m[2]) throw new Error(`unmodelled or ${expr}`);
      if (!m) throw new Error(`unmodelled or ${expr}`);
      q.orNullOrNotLike.push([m[1], m[3]]);
      return b;
    },
    order: (k: string, o: { ascending: boolean }) => { if (!o.ascending) q.orderDesc = k; return b; },
    maybeSingle: async () => (lookupFails ? { data: null, error: { message: 'read failed' } } : { data: match()[0] ?? null, error: null }),
    update: (p: Row) => { q.mode = 'update'; q.patch = p; return b; },
    insert: (p: Row) => {
      const row = { ...p, id: `acct-new-${inserted.length + 1}` };
      inserted.push(row); accounts.push(row);
      return { select: () => ({ single: async () => ({ data: { id: row.id }, error: null }) }) };
    },
    then: (ok: any, ko: any) => {
      if (q.mode === 'update') for (const r of match()) { updatedIds.push(r.id); Object.assign(r, q.patch); }
      return Promise.resolve({ data: null, error: null }).then(ok, ko);
    },
  };
  return b;
}
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: () => socialAccounts() }));
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: () => socialAccounts() } }));
jest.mock('@/config', () => ({ config: {} }), { virtual: true });
jest.mock('../../services/tpig/integrationGate', () => ({ assertIntegrationAgreements: jest.fn(async () => undefined) }));
jest.mock('../../auth/tokenStore', () => ({
  ...jest.requireActual('../../auth/tokenStore'),
  encryptTokenColumns: (t: Row) => ({ access_token: `enc:${t.access_token}`, refresh_token: null }),
  setToken: jest.fn(async () => undefined),
}));

import { syncInstagramAndThreadsFromMeta } from '../../services/metaDerivedAccountsService';

const SCRUBBED_IG = { id: 'acct-scrubbed', user_id: 'u-1', company_id: 'co-1', platform: 'instagram', platform_user_id: 'deleted-0123456789abcdef01234567', is_active: false, access_token: '', updated_at: '2026-12-09T10:00:00.000Z' };
const OLDER_LIVE_IG = { id: 'acct-older', user_id: 'u-1', company_id: 'co-1', platform: 'instagram', platform_user_id: 'ig-old', is_active: false, access_token: 'enc:x', updated_at: '2026-12-01T10:00:00.000Z' };

let fetchSpy: jest.SpyInstance;
beforeEach(() => {
  accounts = []; updatedIds.length = 0; inserted.length = 0; lookupFails = false;
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  fetchSpy = jest.spyOn(global as any, 'fetch').mockImplementation(async (url: any) => {
    const u = String(url);
    const body = u.includes('/me/accounts')
      ? { data: [{ id: 'page-1', name: 'Page', access_token: 'page-tok', instagram_business_account: { id: 'ig-new', username: 'brand' } }] }
      : { threads_account: null }; // the Instagram node: no Threads account
    return { ok: true, status: 200, json: async () => body } as any;
  });
});
afterEach(() => { fetchSpy.mockRestore(); jest.restoreAllMocks(); });

const connect = () => syncInstagramAndThreadsFromMeta({ userId: 'u-1', companyId: 'co-1', accessToken: 'user-tok', expiresAt: '2099-01-01T00:00:00.000Z' });

describe('BL-1: a deletion-scrubbed Instagram/Threads row is never re-activated by a later connect', () => {
  it('CRITICAL: the scrubbed row is the newest (user, company, platform) row -> it is NOT updated; a new row is inserted', async () => {
    accounts = [{ ...SCRUBBED_IG }];
    await connect();
    expect(updatedIds).not.toContain('acct-scrubbed');
    expect(accounts.find((r) => r.id === 'acct-scrubbed')).toMatchObject({ is_active: false, platform_user_id: SCRUBBED_IG.platform_user_id, access_token: '' });
    expect(inserted).toEqual([expect.objectContaining({ platform: 'instagram', platform_user_id: 'ig-new', is_active: true })]);
  });

  it('CRITICAL: scrubbed row newest, an older live row exists -> the LIVE row is re-used (relaxed intent), never the scrubbed one', async () => {
    accounts = [{ ...SCRUBBED_IG }, { ...OLDER_LIVE_IG }];
    await connect();
    expect(updatedIds).toEqual(['acct-older']);
    expect(inserted).toEqual([]);
  });

  it('CRITICAL: a lookup failure throws (never "no row" -> a duplicate insert)', async () => {
    accounts = [{ ...OLDER_LIVE_IG }];
    lookupFails = true;
    await expect(connect()).rejects.toThrow(/social_accounts lookup failed/);
    expect(inserted).toEqual([]);
  });

  it('CONTROL (round 2): an older row with a NULL platform_user_id is still re-used (not excluded with the deletion records)', async () => {
    accounts = [{ ...SCRUBBED_IG }, { ...OLDER_LIVE_IG, platform_user_id: null }];
    await connect();
    expect(updatedIds).toEqual(['acct-older']);
    expect(inserted).toEqual([]);
  });

  it('CONTROL: an existing live row with the same platform_user_id is updated in place', async () => {
    accounts = [{ ...OLDER_LIVE_IG, platform_user_id: 'ig-new' }];
    await connect();
    expect(updatedIds).toEqual(['acct-older']);
    expect(inserted).toEqual([]);
  });
});
