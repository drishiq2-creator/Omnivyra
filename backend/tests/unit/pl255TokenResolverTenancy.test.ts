/**
 * PL-255 (SOCIAL-3E, CT GO 2026-12-11) - the community-AI account resolver (platformTokenService
 * resolveSocialAccountIdForOrg, reached through getToken):
 *
 *   (1) a legacy social account with company_id NULL, owned by a member, must NOT send for an organization: before the
 *       fix `.or(company_id.eq.<org>,company_id.is.null)` let it send for ANY org that member belongs to (cross-org use
 *       of one account), and a NEWER null-company row even won over the org's own account.
 *   (3) organizationId must not be interpolated into a PostgREST filter string: the account read filters company_id
 *       with a parameterised .eq, never .or(`...${organizationId}...`).
 *   ((2), read errors, is fixed on the SOCIAL-3E social-fix line (eecbe20fb + 412c935b0), not on main; this branch
 *    keeps main's read shape. (1) and (3) do not depend on it.)
 *
 * MOCKED: the DB is an in-memory fake that EVALUATES the query (eq / in / or / order / limit / maybeSingle) over
 * fixture rows, so the tests exercise the resolver's real filter, not a canned answer. The `or` evaluator implements
 * the only PostgREST forms the old code built (col.eq.val, col.is.null). TPIG gate, decryptor and refresh are fixtures.
 * Real: platformTokenService.getToken and resolveSocialAccountIdForOrg.
 */
type Row = Record<string, any>;
type Op = [string, ...any[]];

const mockDb: Record<string, Row[]> = { user_company_roles: [], social_accounts: [] };
const mockCalls: Array<{ table: string; ops: Op[] }> = [];

function mockOrTerm(row: Row, term: string): boolean {
  const [col, op, ...rest] = term.split('.');
  const val = rest.join('.');
  if (op === 'eq') return row[col] !== null && row[col] !== undefined && String(row[col]) === val;
  if (op === 'is' && val === 'null') return row[col] === null || row[col] === undefined;
  throw new Error(`fake: unsupported or-term ${term}`);
}
/** .not(col, 'is', null) / .not(col, 'like', 'prefix%') - the only forms the status reads use. */
function mockNotMatches(row: Row, col: string, cond: [string, unknown]): boolean {
  const [op, v] = cond;
  if (op === 'is' && v === null) return row[col] === null || row[col] === undefined;
  if (op === 'like' && typeof v === 'string' && v.endsWith('%') && !v.slice(0, -1).includes('%')) {
    return typeof row[col] === 'string' && row[col].startsWith(v.slice(0, -1));
  }
  throw new Error(`fake: unsupported not(${col}, ${op}, ${String(v)})`);
}
function mockRun(table: string, ops: Op[]): Row[] {
  let rows = [...(mockDb[table] ?? [])];
  for (const [op, a, b] of ops) {
    if (op === 'eq') rows = rows.filter((r) => r[a] === b);
    else if (op === 'in') rows = rows.filter((r) => (b as unknown[]).includes(r[a]));
    else if (op === 'or') rows = rows.filter((r) => String(a).split(',').some((t) => mockOrTerm(r, t)));
    else if (op === 'order') rows.sort((x, y) => (b?.ascending ? 1 : -1) * (x[a] < y[a] ? -1 : x[a] > y[a] ? 1 : 0));
    else if (op === 'limit') rows = rows.slice(0, a);
    else if (op === 'not') rows = rows.filter((r) => !mockNotMatches(r, a, b));
  }
  return rows;
}

jest.mock('@/config', () => ({ config: {} }), { virtual: true });
jest.mock('../../services/tpig/integrationGate', () => ({
  integrationUseDecision: jest.fn(async () => ({ use: true })),
  communityProviderKey: (p: string) => `community:${p}`,
}));
jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const ops: Op[] = [];
    mockCalls.push({ table, ops });
    const b: any = {
      select: () => b,
      eq: (c: string, v: unknown) => { ops.push(['eq', c, v]); return b; },
      in: (c: string, v: unknown[]) => { ops.push(['in', c, v]); return b; },
      or: (s: string) => { ops.push(['or', s]); return b; },
      order: (c: string, o: unknown) => { ops.push(['order', c, o]); return b; },
      limit: (n: number) => { ops.push(['limit', n]); return b; },
      not: (c: string, op: string, v: unknown) => { ops.push(['not', c, [op, v]]); return b; },
      maybeSingle: async () => ({ data: mockRun(table, ops)[0] ?? null, error: null, status: 200 }),
      // main's tokenStore.getToken reads the token row with .single() (no row = an error, as postgrest-js answers).
      single: async () => {
        const row = mockRun(table, ops)[0];
        return row ? { data: row, error: null, status: 200 } : { data: null, error: { message: 'no rows' }, status: 406 };
      },
      then: (ok: any, ko: any) => Promise.resolve({ data: mockRun(table, ops), error: null, status: 200 }).then(ok, ko),
    };
    return b;
  },
}));
jest.mock('../../db/supabaseClient', () => ({ supabase: {} }));
jest.mock('../../auth/encryptionKeyRing', () => ({
  ...jest.requireActual('../../auth/encryptionKeyRing'),
  decryptWithKeyRing: (v: string) => v.replace(/^enc:/, ''),
}));
jest.mock('../../auth/tokenRefresh', () => ({ refreshPlatformToken: jest.fn(async () => null) }));

import {
  getToken, getPlatformsWithTokensForOrg, getPlatformsWithActiveSocialAccountsForOrg, getPlatformsNeedingReconnectForOrg,
} from '../../services/platformTokenService';

const FAR = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const account = (id: string, company_id: string | null, updated_at: string, user_id = 'u-1'): Row => ({
  id, user_id, platform: 'youtube', is_active: true, company_id, updated_at,
  access_token: `enc:tok-${id}`, refresh_token: null, token_expires_at: FAR,
});

beforeEach(() => {
  mockCalls.length = 0;
  // u-1 is an active member of BOTH organizations (the 2-org member of the register entry).
  mockDb.user_company_roles = [
    { user_id: 'u-1', company_id: ORG_A, status: 'active' },
    { user_id: 'u-1', company_id: ORG_B, status: 'active' },
  ];
  mockDb.social_accounts = [];
});

const tokenFor = async (org: string) => (await getToken('tenant-1', org, 'youtube'))?.access_token ?? null;

describe('PL-255 (1) a NULL-company account never sends for an organization', () => {
  it('CONTROL scenario exists: the org\'s OWN account (company_id = org) is resolved', async () => {
    mockDb.social_accounts = [account('sa-a', ORG_A, '2026-12-01T00:00:00Z')];
    expect(await tokenFor(ORG_A)).toBe('tok-sa-a');
  });
  it('CRITICAL a 2-org member\'s NULL-company account is NOT used for either org (not connected)', async () => {
    mockDb.social_accounts = [account('sa-null', null, '2026-12-05T00:00:00Z')];
    expect(await tokenFor(ORG_A)).toBeNull();
    expect(await tokenFor(ORG_B)).toBeNull();
  });
  it('CRITICAL a NEWER NULL-company row never wins over the org\'s own account', async () => {
    mockDb.social_accounts = [
      account('sa-a', ORG_A, '2026-12-01T00:00:00Z'),
      account('sa-null', null, '2026-12-09T00:00:00Z'),
    ];
    expect(await tokenFor(ORG_A)).toBe('tok-sa-a');
  });
  it('CONTROL another org\'s account is never used (company_id = org B is not sent for org A)', async () => {
    mockDb.social_accounts = [account('sa-b', ORG_B, '2026-12-09T00:00:00Z')];
    expect(await tokenFor(ORG_A)).toBeNull();
    expect(await tokenFor(ORG_B)).toBe('tok-sa-b');
  });
});

describe('PL-255 (3) organizationId is never interpolated into a PostgREST filter string', () => {
  it('CRITICAL the account read filters company_id with a parameterised eq = organizationId, and builds no .or()', async () => {
    mockDb.social_accounts = [account('sa-a', ORG_A, '2026-12-01T00:00:00Z')];
    await tokenFor(ORG_A);
    const reads = mockCalls.filter((c) => c.table === 'social_accounts' && c.ops.some(([op, col]) => op === 'in' && col === 'user_id'));
    expect(reads).toHaveLength(1); // scenario exists: the resolver's account list read ran
    expect(reads[0].ops.filter(([op]) => op === 'or')).toEqual([]);
    expect(reads[0].ops).toContainEqual(['eq', 'company_id', ORG_A]);
  });
  it('CRITICAL a filter-shaped organizationId reaches the DB only as a value: it matches nothing and widens nothing', async () => {
    const hostile = `${ORG_A},company_id.is.null`;
    mockDb.user_company_roles.push({ user_id: 'u-1', company_id: hostile, status: 'active' });
    mockDb.social_accounts = [account('sa-null', null, '2026-12-05T00:00:00Z'), account('sa-a', ORG_A, '2026-12-01T00:00:00Z')];
    expect(await tokenFor(hostile)).toBeNull();
  });
  it('SOURCE PIN: the resolver\'s CODE (comments stripped) builds no .or( and has no company_id.is.null', () => {
    const fs = require('fs'); const path = require('path');
    const s: string = fs.readFileSync(path.join(__dirname, '../../services/platformTokenService.ts'), 'utf8');
    const at = s.indexOf('async function resolveSocialAccountIdForOrg(');
    expect(at).toBeGreaterThan(-1); // scenario exists
    const body = s.slice(at, s.indexOf('\n}\n', at)).replace(/\/\/.*$/gm, '');
    expect(body).toContain(".eq('company_id', organizationId)");
    expect(body).not.toMatch(/\.or\(|company_id\.is\.null/);
  });
});

// ── PL-255 (1b) (CT GO 2026-12-11): the org STATUS reads (connected platforms, active accounts, needs-reconnect) use
// the same rule as the send: a member's NULL-company account is not the org's. A status of "connected" for an account
// that can never send for the org was the inconsistency; the status now equals what can send.
describe('PL-255 (1b) the org status reads count only the org\'s own accounts (status == what can send)', () => {
  const parked = (id: string, company_id: string | null): Row => ({ ...account(id, company_id, '2026-12-01T00:00:00Z'), is_active: false });

  it('CONTROL scenario exists: the org\'s own account is connected, active, and can send', async () => {
    mockDb.social_accounts = [account('sa-a', ORG_A, '2026-12-01T00:00:00Z')];
    expect(await getPlatformsWithTokensForOrg(ORG_A)).toEqual(['youtube']);
    expect(await getPlatformsWithActiveSocialAccountsForOrg(ORG_A)).toEqual(['youtube']);
    expect(await tokenFor(ORG_A)).not.toBeNull();
  });
  it('CRITICAL a member\'s NULL-company account is NOT "connected" / active for either org - and cannot send', async () => {
    mockDb.social_accounts = [account('sa-null', null, '2026-12-05T00:00:00Z')];
    for (const org of [ORG_A, ORG_B]) {
      expect(await getPlatformsWithTokensForOrg(org)).toEqual([]);
      expect(await getPlatformsWithActiveSocialAccountsForOrg(org)).toEqual([]);
      expect(await tokenFor(org)).toBeNull();
    }
  });
  it('CRITICAL "connected" equals "can send" for every account mix', async () => {
    const mixes: Row[][] = [
      [account('sa-null', null, '2026-12-05T00:00:00Z')],
      [account('sa-a', ORG_A, '2026-12-01T00:00:00Z')],
      [account('sa-b', ORG_B, '2026-12-01T00:00:00Z')],
      [account('sa-a', ORG_A, '2026-12-01T00:00:00Z'), account('sa-null', null, '2026-12-09T00:00:00Z')],
    ];
    for (const mix of mixes) {
      mockDb.social_accounts = mix;
      for (const org of [ORG_A, ORG_B]) {
        const connected = (await getPlatformsWithTokensForOrg(org)).includes('youtube');
        const canSend = (await tokenFor(org)) !== null;
        expect({ mix: mix.map((r) => r.id), org, connected }).toEqual({ mix: mix.map((r) => r.id), org, connected: canSend });
      }
    }
  });
  it('CRITICAL a parked NULL-company account is NOT reported as "needs reconnect" for an org; the org\'s own parked one is', async () => {
    mockDb.social_accounts = [parked('sa-null', null)];
    expect(await getPlatformsNeedingReconnectForOrg(ORG_A)).toEqual([]);
    mockDb.social_accounts = [parked('sa-a', ORG_A)];
    expect(await getPlatformsNeedingReconnectForOrg(ORG_A)).toEqual(['youtube']); // CONTROL
  });
  it('CRITICAL (3) each status read filters company_id with a parameterised eq = org and builds no .or()', async () => {
    mockDb.social_accounts = [account('sa-a', ORG_A, '2026-12-01T00:00:00Z')];
    for (const read of [getPlatformsWithTokensForOrg, getPlatformsWithActiveSocialAccountsForOrg, getPlatformsNeedingReconnectForOrg]) {
      mockCalls.length = 0;
      await read(ORG_A);
      const sa = mockCalls.filter((c) => c.table === 'social_accounts');
      expect(sa).toHaveLength(1); // scenario exists
      expect(sa[0].ops.filter(([op]) => op === 'or')).toEqual([]);
      expect(sa[0].ops).toContainEqual(['eq', 'company_id', ORG_A]);
    }
  });
  it('SOURCE PIN: platformTokenService CODE (comments stripped) has no .or( and no company_id.is.null anywhere', () => {
    const fs = require('fs'); const path = require('path');
    const code = (fs.readFileSync(path.join(__dirname, '../../services/platformTokenService.ts'), 'utf8') as string)
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).toContain('getPlatformsNeedingReconnectForOrg'); // scenario exists
    expect(code).not.toMatch(/\.or\(|company_id\.is\.null/);
  });
});
