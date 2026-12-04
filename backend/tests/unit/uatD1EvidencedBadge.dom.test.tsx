/**
 * @jest-environment jsdom
 *
 * G-UAT-D1 D-W1 (owner decision, 2026-12-04): the "Not yet verified" CAVEAT BADGE.
 *   - ENGAGEMENT_OPERATION_EVIDENCED (lib/engagement/engagementTabPlatforms.ts) = the platforms with a recorded
 *     successful engagement operation (D-E2-1 evidence) - today LinkedIn only;
 *   - an inbox-capable platform in it: plain tab; NOT in it: "Not yet verified" (connected) or
 *     "Not connected · not yet verified" (no account), tooltip: comments may not be collected until app approval;
 *   - the badge never depends on VERIFIED_ENGAGEMENT_PLATFORMS (main marks five platforms api_verified with no
 *     evidence; the CT integration line empties it): both give IDENTICAL tabs;
 *   - Pinterest (not inbox-capable) gets no registry tab; "supports this platform" never appears on a badged tab.
 */
import React from 'react';
import { render } from '@testing-library/react';
import '@testing-library/jest-dom';

const SIX = ['linkedin', 'facebook', 'instagram', 'twitter', 'youtube', 'reddit'];
const BADGED = ['facebook', 'instagram', 'twitter', 'youtube', 'reddit'];

function buildWithVerified(verified: string[], input: Record<string, unknown>) {
  let out: any;
  jest.isolateModules(() => {
    jest.doMock('@/lib/engagementCapabilities', () => ({ ...jest.requireActual('@/lib/engagementCapabilities'), VERIFIED_ENGAGEMENT_PLATFORMS: verified }));
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    expect(require('@/lib/engagementCapabilities').VERIFIED_ENGAGEMENT_PLATFORMS).toEqual(verified);   // scenario exists
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    out = require('@/lib/engagement/engagementTabPlatforms').buildEngagementTabPlatforms(input);
  });
  return out;
}

describe('D-W1 caveat badge', () => {
  it('(1) VERIFIED empty (CT line) and VERIFIED = main\'s six give IDENTICAL tabs: LinkedIn plain, the other five badged', () => {
    for (const connected of [SIX, []]) {
      const input = { connected, reconnect: [], readFailed: false, listState: 'ready' };
      const empty = buildWithVerified([], input);
      const mainSix = buildWithVerified(SIX, input);
      expect(empty).toEqual(mainSix);
      if (connected.length) {
        expect(empty.state.linkedin).toBeUndefined();
        for (const p of BADGED) expect(empty.state[p]).toBe('not_yet_verified');
      } else {
        expect(empty.state.linkedin).toBe('not_connected');
        for (const p of BADGED) expect(empty.state[p]).toBe('unverified_not_connected');
      }
    }
  });

  it('(2) adding facebook to EVIDENCED drops its badge (control: instagram keeps it)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('@/lib/engagement/engagementTabPlatforms');
    expect(mod.ENGAGEMENT_OPERATION_EVIDENCED).toEqual(['linkedin']);
    const r = mod.buildEngagementTabPlatforms({ connected: SIX, reconnect: [], readFailed: false, listState: 'ready', evidenced: ['linkedin', 'facebook'] });
    expect(r.state.facebook).toBeUndefined();
    expect(r.state.instagram).toBe('not_yet_verified');
  });

  it('(3) Pinterest gets no registry tab (a CONNECTED Pinterest keeps its no-inbox tab)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { buildEngagementTabPlatforms } = require('@/lib/engagement/engagementTabPlatforms');
    expect(buildEngagementTabPlatforms({ connected: [], reconnect: [], readFailed: false, listState: 'ready' }).slugs).not.toContain('pinterest');
    expect(buildEngagementTabPlatforms({ connected: ['pinterest'], reconnect: [], readFailed: false, listState: 'ready' }).state.pinterest).toBe('connected_no_inbox');
  });

  it('(3) rendered: the badge words and tooltip; "supports this platform" appears nowhere', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { buildEngagementTabPlatforms } = require('@/lib/engagement/engagementTabPlatforms');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { PlatformTabs } = require('@/components/engagement/PlatformTabs');
    for (const connected of [SIX, ['linkedin']]) {
      const { slugs, state } = buildEngagementTabPlatforms({ connected, reconnect: [], readFailed: false, listState: 'ready' });
      const { container, getByTestId, queryByTestId, unmount } = render(
        <PlatformTabs counts={{}} selectedPlatform="all" onSelectPlatform={() => {}} platforms={slugs} connectionState={state} />,
      );
      expect(queryByTestId('tab-connection-linkedin')).toBeNull();                          // LinkedIn: plain
      for (const p of BADGED) {
        const b = getByTestId(`tab-connection-${p}`);
        expect(b).toHaveTextContent(/not yet verified/i);
        expect(b.getAttribute('title')).toMatch(/Comments may not be collected until this platform's app approval is confirmed\./);
      }
      expect(container.innerHTML).not.toMatch(/supports this platform/i);
      unmount();
    }
  });
});

describe('D-W1 Connect switch (UNVERIFIED_NOT_CONNECTED_KEEPS_CONNECT): both answers tested', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const load = () => require('@/lib/engagement/engagementTabPlatforms');
  it('the default is false (no Connect for unverified tabs) - only LinkedIn\'s not_connected is connectable', () => {
    const mod = load();
    expect(mod.UNVERIFIED_NOT_CONNECTED_KEEPS_CONNECT).toBe(false);
    const r = mod.buildEngagementTabPlatforms({ connected: [], reconnect: [], readFailed: false, listState: 'ready' });
    expect(r.connectable).toEqual(['linkedin']);
    // the page's Connect notice (InboxDashboard) takes state === 'not_connected': identical to `connectable` today
    expect(Object.keys(r.state).filter((k) => r.state[k] === 'not_connected')).toEqual(r.connectable);
  });
  it('switch ON: the unverified, not-connected tabs are connectable too, and KEEP their caveat state', () => {
    const r = load().buildEngagementTabPlatforms({ connected: [], reconnect: [], readFailed: false, listState: 'ready', unverifiedKeepsConnect: true });
    expect([...r.connectable].sort()).toEqual([...BADGED, 'linkedin'].sort());
    for (const p of BADGED) expect(r.state[p]).toBe('unverified_not_connected');
  });
  it('CONTROL: a failed read offers no Connect action either way', () => {
    for (const unverifiedKeepsConnect of [false, true]) {
      expect(load().buildEngagementTabPlatforms({ connected: [], reconnect: [], readFailed: true, unverifiedKeepsConnect }).connectable).toEqual([]);
    }
  });
});

describe('D-W1: no badge state anywhere says "supports this platform"', () => {
  it('every connectionState value rendered: none carries the support wording (the map is exhaustive)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { PlatformTabs } = require('@/components/engagement/PlatformTabs');
    const STATES = ['reconnect', 'not_connected', 'supported_not_connected', 'connected_no_inbox', 'not_yet_verified', 'unverified_not_connected'];
    const platforms = ['linkedin', 'facebook', 'instagram', 'twitter', 'youtube', 'reddit'];
    const connectionState = Object.fromEntries(platforms.map((p, i) => [p, STATES[i]]));
    const { container, getByTestId } = render(
      <PlatformTabs counts={{}} selectedPlatform="all" onSelectPlatform={() => {}} platforms={platforms} connectionState={connectionState} />,
    );
    for (const p of platforms) expect(getByTestId(`tab-connection-${p}`).getAttribute('title')).toBeTruthy();   // scenario exists
    expect(container.innerHTML).not.toMatch(/supports this platform/i);
  });
});
