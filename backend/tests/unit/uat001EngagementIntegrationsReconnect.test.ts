/**
 * UAT-001 (owner 2026-12-01): LinkedIn vanished from the Engagement Command Center.
 *
 * The platform list came only from ACTIVE social_accounts rows. When the provider rejected a credential,
 * markSocialAccountNeedsReauth parked the row (is_active=false, credential kept) and the platform silently
 * disappeared - no tab, no status, no "reconnect". And a failed read answered [] = "nothing connected".
 *
 * Proves, against the real route and the real platformTokenService (only the DB client is faked):
 *   1. a parked LinkedIn row comes back in reconnect_platforms (and not in platforms);
 *   2. a user DISCONNECT (is_active=false AND access_token cleared) is NOT reported as needing reconnect;
 *   3. a platform still active for another org user is connected, not "reconnect";
 *   4. a failed social_accounts / user_company_roles read answers 503 INTEGRATIONS_UNREADABLE, never 200 [];
 *   5. CONTROL: the healthy path still answers 200 with the connected list.
 */
import { createApiRequestMock, createMockRes } from '../utils';

type Row = Record<string, any>;
const db: { roles: Row[]; accounts: Row[]; failTable: string | null } = { roles: [], accounts: [], failTable: null };

/** A tiny PostgREST-shaped fake: applies eq / in / not(is null) / not(like) / or(company) filters for real. */
function makeQuery(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  const q: any = {
    select: () => q,
    eq: (col: string, val: unknown) => { filters.push((r) => r[col] === val); return q; },
    in: (col: string, vals: unknown[]) => { filters.push((r) => vals.includes(r[col])); return q; },
    not: (col: string, op: string, val: unknown) => {
      if (op === 'is' && val === null) filters.push((r) => r[col] !== null && r[col] !== undefined);
      else if (op === 'like') {
        const prefix = String(val).replace(/%$/, '');
        filters.push((r) => !String(r[col] ?? '').startsWith(prefix));
      } else throw new Error(`unsupported not(${op})`);
      return q;
    },
    or: (expr: string) => {
      const m = /^company_id\.eq\.([^,]+),company_id\.is\.null$/.exec(expr);
      if (!m) throw new Error(`unsupported or(${expr})`);
      filters.push((r) => r.company_id === m[1] || r.company_id === null);
      return q;
    },
    then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
      if (db.failTable === table) return Promise.resolve({ data: null, error: { message: 'boom' } }).then(resolve, reject);
      const source = table === 'user_company_roles' ? db.roles : table === 'social_accounts' ? db.accounts : [];
      return Promise.resolve({ data: source.filter((r) => filters.every((f) => f(r))), error: null }).then(resolve, reject);
    },
  };
  return q;
}

jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (table: string) => makeQuery(table) }));
jest.mock('../../services/userContextService', () => ({
  enforceCompanyAccess: jest.fn(async () => ({ userId: 'u1' })),
  resolveUserContext: jest.fn(),
}));

import integrationsHandler from '../../../pages/api/engagement/integrations';
import { enforceCompanyAccess } from '../../services/userContextService';

const ORG = 'org-1';
const role = (user_id: string, status = 'active') => ({ user_id, company_id: ORG, status });
const account = (over: Row) => ({
  user_id: 'u1', company_id: ORG, platform: 'linkedin', is_active: true,
  access_token: 'enc:x', platform_user_id: 'li-123', ...over,
});

async function call() {
  const res = createMockRes();
  await integrationsHandler(createApiRequestMock({ query: { organization_id: ORG } }), res);
  return res as any;
}

beforeEach(() => {
  (enforceCompanyAccess as jest.Mock).mockImplementation(async () => ({ userId: 'u1' }));
  db.roles = [role('u1')];
  db.accounts = [];
  db.failTable = null;
});

describe('UAT-001 /api/engagement/integrations', () => {
  test('CONTROL: active accounts are listed as connected', async () => {
    db.accounts = [account({ platform: 'linkedin' }), account({ platform: 'twitter' })];
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(res.body.platforms).toEqual(['linkedin', 'twitter']);
    expect(res.body.reconnect_platforms).toEqual([]);
  });

  test('a PARKED LinkedIn account (inactive, credential kept) is reported as needing reconnect, not hidden', async () => {
    db.accounts = [account({ platform: 'linkedin', is_active: false }), account({ platform: 'twitter' })];
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(res.body.platforms).toEqual(['twitter']);
    expect(res.body.reconnect_platforms).toEqual(['linkedin']);
  });

  test('a user DISCONNECT (inactive AND credential cleared) is not "reconnect"', async () => {
    db.accounts = [account({ platform: 'linkedin', is_active: false, access_token: null })];
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(res.body.platforms).toEqual([]);
    expect(res.body.reconnect_platforms).toEqual([]);
  });

  test('a planning placeholder row is never "reconnect"', async () => {
    db.accounts = [account({ platform: 'linkedin', is_active: false, platform_user_id: 'planning_li' })];
    const res = await call();
    expect(res.body.reconnect_platforms).toEqual([]);
  });

  test('a platform another org user still has active is connected, not "reconnect"', async () => {
    db.roles = [role('u1'), role('u2')];
    db.accounts = [
      account({ platform: 'linkedin', is_active: false }),
      account({ platform: 'linkedin', user_id: 'u2' }),
    ];
    const res = await call();
    expect(res.body.platforms).toEqual(['linkedin']);
    expect(res.body.reconnect_platforms).toEqual([]);
  });

  // UAT-06 (owner 2026-12-03): Threads is never derived from Instagram - only a real 'threads' row lists it.
  test('a parked Instagram account is reported as instagram only (no derived threads)', async () => {
    db.accounts = [account({ platform: 'instagram', is_active: false })];
    const res = await call();
    expect(res.body.reconnect_platforms).toEqual(['instagram']);
  });

  test('UAT-06: an active Instagram account alone lists NO threads; a Meta row lists no threads either', async () => {
    db.accounts = [account({ platform: 'instagram' }), account({ platform: 'meta', platform_user_id: 'meta-1' })];
    const res = await call();
    expect(res.body.platforms).toEqual(expect.arrayContaining(['facebook', 'instagram']));
    expect(res.body.platforms).not.toContain('threads');
  });

  test('UAT-06 CONTROL: a REAL Threads row (platform threads, as metaDerivedAccountsService writes it) is listed', async () => {
    db.accounts = [account({ platform: 'instagram' }), account({ platform: 'threads', platform_user_id: 'th-1' })];
    const res = await call();
    expect(res.body.platforms).toEqual(['instagram', 'threads']);
  });

  test.each(['social_accounts', 'user_company_roles'])('a failed %s read answers 503, never 200 with an empty list', async (table) => {
    db.accounts = [account({ platform: 'linkedin' })];
    db.failTable = table;
    const res = await call();
    expect(res.statusCode).toBe(503);
    expect(res.body).toEqual({ error: 'INTEGRATIONS_UNREADABLE' });
  });
});

// GAP-ENG-01 (CT 2026-12-09): production Facebook/Instagram are is_active=true + connection_state
// PROVIDER_REAUTH_REQUIRED. They counted as "connected" and were never flagged for reconnect.
describe('GAP-ENG-01: an ACTIVE account the provider rejected needs reconnect', () => {
  test('CRITICAL: active + PROVIDER_REAUTH_REQUIRED -> listed AND flagged, with reason provider_reauth', async () => {
    db.accounts = [
      account({ platform: 'facebook', connection_state: 'PROVIDER_REAUTH_REQUIRED' }),
      account({ platform: 'instagram', connection_state: 'PROVIDER_REAUTH_REQUIRED', platform_user_id: 'ig-1' }),
      account({ platform: 'linkedin', connection_state: 'CONNECTED' }),
    ];
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(res.body.platforms).toEqual(expect.arrayContaining(['facebook', 'instagram', 'linkedin']));
    expect(res.body.reconnect_platforms).toEqual(['facebook', 'instagram']);
    expect(res.body.needs_reconnect).toEqual({ facebook: 'provider_reauth', instagram: 'provider_reauth' });
  });

  test('CRITICAL: active + TOKEN_EXPIRED is flagged too', async () => {
    db.accounts = [account({ platform: 'youtube', connection_state: 'TOKEN_EXPIRED' })];
    const res = await call();
    expect(res.body.needs_reconnect).toEqual({ youtube: 'provider_reauth' });
  });

  test('another org user with a HEALTHY account on the platform -> not flagged', async () => {
    db.roles = [role('u1'), role('u2')];
    db.accounts = [
      account({ platform: 'facebook', connection_state: 'PROVIDER_REAUTH_REQUIRED' }),
      account({ platform: 'facebook', user_id: 'u2', connection_state: 'CONNECTED', platform_user_id: 'fb-2' }),
    ];
    const res = await call();
    expect(res.body.reconnect_platforms).toEqual([]);
    expect(res.body.needs_reconnect).toEqual({});
  });

  test('CONTROL: a null / CONNECTED / LIVE_VERIFIED state is healthy; a parked row keeps reason parked', async () => {
    db.accounts = [
      account({ platform: 'linkedin', connection_state: null }),
      account({ platform: 'twitter', connection_state: 'LIVE_VERIFIED' }),
      account({ platform: 'pinterest', is_active: false, platform_user_id: 'pin-1' }),
    ];
    const res = await call();
    expect(res.body.needs_reconnect).toEqual({ pinterest: 'parked' });
  });

  test('G (a) NB-b: a row scrubbed by a Meta data-deletion request (deleted-% marker, empty access_token) is NOT "needs reconnect"', async () => {
    db.accounts = [
      account({ platform: 'instagram', is_active: false, access_token: '', platform_user_id: 'deleted-0123456789abcdef01234567' }),
      account({ platform: 'threads', is_active: false, access_token: '', platform_user_id: 'deleted-89abcdef0123456701234567' }),
    ];
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(res.body.needs_reconnect).toEqual({});
    expect(res.body.reconnect_platforms).toEqual([]);
  });
});
