/**
 * UAT-06 / UAT-07 (owner 2026-12-03), platform health (backend/services/platformHealth/platformHealthService.ts):
 *   UAT-06  Threads is a platform of the company ONLY when a real social_accounts row with platform 'threads' exists
 *           (metaDerivedAccountsService writes one only when Graph returns a threads_account). An Instagram account
 *           alone no longer adds Threads.
 *   UAT-07  an alive engagement-extension heartbeat marks ONLY LinkedIn as connected via the extension - the extension
 *           acts on LinkedIn only; Facebook / Instagram / X are never presented as extension-controlled.
 * REAL service; only the DB client and the platform-list reads are doubled.
 */
const mockConfig = { ENCRYPTION_KEY: 'd'.repeat(64) };
jest.mock('@/config', () => ({ config: mockConfig }));

type Row = Record<string, unknown>;
let sessions: Row[] = [];
function mockFrom(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  const q: any = {};
  for (const m of ['select', 'limit', 'order', 'in', 'or']) q[m] = () => q;
  q.eq = (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q; };
  q.gte = (c: string, v: string) => { filters.push((r) => r[c] != null && String(r[c]) >= v); return q; };
  q.then = (res: any, rej: any) => {
    if (table !== 'extension_sessions') return Promise.resolve({ data: [], error: null }).then(res, rej);
    return Promise.resolve({ data: sessions.filter((r) => filters.every((f) => f(r))), error: null }).then(res, rej);
  };
  q.maybeSingle = () => Promise.resolve({ data: null, error: null });
  return q;
}
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => mockFrom(t) } }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => mockFrom(t) }));
const lists: { tokens: string[]; active: string[] } = { tokens: [], active: [] };
jest.mock('../../services/platformTokenService', () => ({
  getPlatformsWithTokensForOrg: async () => lists.tokens,
  getPlatformsWithActiveSocialAccountsForOrg: async () => lists.active,
  // W-2: the integration line's platformHealthService also reads these two (none here)
  getPlatformsNeedingReconnectForOrg: async () => [],
  getPlatformsIntegrationUnavailableForOrg: async () => [],
}));

import { getPlatformHealth } from '../../services/platformHealth/platformHealthService';

const ORG = '00000000-0000-0000-0000-0000000000e6';
const fresh = () => new Date(Date.now() - 60_000).toISOString();
const platforms = async () => (await getPlatformHealth(ORG)).map((h) => h.platform);

beforeEach(() => { sessions = []; lists.tokens = []; lists.active = []; });

describe('UAT-06: Threads only from a real Threads account', () => {
  it('an Instagram account alone -> Instagram, NO Threads', async () => {
    lists.active = ['instagram'];
    lists.tokens = ['instagram'];
    const p = await platforms();
    expect(p).toContain('instagram');
    expect(p).not.toContain('threads');
  });
  it('CONTROL: a real Threads row (platform threads, as metaDerivedAccountsService writes it) -> Threads is listed', async () => {
    lists.active = ['instagram', 'threads'];
    lists.tokens = ['instagram', 'threads'];
    const h = (await getPlatformHealth(ORG)).find((x) => x.platform === 'threads');
    expect(h).toBeDefined();
    expect(h!.admin_configured).toBe(true);
  });
});

describe('UAT-07: an extension heartbeat lights LinkedIn only', () => {
  beforeEach(() => {
    lists.active = ['linkedin', 'facebook', 'instagram', 'twitter'];
    sessions = [{ org_id: ORG, product: 'linkedin_engagement', last_seen: fresh() }];
  });
  it('CONTROL: LinkedIn is connected via the extension', async () => {
    const li = (await getPlatformHealth(ORG)).find((h) => h.platform === 'linkedin')!;
    expect(li.connected_via).toContain('extension');
    expect(li.ingress.extension_events).toBe('active');
  });
  it.each(['facebook', 'instagram', 'twitter'])('%s is NOT presented as extension-connected', async (p) => {
    const h = (await getPlatformHealth(ORG)).find((x) => x.platform === p)!;
    expect(h).toBeDefined();
    expect(h.connected_via).not.toContain('extension');
    expect(h.ingress.extension_events).toBe('none');
    expect(h.has_live_connection).toBe(false);   // no API token in this case, so nothing is live
  });
});
