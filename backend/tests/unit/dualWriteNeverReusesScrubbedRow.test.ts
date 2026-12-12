/**
 * CT G pre-check (2026-12-09): can a row scrubbed by a Meta data-deletion request be re-activated or
 * re-used? The SQL meta_oauth_apply cannot (every conflict key it matches is a marker, and nothing calls
 * it), the Facebook login callback cannot (strict platform_user_id match). dualWriteSocialAccount
 * (Meta community-AI connector) COULD: its relaxed fallback takes the most recently UPDATED
 * (user, company, platform) row, and the scrub is an update, so the next connect re-activated the
 * deletion record in place. Mocked DB chain (same shape as tokenStoreLookupFailure). Fixtures only.
 */
import * as fs from 'fs';
import * as path from 'path';

export {};

type Row = Record<string, unknown>;
const updates: Array<Row> = [];
const updatedIds: unknown[] = [];
const inserts: Array<Row> = [];
let strictResult: { data: Row | null; error: null } = { data: null, error: null };
let relaxedResult: { data: Row | null; error: null } = { data: null, error: null };
let lookupCall = 0;
const orFilters: string[] = [];

jest.mock('@/config', () => ({ config: { ENCRYPTION_KEY: '0'.repeat(64) } }));
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('../../lib/encryption', () => ({ encrypt: (v: string) => v, decrypt: (v: string) => v }), { virtual: true });
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: () => {
    const chain: any = {
      select: () => chain, eq: () => chain, order: () => chain, limit: () => chain,
      or: (expr: string) => { orFilters.push(expr); return chain; },
      maybeSingle: async () => { lookupCall += 1; return lookupCall === 1 ? strictResult : relaxedResult; },
      single: async () => ({ data: { id: 'acct-new' }, error: null }),
      update: (payload: Row) => { updates.push(payload); return { eq: (_c: string, v: unknown) => { updatedIds.push(v); return Promise.resolve({ error: null }); } }; },
      insert: (payload: Row) => { inserts.push(payload); return { select: () => ({ single: async () => ({ data: { id: 'acct-new' }, error: null }) }) }; },
    };
    return chain;
  },
}));

let dualWriteSocialAccount: typeof import('../../auth/tokenStore').dualWriteSocialAccount;
beforeAll(async () => { ({ dualWriteSocialAccount } = await import('../../auth/tokenStore')); });
beforeEach(() => {
  updates.length = 0; updatedIds.length = 0; inserts.length = 0; lookupCall = 0; orFilters.length = 0;
  strictResult = { data: null, error: null }; relaxedResult = { data: null, error: null };
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => { jest.restoreAllMocks(); });

const SCRUBBED = { id: 'acct-scrubbed', platform_user_id: 'deleted-0123456789abcdef01234567' };
const connect = (platformUserId: string | null = 'fb-new-1') => dualWriteSocialAccount({
  userId: 'u-1', companyId: 'co-1', platform: 'facebook', platformUserId, accountName: 'Page',
  token: { access_token: 'fresh', expires_at: '2099-01-01T00:00:00.000Z' },
} as never);

describe('a deletion-scrubbed row is never re-used by a later connect', () => {
  it('CRITICAL: relaxed fallback returns the scrubbed row -> a NEW row is inserted, the scrubbed one is never updated', async () => {
    relaxedResult = { data: SCRUBBED, error: null };
    await connect();
    expect(updatedIds).not.toContain('acct-scrubbed');
    expect(updatedIds.every((id) => id === 'acct-new')).toBe(true);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ platform: 'facebook', platform_user_id: 'fb-new-1' });
  });

  it('CRITICAL: a strict match on a scrubbed row (no platform_user_id given) is not re-used either', async () => {
    strictResult = { data: SCRUBBED, error: null };
    await connect(null);
    expect(updatedIds).not.toContain('acct-scrubbed');
    expect(inserts).toHaveLength(1);
  });

  it('CONTROL: a live row from the relaxed fallback is still updated in place (the Meta id-drift case)', async () => {
    relaxedResult = { data: { id: 'acct-live', platform_user_id: 'fb-old' }, error: null };
    await connect();
    expect(inserts).toHaveLength(0);
    expect(updatedIds).toContain('acct-live');
  });

  it('CONTROL: a row with a NULL platform_user_id is still re-used (not mistaken for a scrubbed one)', async () => {
    relaxedResult = { data: { id: 'acct-null', platform_user_id: null }, error: null };
    await connect();
    expect(inserts).toHaveLength(0);
    expect(updatedIds).toContain('acct-null');
  });

  it('G round 2 NB-6: the relaxed lookup excludes deletion records IN SQL (so an older live row is found), keeping NULL ids eligible', async () => {
    await connect();
    expect(orFilters).toEqual(['platform_user_id.is.null,platform_user_id.not.like.deleted-%']);
  });

  it('the marker this guard keys on is the one the deletion service writes', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../services/metaUserDataService.ts'), 'utf8');
    expect(src).toMatch(/return `deleted-\$\{createHash\('sha256'\)/);
    expect(src).toMatch(/platform_user_id: deletedMarker\('social_account', id\)/);
  });
});
