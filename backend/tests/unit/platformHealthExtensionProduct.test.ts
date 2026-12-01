/**
 * Agent D (2026-11-29, register D-Q3): the platform-health badge's extension liveness counts only an ENGAGEMENT (or
 * legacy, product NULL) heartbeat. A Sales Navigator-only package (product 'salesnav', from its signed token) runs no
 * engagement work, so it must not mark the engagement inbox platforms 'connected via extension'.
 * REAL service; the DB double APPLIES the org, last_seen and or(product) filters; before 20270315000030 (no product
 * column) the read falls back to today's (every row is legacy then).
 */
const mockConfig = { ENCRYPTION_KEY: 'd'.repeat(64) };
jest.mock('@/config', () => ({ config: mockConfig }));

type Row = Record<string, unknown>;
let sessions: Row[] = [];
let productColumnMissing = false;
const orCalls: string[] = [];
function mockFrom(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let usesProduct = false;
  const q: any = {};
  for (const m of ['select', 'limit', 'order', 'in']) q[m] = () => q;
  q.eq = (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q; };
  q.gte = (c: string, v: string) => { filters.push((r) => r[c] != null && String(r[c]) >= v); return q; };
  q.or = (expr: string) => {
    orCalls.push(expr);
    usesProduct = true;
    const terms = expr.split(',').map((t) => {
      const m = /^product\.(is|eq)\.(.*)$/.exec(t);
      if (!m) throw new Error(`unsupported or term ${t}`);
      return m[1] === 'is' ? (r: Row) => (r.product ?? null) === null : (r: Row) => r.product === m[2];
    });
    filters.push((r) => terms.some((f) => f(r)));
    return q;
  };
  q.then = (res: any, rej: any) => {
    if (table !== 'extension_sessions') return Promise.resolve({ data: [], error: null }).then(res, rej);
    if (usesProduct && productColumnMissing) return Promise.resolve({ data: null, error: { code: '42703', message: 'column product does not exist' } }).then(res, rej);
    return Promise.resolve({ data: sessions.filter((r) => filters.every((f) => f(r))), error: null }).then(res, rej);
  };
  q.maybeSingle = () => Promise.resolve({ data: null, error: null });
  return q;
}
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => mockFrom(t) } }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => mockFrom(t) }));
jest.mock('../../services/platformTokenService', () => ({
  getPlatformsWithTokensForOrg: async () => ['linkedin'],
  getPlatformsWithActiveSocialAccountsForOrg: async () => [],
}));

import { getPlatformHealth } from '../../services/platformHealth/platformHealthService';

const ORG = '00000000-0000-0000-0000-0000000000d1';
const fresh = () => new Date(Date.now() - 60_000).toISOString();
const viaExtension = async () => (await getPlatformHealth(ORG)).find((h) => h.platform === 'linkedin')!.connected_via.includes('extension');

beforeEach(() => { sessions = []; productColumnMissing = false; orCalls.length = 0; });

describe('platform health: only an engagement (or legacy) heartbeat lights the inbox badges', () => {
  it('CONTROL: a fresh linkedin_engagement heartbeat -> connected via extension', async () => {
    sessions = [{ org_id: ORG, product: 'linkedin_engagement', last_seen: fresh() }];
    expect(await viaExtension()).toBe(true);
  });
  it('CONTROL: a fresh legacy (product NULL) heartbeat -> connected via extension (today\'s rows unchanged)', async () => {
    sessions = [{ org_id: ORG, product: null, last_seen: fresh() }];
    expect(await viaExtension()).toBe(true);
  });
  it('a fresh Sales Navigator-only heartbeat -> NOT connected via extension', async () => {
    sessions = [{ org_id: ORG, product: 'salesnav', last_seen: fresh() }];
    expect(await viaExtension()).toBe(false);
    expect(orCalls).toEqual(['product.is.null,product.eq.linkedin_engagement']);
  });
  it('another company\'s engagement heartbeat never counts; a stale one never counts', async () => {
    sessions = [
      { org_id: 'other-org', product: 'linkedin_engagement', last_seen: fresh() },
      { org_id: ORG, product: 'linkedin_engagement', last_seen: new Date(Date.now() - 11 * 60_000).toISOString() },
    ];
    expect(await viaExtension()).toBe(false);
  });
  it('before 20270315000030 (no product column): today\'s read, any fresh row counts', async () => {
    productColumnMissing = true;
    sessions = [{ org_id: ORG, last_seen: fresh() }];
    expect(await viaExtension()).toBe(true);
  });
});
