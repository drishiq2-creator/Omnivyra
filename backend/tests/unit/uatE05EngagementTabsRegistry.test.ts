/**
 * UAT-05 / UAT-06 (owner 2026-12-03): the Engagement tabs reconcile the canonical registry
 * (lib/engagementCapabilities.ts VERIFIED_ENGAGEMENT_PLATFORMS) with the company's REAL connected accounts, and the
 * integrations route never derives Threads from Instagram / Meta.
 */
import { buildEngagementTabPlatforms } from '../../../lib/engagement/engagementTabPlatforms';
import { VERIFIED_ENGAGEMENT_PLATFORMS } from '../../../lib/engagementCapabilities';

describe('UAT-05 buildEngagementTabPlatforms', () => {
  it('the registry is what the owner expects (guards the premise of the next tests)', () => {
    expect([...VERIFIED_ENGAGEMENT_PLATFORMS].sort()).toEqual(['facebook', 'instagram', 'linkedin', 'reddit', 'twitter', 'youtube']);
  });
  it('YouTube and Reddit get tabs labelled supported-but-not-connected; LinkedIn alone feeds the Connect notice', () => {
    const { slugs, state } = buildEngagementTabPlatforms({ connected: ['facebook', 'instagram', 'twitter', 'pinterest'], reconnect: [], readFailed: false });
    expect(slugs).toEqual(expect.arrayContaining(['youtube', 'reddit', 'linkedin']));
    expect(state.youtube).toBe('supported_not_connected');
    expect(state.reddit).toBe('supported_not_connected');
    expect(state.linkedin).toBe('not_connected');
    // the page's Connect notice takes exactly the 'not_connected' tabs (InboxDashboard): YouTube / Reddit get no action
    expect(Object.keys(state).filter((k) => state[k] === 'not_connected')).toEqual(['linkedin']);
    // CONTROL: connected registry platforms carry no badge
    expect(state.facebook).toBeUndefined();
    expect(state.twitter).toBeUndefined();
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
    expect(state.youtube).toBe('supported_not_connected');
    expect(state.reddit).toBe('supported_not_connected');
  });
  it('CONTROL: a failed read labels nothing "not connected" and adds no registry tabs', () => {
    const { slugs, state } = buildEngagementTabPlatforms({ connected: [], reconnect: [], readFailed: true });
    expect(slugs).toEqual(['linkedin']);
    expect(state).toEqual({});
  });
});
