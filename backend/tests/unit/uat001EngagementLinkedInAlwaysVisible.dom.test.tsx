/**
 * @jest-environment jsdom
 *
 * UAT-001 follow-up (owner 2026-12-01, items 6 and 7):
 *   - LinkedIn ALWAYS has an Engagement Center tab - connected, needing reconnection, or not connected - and a tab
 *     that is not a working connection carries a visible badge; connected platforms are unlabelled (CONTROL);
 *   - when the platform read failed, LinkedIn is not mislabelled "not connected" (state unknown);
 *   - the header shows LinkedIn's chip with a warning dot to LinkedIn settings (was a "not connected" notice; redesign D2);
 *   - the pairing panel gives step-by-step guidance per state, and a timed-out Connect says what to do.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';


// eslint-disable-next-line @typescript-eslint/no-var-requires
const { InboxHeader } = require('../../../components/engagement/inbox/InboxHeader');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ExtensionStatusPanel } = require('../../../components/engagement/ExtensionStatusPanel');

// The old tab builder + PlatformTabs were removed (dead code after the redesign); "LinkedIn is always there, labelled
// when it is not a working connection, and a failed read claims nothing" is pinned on the chip row in
// engagementChipsC8 / uatE05EngagementTabsRegistry, and on the header below.
describe('InboxHeader: a not-connected LinkedIn keeps its chip with a warning dot (Engagement redesign D2)', () => {
  // The "not connected" notice became the chip's dot, linking to LinkedIn settings (which links on to /social-platforms).
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { buildEngagementChips } = require('../../../lib/engagement/engagementChips');
  const header = (connected: string[]) => render(
    <InboxHeader
      chips={buildEngagementChips({ connected, reconnect: [], listState: 'ready', readFailed: false })}
      counts={{ all: { messages: 0, reactions: 0 }, byPlatform: {} }}
      selectedPlatform="all" onSelectPlatform={jest.fn()}
      platformsReadError={null} onRetryPlatforms={jest.fn()} refreshDisabled={false} onRefresh={jest.fn()} settingsHref="/settings/integrations/linkedin"
    />,
  );
  test('LinkedIn not connected: chip + dot linking to LinkedIn settings', () => {
    header([]);
    expect(screen.getByTestId('chip-linkedin')).toBeInTheDocument();
    expect(screen.getByTestId('chip-attention-linkedin')).toHaveAttribute('href', '/settings/integrations/linkedin#connection');
  });
  test('CONTROL: connected LinkedIn has no dot', () => {
    header(['linkedin']);
    expect(screen.queryByTestId('chip-attention-linkedin')).not.toBeInTheDocument();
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
