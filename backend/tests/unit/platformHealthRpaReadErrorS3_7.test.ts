/**
 * Review2 S3-7: getPlatformHealth reported a failed rpa_sessions read as
 * rpa_session 'none' / egress rpa 'no_session' ("never connected, log in") -
 * the read error was swallowed as absence. It is now 'unknown' (and egress
 * 'unverified': cannot prove either way). REAL service; only the DB and the
 * token service are faked.
 */
const mockConfig = { ENCRYPTION_KEY: 'd'.repeat(64) };
jest.mock('@/config', () => ({ config: mockConfig }));

let rpaReadFails = false;
let rpaThrows = false;
function mockFrom(table: string) {
  const q: any = {};
  for (const m of ['select', 'eq', 'gte', 'limit', 'order', 'in']) q[m] = () => q;
  q.then = (res: any, rej: any) => {
    if (table === 'rpa_sessions' && rpaThrows) return Promise.reject(new Error('socket closed')).then(res, rej);
    if (table === 'rpa_sessions' && rpaReadFails) return Promise.resolve({ data: null, error: { message: 'synthetic read failure' } }).then(res, rej);
    return Promise.resolve({ data: [], error: null }).then(res, rej);
  };
  q.maybeSingle = () => Promise.resolve({ data: null, error: null });
  return q;
}
jest.mock('../../db/supabaseClient', () => ({ supabase: { from: (t: string) => mockFrom(t) } }));
jest.mock('../../db/writeOwner', () => ({ ownedDbTable: (t: string) => mockFrom(t) }));
jest.mock('../../services/platformTokenService', () => ({
  // linkedin is visible through an API token, so its row exists whatever the RPA read does.
  getPlatformsWithTokensForOrg: async () => ['linkedin'],
  getPlatformsWithActiveSocialAccountsForOrg: async () => [],
}));

import { getPlatformHealth } from '../../services/platformHealth/platformHealthService';

const ORG = '00000000-0000-0000-0000-0000000000c3';
const linkedin = async () => (await getPlatformHealth(ORG)).find((h) => h.platform === 'linkedin')!;

beforeEach(() => { rpaReadFails = false; rpaThrows = false; });

describe('S3-7: an unreadable RPA session store is unknown, never none', () => {
  it('CONTROL: a successful empty read -> none / no_session (truly no stored session)', async () => {
    const h = await linkedin();
    expect(h.rpa_session).toBe('none');
    expect(h.egress.reply.rpa).toBe('no_session');
  });

  it('read error -> rpa_session unknown, egress rpa unverified (not no_session)', async () => {
    rpaReadFails = true;
    const h = await linkedin();
    expect(h.rpa_session).toBe('unknown');
    expect(h.rpa_session_reason).toBeNull();
    expect(h.egress.reply.rpa).toBe('unverified');
    expect(h.egress.like.rpa).toBe('unverified');
    expect(h.connected_via).not.toContain('rpa');
  });

  it('a thrown read -> unknown as well', async () => {
    rpaThrows = true;
    expect((await linkedin()).rpa_session).toBe('unknown');
  });

  it('actions without an RPA script stay none (unchanged)', async () => {
    rpaReadFails = true;
    expect((await linkedin()).egress.dm.rpa).toBe('none');
  });
});
