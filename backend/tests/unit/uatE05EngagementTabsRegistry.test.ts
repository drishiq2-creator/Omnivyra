/**
 * UAT-05 / UAT-06 (owner 2026-12-03): the Engagement tabs reconcile the canonical registry
 * (lib/engagementCapabilities.ts VERIFIED_ENGAGEMENT_PLATFORMS) with the company's REAL connected accounts, and the
 * integrations route never derives Threads from Instagram / Meta.
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildEngagementTabPlatforms, INBOX_CAPABLE_PLATFORMS } from '../../../lib/engagement/engagementTabPlatforms';
import { ENGAGEMENT_PLATFORMS } from '../../../lib/engagementCapabilities';

describe('UAT-05 buildEngagementTabPlatforms', () => {
  it('the canonical registry includes YouTube and Reddit (guards the premise of the next tests)', () => {
    expect(ENGAGEMENT_PLATFORMS).toEqual(expect.arrayContaining(['linkedin', 'youtube', 'reddit', 'tiktok', 'pinterest']));
  });
  it('INBOX_CAPABLE_PLATFORMS = exactly the platforms with a comment normaliser in the ingestion service', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../services/engagementIngestionService.ts'), 'utf8');
    const normalised = Array.from(src.matchAll(/if \(p === '([a-z]+)'(?: \|\| p === '[a-z]+')?\) return normalize\w+Comments/g)).map((m) => m[1]).sort();
    expect(normalised.length).toBeGreaterThan(0);
    expect([...INBOX_CAPABLE_PLATFORMS].sort()).toEqual(normalised);
  });
  // G-UAT-D1 D-W1 (owner): an inbox platform without a recorded successful operation carries the caveat badge.
  it('YouTube and Reddit get "not connected, not yet verified" tabs; LinkedIn alone feeds the Connect notice', () => {
    const { slugs, state, connectable } = buildEngagementTabPlatforms({ connected: ['facebook', 'instagram', 'twitter', 'pinterest'], reconnect: [], readFailed: false });
    expect(slugs).toEqual(expect.arrayContaining(['youtube', 'reddit', 'linkedin']));
    expect(state.youtube).toBe('unverified_not_connected');
    expect(state.reddit).toBe('unverified_not_connected');
    expect(state.linkedin).toBe('not_connected');
    // the page's Connect notice takes exactly the 'not_connected' tabs (InboxDashboard): YouTube / Reddit get no action
    expect(Object.keys(state).filter((k) => state[k] === 'not_connected')).toEqual(['linkedin']);
    expect(connectable).toEqual(['linkedin']);
    // connected inbox platforms without evidence carry the caveat; Pinterest stays "no inbox"
    expect(state.facebook).toBe('not_yet_verified');
    expect(state.twitter).toBe('not_yet_verified');
    expect(state.pinterest).toBe('connected_no_inbox');
  });
  it('TikTok (no verified inbox action, not configured) gets NO tab unless an account is connected', () => {
    expect(buildEngagementTabPlatforms({ connected: [], reconnect: [], readFailed: false }).slugs).not.toContain('tiktok');
    const withTikTok = buildEngagementTabPlatforms({ connected: ['tiktok'], reconnect: [], readFailed: false });
    expect(withTikTok.state.tiktok).toBe('connected_no_inbox');
  });
  it('a connected platform outside the registry (Pinterest, real Threads) keeps its tab, labelled no-inbox', () => {
    const { slugs, state } = buildEngagementTabPlatforms({ connected: ['pinterest', 'threads'], reconnect: [], readFailed: false });
    expect(slugs).toEqual(expect.arrayContaining(['pinterest', 'threads']));
    expect(state.pinterest).toBe('connected_no_inbox');
    expect(state.threads).toBe('connected_no_inbox');
  });
  it.each(['loading', 'unknown'] as const)('listState %s (not read yet / unreadable) -> NO "not connected" badge, no registry tabs', (listState) => {
    const { slugs, state } = buildEngagementTabPlatforms({ connected: [], reconnect: [], readFailed: false, listState });
    expect(slugs).toEqual(['linkedin']);
    expect(state).toEqual({});
  });
  it('CONTROL: a SUCCESSFUL empty read (listState ready) does show "not connected" and the registry tabs', () => {
    const { state } = buildEngagementTabPlatforms({ connected: [], reconnect: [], readFailed: false, listState: 'ready' });
    expect(state.linkedin).toBe('not_connected');
    expect(state.youtube).toBe('unverified_not_connected');
    expect(state.reddit).toBe('unverified_not_connected');
  });
  it('CONTROL: a failed read labels nothing "not connected" and adds no registry tabs', () => {
    const { slugs, state } = buildEngagementTabPlatforms({ connected: [], reconnect: [], readFailed: true });
    expect(slugs).toEqual(['linkedin']);
    expect(state).toEqual({});
  });
});

describe('W-1: the tabs do NOT depend on app approval (VERIFIED_ENGAGEMENT_PLATFORMS mocked EMPTY)', () => {
  it('LinkedIn keeps its inbox; YouTube and Reddit still get their (caveated) "Not connected" tabs', () => {
    jest.isolateModules(() => {
      jest.doMock('@/lib/engagementCapabilities', () => ({ ...jest.requireActual('@/lib/engagementCapabilities'), VERIFIED_ENGAGEMENT_PLATFORMS: [] }));
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const caps = require('@/lib/engagementCapabilities');
      expect(caps.VERIFIED_ENGAGEMENT_PLATFORMS).toEqual([]);           // scenario exists: the set IS empty
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { buildEngagementTabPlatforms: build } = require('@/lib/engagement/engagementTabPlatforms');
      const { slugs, state } = build({ connected: ['linkedin', 'facebook'], reconnect: [], readFailed: false, listState: 'ready' });
      expect(state.linkedin).toBeUndefined();                           // a plain, working tab - not "Connected, no inbox"
      expect(state.facebook).toBe('not_yet_verified');                  // the caveat (D-W1), never "no inbox"
      expect(slugs).toEqual(expect.arrayContaining(['youtube', 'reddit']));
      expect(state.youtube).toBe('unverified_not_connected');
      expect(state.reddit).toBe('unverified_not_connected');
    });
  });
});
