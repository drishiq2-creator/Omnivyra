/**
 * EXT01 E1-a — `dualWriteSocialAccount` reports what it actually wrote.
 *
 * THE DEFECT: the INSERT read only `data` and the UPDATE read nothing, so a
 * rejected write (the Facebook `social_accounts_facebook_token_chk` CHECK on a
 * first connect with no Page token, any PostgREST error, a transport failure)
 * was dropped, the function returned `void`, and the three community-AI
 * connector callbacks redirected `status=success` with no social_accounts row.
 *
 * NOW: the function returns a discriminated result. It still never throws.
 * Every refusal below is paired with a passing control on the same mock.
 */

export {};

type Row = Record<string, unknown>;
type DbResult = { data?: Row | null; error: { code?: string; message: string } | null; status?: number };

const updates: Row[] = [];
const inserts: Row[] = [];

let strictResult: DbResult = { data: null, error: null };
let relaxedResult: DbResult = { data: null, error: null };
let insertResult: DbResult = { data: { id: 'acct-new' }, error: null };
/** Result of the dualWrite UPDATE (first update call); later updates (setToken) succeed unless tokenWriteError. */
let accountUpdateResult: DbResult = { error: null };
/** Rows the dualWrite UPDATE reports via `.select('id')`; undefined = echo the matched id. */
let accountUpdateRows: Row[] | undefined;
let tokenWriteError: { message: string } | null = null;
let insertThrows = false;
let lookupCall = 0;

jest.mock('@/config', () => ({ config: { ENCRYPTION_KEY: '0'.repeat(64) } }));
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('../../lib/encryption', () => ({ encrypt: (v: string) => v, decrypt: (v: string) => v }), { virtual: true });

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: () => {
    const chain: any = {
      select: () => chain,
      eq: () => chain,
      order: () => chain,
      limit: () => chain,
      maybeSingle: async () => {
        lookupCall += 1;
        return lookupCall === 1 ? strictResult : relaxedResult;
      },
      update: (payload: Row) => {
        updates.push(payload);
        // setToken's write is the one carrying access_token.
        const isTokenWrite = Object.prototype.hasOwnProperty.call(payload, 'access_token');
        const isLifecycleReset = !isTokenWrite && !Object.prototype.hasOwnProperty.call(payload, 'is_active');
        return {
          eq: (_col: string, id: string) => {
            const base = isTokenWrite ? { error: tokenWriteError } : isLifecycleReset ? { error: null } : accountUpdateResult;
            // Awaitable directly (setToken) AND chainable with .select('id') (the dualWrite UPDATE).
            const p: any = Promise.resolve(base);
            p.select = async () => ({
              ...base,
              data: base.error ? null : (accountUpdateRows ?? [{ id }]),
            });
            return p;
          },
        };
      },
      insert: (payload: Row) => {
        inserts.push(payload);
        if (insertThrows) throw new Error('fetch failed');
        return { select: () => ({ single: async () => insertResult }) };
      },
    };
    return chain;
  },
}));

let dualWriteSocialAccount: typeof import('../../auth/tokenStore').dualWriteSocialAccount;
beforeAll(async () => {
  ({ dualWriteSocialAccount } = await import('../../auth/tokenStore'));
});

beforeEach(() => {
  updates.length = 0;
  inserts.length = 0;
  lookupCall = 0;
  strictResult = { data: null, error: null };
  relaxedResult = { data: null, error: null };
  insertResult = { data: { id: 'acct-new' }, error: null };
  accountUpdateResult = { error: null };
  accountUpdateRows = undefined;
  tokenWriteError = null;
  insertThrows = false;
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => { jest.restoreAllMocks(); });

const connect = (platform = 'facebook') => dualWriteSocialAccount({
  userId: 'u-1',
  companyId: 'co-1',
  platform,
  platformUserId: 'pu-1',
  accountName: 'Acct',
  token: { access_token: 'fresh-secret-token', expires_at: '2099-01-01T00:00:00.000Z' },
} as never) as Promise<any>;

const tokenWrites = () => updates.filter((u) => Object.prototype.hasOwnProperty.call(u, 'access_token'));

describe('INSERT path', () => {
  it('CONTROL: a successful insert returns ok:true, op:insert and writes the token', async () => {
    const r = await connect();
    expect(inserts).toHaveLength(1);
    expect(r).toEqual({ ok: true, socialAccountId: 'acct-new', op: 'insert' });
    expect(tokenWrites()).toHaveLength(1);
  });

  it('CRITICAL: the Facebook page_access_token CHECK (23514) is reported as insert_constraint', async () => {
    insertResult = {
      data: null,
      error: { code: '23514', message: 'new row for relation "social_accounts" violates check constraint "social_accounts_facebook_token_chk"' },
    };
    const r = await connect();
    expect(inserts).toHaveLength(1); // the scenario EXISTS: the insert was attempted
    expect(r).toMatchObject({ ok: false, reason: 'insert_constraint', constraint: 'social_accounts_facebook_token_chk' });
    expect(tokenWrites()).toHaveLength(0);
  });

  it('CRITICAL: any other returned PostgREST error is insert_failed', async () => {
    insertResult = { data: null, error: { code: '42501', message: 'permission denied for table social_accounts' } };
    const r = await connect();
    expect(inserts).toHaveLength(1);
    expect(r).toMatchObject({ ok: false, reason: 'insert_failed' });
    expect(tokenWrites()).toHaveLength(0);
  });

  it('CRITICAL: a transport failure postgrest-js returns as {error:{code:""}, status:0} is insert_failed', async () => {
    insertResult = { data: null, error: { code: '', message: 'TypeError: fetch failed' }, status: 0 };
    const r = await connect();
    expect(inserts).toHaveLength(1);
    expect(r).toMatchObject({ ok: false, reason: 'insert_failed' });
    expect(tokenWrites()).toHaveLength(0);
  });

  it('CRITICAL: a null error with no row id is NOT success (blank-404 class)', async () => {
    insertResult = { data: null, error: null };
    const r = await connect();
    expect(r).toMatchObject({ ok: false, reason: 'insert_failed' });
    expect(tokenWrites()).toHaveLength(0);
  });

  it('a thrown exception is reported as exception, never thrown to the caller', async () => {
    insertThrows = true;
    const r = await connect();
    expect(inserts).toHaveLength(1);
    expect(r).toMatchObject({ ok: false, reason: 'exception' });
  });

  it('a token write failure after the row is created is token_write_failed', async () => {
    tokenWriteError = { message: 'update failed' };
    const r = await connect();
    expect(inserts).toHaveLength(1);
    expect(r).toMatchObject({ ok: false, reason: 'token_write_failed' });
  });
});

describe('UPDATE path (existing row)', () => {
  it('CONTROL: a successful update returns ok:true, op:update and writes the token', async () => {
    strictResult = { data: { id: 'acct-1' }, error: null };
    const r = await connect('linkedin');
    expect(r).toEqual({ ok: true, socialAccountId: 'acct-1', op: 'update' });
    expect(tokenWrites()).toHaveLength(1);
    expect(inserts).toHaveLength(0);
  });

  it('CRITICAL: a returned update error is update_failed and the token is not written', async () => {
    strictResult = { data: { id: 'acct-1' }, error: null };
    accountUpdateResult = { error: { code: '23514', message: 'violates check constraint "social_accounts_facebook_token_chk"' } };
    const r = await connect();
    expect(updates.some((u) => u.is_active === true)).toBe(true); // the update was attempted
    expect(r).toMatchObject({ ok: false, reason: 'update_failed' });
    expect(tokenWrites()).toHaveLength(0);
  });

  it('CRITICAL: a transport failure on update ({code:""}, status 0) is update_failed', async () => {
    strictResult = { data: { id: 'acct-1' }, error: null };
    accountUpdateResult = { error: { code: '', message: 'TypeError: fetch failed' }, status: 0 };
    const r = await connect('reddit');
    expect(r).toMatchObject({ ok: false, reason: 'update_failed' });
    expect(tokenWrites()).toHaveLength(0);
  });
});

describe('UPDATE path: confirmed row and token write (EXT01 E1 follow-up)', () => {
  it('CRITICAL: an UPDATE that matches 0 rows (null error) is update_no_row and the token is not written', async () => {
    strictResult = { data: { id: 'acct-1' }, error: null };
    accountUpdateRows = [];
    const r = await connect('linkedin');
    expect(updates.some((u) => u.is_active === true)).toBe(true); // the update was attempted
    expect(r).toMatchObject({ ok: false, reason: 'update_no_row' });
    expect(tokenWrites()).toHaveLength(0);
  });

  it('CRITICAL: an UPDATE returning a row with no id (null error) is not success either', async () => {
    strictResult = { data: { id: 'acct-1' }, error: null };
    accountUpdateRows = [{}];
    const r = await connect('linkedin');
    expect(r).toMatchObject({ ok: false, reason: 'update_no_row' });
    expect(tokenWrites()).toHaveLength(0);
  });

  it('CONTROL: an UPDATE that confirms the row id returns ok:true with THAT id', async () => {
    strictResult = { data: { id: 'acct-1' }, error: null };
    accountUpdateRows = [{ id: 'acct-1' }];
    const r = await connect('linkedin');
    expect(r).toEqual({ ok: true, socialAccountId: 'acct-1', op: 'update' });
    expect(tokenWrites()).toHaveLength(1);
  });

  it('CRITICAL: a token write failure after a confirmed UPDATE is token_write_failed, never ok', async () => {
    strictResult = { data: { id: 'acct-1' }, error: null };
    tokenWriteError = { message: 'update failed' };
    const r = await connect('reddit');
    expect(tokenWrites()).toHaveLength(1); // setToken ran and its write failed
    expect(r).toMatchObject({ ok: false, reason: 'token_write_failed' });
  });

  it('CONTROL: the same UPDATE with a successful token write is ok:true', async () => {
    strictResult = { data: { id: 'acct-1' }, error: null };
    tokenWriteError = null;
    const r = await connect('reddit');
    expect(r).toMatchObject({ ok: true, op: 'update' });
  });
});

describe('lookup failure', () => {
  it('a strict lookup error is lookup_failed (nothing written)', async () => {
    strictResult = { data: null, error: { message: 'timeout' } };
    const r = await connect();
    expect(r).toMatchObject({ ok: false, reason: 'lookup_failed' });
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it('a relaxed lookup error is lookup_failed (nothing written)', async () => {
    relaxedResult = { data: null, error: { message: 'connection reset' } };
    const r = await connect();
    expect(r).toMatchObject({ ok: false, reason: 'lookup_failed' });
    expect(inserts).toHaveLength(0);
  });
});

describe('no credential material in the result or logs', () => {
  it('the failure result and log lines never contain the token', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    insertResult = { data: null, error: { code: '23514', message: 'violates check constraint "social_accounts_facebook_token_chk"' } };
    const r = await connect();
    const text = JSON.stringify(r) + [...err.mock.calls, ...warn.mock.calls].map((c) => c.map(String).join(' ')).join(' | ');
    expect(text).not.toContain('fresh-secret-token');
  });
});
