/**
 * @jest-environment jsdom
 *
 * UAT-001 follow-up (owner 2026-12-01, items 6 and 7):
 *   - LinkedIn ALWAYS has an Engagement Center tab - connected, needing reconnection, or not connected - and a tab
 *     that is not a working connection carries a visible badge; connected platforms are unlabelled (CONTROL);
 *   - when the platform read failed, LinkedIn is not mislabelled "not connected" (state unknown);
 *   - the header shows a "not connected" notice with a Connect link;
 *   - the pairing panel gives step-by-step guidance per state, and a timed-out Connect says what to do.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('@/components/engagement/LinkedInOperationsPanel', () => ({ LinkedInOperationsPanel: () => null }));
jest.mock('@/components/engagement/BrowserOperationsPanel', () => ({ BrowserOperationsPanel: () => null }));
jest.mock('@/components/engagement/PlatformHealthStrip', () => ({ PlatformHealthStrip: () => null }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildEngagementTabPlatforms } = require('../../../lib/engagement/engagementTabPlatforms');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PlatformTabs } = require('../../../components/engagement/PlatformTabs');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { InboxHeader } = require('../../../components/engagement/inbox/InboxHeader');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ExtensionStatusPanel } = require('../../../components/engagement/ExtensionStatusPanel');

// UAT-05 (owner 2026-12-03) + G-UAT-D1 D-W1: the canonical registry's other inbox platforms (Facebook, Instagram,
// YouTube, Reddit here) also get tabs; without a recorded successful operation they are caveated
// ('unverified_not_connected'; a connected one 'not_yet_verified') - see uatD1EvidencedBadge.dom.test.tsx.
describe('buildEngagementTabPlatforms', () => {
  test('CONTROL: connected LinkedIn is a plain tab', () => {
    const r = buildEngagementTabPlatforms({ connected: ['linkedin', 'twitter'], reconnect: [], readFailed: false });
    expect(r.slugs.slice(0, 2)).toEqual(['linkedin', 'twitter']);
    expect(r.state).toEqual({ facebook: 'unverified_not_connected', instagram: 'unverified_not_connected', youtube: 'unverified_not_connected', reddit: 'unverified_not_connected', twitter: 'not_yet_verified' });
  });
  test('LinkedIn not connected: still a tab, labelled not_connected', () => {
    const r = buildEngagementTabPlatforms({ connected: ['twitter'], reconnect: [], readFailed: false });
    expect(r.slugs.slice(0, 2)).toEqual(['twitter', 'linkedin']);
    expect(r.state).toEqual({ facebook: 'unverified_not_connected', instagram: 'unverified_not_connected', youtube: 'unverified_not_connected', reddit: 'unverified_not_connected', twitter: 'not_yet_verified', linkedin: 'not_connected' });
  });
  test('LinkedIn parked: a tab labelled reconnect (not not_connected)', () => {
    const r = buildEngagementTabPlatforms({ connected: ['twitter'], reconnect: ['linkedin'], readFailed: false });
    expect(r.slugs.slice(0, 2)).toEqual(['twitter', 'linkedin']);
    expect(r.state).toEqual({ facebook: 'unverified_not_connected', instagram: 'unverified_not_connected', youtube: 'unverified_not_connected', reddit: 'unverified_not_connected', twitter: 'not_yet_verified', linkedin: 'reconnect' });
  });
  test('read failed: LinkedIn still has a tab but is not claimed "not connected"', () => {
    expect(buildEngagementTabPlatforms({ connected: [], reconnect: [], readFailed: true }))
      .toEqual({ slugs: ['linkedin'], state: {}, connectable: [] });
  });
});

describe('PlatformTabs connection badge', () => {
  const base = { counts: {}, selectedPlatform: 'all', onSelectPlatform: jest.fn() };
  test('a not-connected LinkedIn tab shows "Not connected"; a parked one "Reconnect"', () => {
    const { rerender } = render(<PlatformTabs {...base} platforms={['linkedin']} connectionState={{ linkedin: 'not_connected' }} />);
    expect(screen.getByTestId('tab-connection-linkedin')).toHaveTextContent('Not connected');
    rerender(<PlatformTabs {...base} platforms={['linkedin']} connectionState={{ linkedin: 'reconnect' }} />);
    expect(screen.getByTestId('tab-connection-linkedin')).toHaveTextContent('Reconnect');
  });
  test('CONTROL: a connected tab carries no badge', () => {
    render(<PlatformTabs {...base} platforms={['linkedin']} connectionState={{}} />);
    expect(screen.getByText('LinkedIn')).toBeInTheDocument();
    expect(screen.queryByTestId('tab-connection-linkedin')).not.toBeInTheDocument();
  });
});

describe('InboxHeader not-connected notice', () => {
  const header = (notConnectedPlatforms: string[]) => render(
    <InboxHeader
      queueStats={{ activeQueueFilter: 'Needs Response', actionableThreads: 0, connectedPlatformsCount: 0, visibleThreadCount: 0, refreshDisabled: false }}
      platformConnections={{ reconnectPlatforms: [], notConnectedPlatforms, error: null, onRetry: jest.fn() }}
      browserAssist={{
        enabled: false, hasLinkedInConnection: false,
        extensionPanel: { loading: false, error: null, authenticated: false, platforms: [], onRefresh: jest.fn(), onTogglePlatform: jest.fn(), onConnect: jest.fn() },
        linkedinPanel: {} as any, browserOpsPanel: {} as any,
      }}
      platformTabs={{ counts: {}, selectedPlatform: 'all', onSelectPlatform: jest.fn(), platforms: ['linkedin'] }}
      platformHealth={{ platforms: [], selectedPlatform: 'all' } as any}
      onRefreshWorkspace={jest.fn()}
      onSetQueueFilter={jest.fn()}
    />,
  );
  test('LinkedIn not connected: notice with a Connect link to /social-platforms', () => {
    header(['linkedin']);
    expect(screen.getByTestId('platform-not-connected')).toHaveTextContent('LinkedIn is not connected for this company');
    expect(screen.getByRole('link', { name: 'Connect' })).toHaveAttribute('href', '/social-platforms');
  });
  test('CONTROL: nothing not-connected renders no notice', () => {
    header([]);
    expect(screen.queryByTestId('platform-not-connected')).not.toBeInTheDocument();
  });
});

describe('Extension pairing guidance (pairing-only view)', () => {
  const panel = (over: Record<string, unknown>) => render(
    <ExtensionStatusPanel loading={false} error={null} authenticated={false} platforms={[]} onRefresh={jest.fn()}
      onTogglePlatform={jest.fn()} onConnect={jest.fn()} showPlatformGrid={false} {...over} />,
  );
  test('not detected: install, then reload and Connect', () => {
    panel({ error: 'Timed out waiting for OMNIVYRA_EXTENSION_STATUS_RESPONSE' });
    expect(screen.getByTestId('pairing-steps')).toHaveTextContent(/Install the "Omnivyra for LinkedIn" extension/);
    expect(screen.getByRole('button', { name: 'Connect extension' })).toBeVisible();
  });
  test('installed, not connected: press Connect extension, then reload LinkedIn tabs', () => {
    panel({});
    expect(screen.getByTestId('pairing-steps')).toHaveTextContent('Press Connect extension.');
    expect(screen.getByTestId('pairing-steps')).toHaveTextContent('reload any open LinkedIn tabs');
  });
  test('connected: reload LinkedIn tabs opened before connecting', () => {
    panel({ authenticated: true });
    expect(screen.getByTestId('pairing-steps')).toHaveTextContent('Reload any LinkedIn tab that was open before you connected');
  });
  test('a timed-out Connect explains what to do instead of the internal message name', async () => {
    panel({ onConnect: jest.fn(async () => { throw new Error('Timed out waiting for OMNIVYRA_CLAIM_CODE_RESULT'); }) });
    fireEvent.click(screen.getByRole('button', { name: 'Connect extension' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The extension did not respond'));
    expect(screen.getByRole('alert')).not.toHaveTextContent('OMNIVYRA_CLAIM_CODE_RESULT');
  });
  test('CONTROL: the full (flag-on) view has no pairing-steps list', () => {
    panel({ showPlatformGrid: true });
    expect(screen.queryByTestId('pairing-steps')).not.toBeInTheDocument();
  });
});
