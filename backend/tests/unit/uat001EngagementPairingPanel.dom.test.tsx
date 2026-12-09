/**
 * @jest-environment jsdom
 *
 * UAT-001 (owner 2026-12-01): on /engagement the LinkedIn extension pairing UI was invisible and LinkedIn vanished.
 *
 *   - the extension pairing panel (status + Connect extension) renders with the browser-assist flag OFF;
 *   - flag OFF = pairing-only view: no per-platform browser-assist grid (which claims "browser fallback is ready"
 *     for platforms the extension refuses, and "Sales Navigator ... ready"), and the LinkedIn operations / browser
 *     operations panels stay absent;
 *   - CONTROL: flag ON still renders the full grid and the gated panels, exactly as before;
 *   - a failed Connect is shown, not swallowed;
 *   - an extension that is not installed reads "Not detected" (neutral), not a red "Disconnected";
 *   - a parked platform renders a "needs to be reconnected" notice linking to /social-platforms;
 *   - a failed connected-platform read renders an explicit error with Retry;
 *   - the Sales Navigator stopped page says where extension sign-in went, and still offers no pairing.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

// Engagement redesign (owner 2026-12-07): the pairing panel moved from the /engagement header to
// /settings/integrations/linkedin (same ExtensionStatusPanel, see engagementPlatformSettingsC4C7); the LinkedIn /
// browser operations panels left /engagement; parked / not-connected notices became chip dots. The UAT-001 promises
// are pinned where they now live: the panel itself, and the new header's dots and read-failure line.

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ExtensionStatusPanel } = require('../../../components/engagement/ExtensionStatusPanel');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { InboxHeader } = require('../../../components/engagement/inbox/InboxHeader');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildEngagementChips } = require('../../../lib/engagement/engagementChips');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavStoppedState } = require('../../../components/prospects/salesnav/SalesNavStoppedState');

const linkedInRow = {
  platform: 'linkedin', connected: true, workspaceEnabled: true, browserEnabled: true,
  hasOpenTab: true, openTabCount: 1, hasSalesNavigatorTab: true,
};

function renderPanel(over: { enabled?: boolean; authenticated?: boolean; error?: string | null; onConnect?: () => Promise<void> } = {}) {
  return render(
    <ExtensionStatusPanel
      loading={false}
      error={over.error ?? null}
      authenticated={over.authenticated ?? false}
      platforms={[linkedInRow]}
      onRefresh={jest.fn()}
      onTogglePlatform={jest.fn(async () => undefined)}
      onConnect={over.onConnect ?? jest.fn(async () => undefined)}
      showPlatformGrid={over.enabled ?? false}
    />,
  );
}

function renderHeader(over: { reconnect?: string[]; error?: string | null; onRetry?: () => void } = {}) {
  return render(
    <InboxHeader
      chips={buildEngagementChips({ connected: ['linkedin'], reconnect: over.reconnect ?? [], listState: over.error ? 'unknown' : 'ready', readFailed: Boolean(over.error) })}
      counts={{ all: { messages: 0, reactions: 0 }, byPlatform: {} }}
      selectedPlatform="all" onSelectPlatform={jest.fn()}
      platformsReadError={over.error ?? null} onRetryPlatforms={over.onRetry ?? jest.fn()} refreshDisabled={false} onRefresh={jest.fn()} settingsHref="/settings/integrations/linkedin"
    />,
  );
}

describe('UAT-001 Engagement extension pairing (panel now on LinkedIn settings)', () => {
  it('shows the pairing panel with Connect extension while the browser-assist flag is OFF', () => {
    renderPanel({ enabled: false });
    expect(screen.getByText('Omnivyra for LinkedIn extension')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect extension' })).toBeInTheDocument();
    expect(screen.getByText(/works on LinkedIn only/)).toBeInTheDocument();
  });

  it('flag OFF: no browser-assist grid (nothing claims Sales Navigator or browser fallback)', () => {
    renderPanel({ enabled: false, authenticated: true });
    expect(screen.queryByText(/Sales Navigator is open and ready/)).not.toBeInTheDocument();
    expect(screen.queryByText('Sales Navigator tab active')).not.toBeInTheDocument();
  });

  it('CONTROL: flag ON keeps the full grid', () => {
    renderPanel({ enabled: true, authenticated: true });
    expect(screen.getByText('Omnivyra Extension')).toBeInTheDocument();
    expect(screen.getByText('Sales Navigator tab active')).toBeInTheDocument();
  });

  it('a failed Connect is shown, not swallowed', async () => {
    renderPanel({ onConnect: jest.fn(async () => { throw new Error('Claim code expired'); }) });
    fireEvent.click(screen.getByRole('button', { name: 'Connect extension' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Claim code expired'));
  });

  it('an extension that is not installed reads "Not detected", not "Disconnected"', () => {
    renderPanel({ enabled: false, error: 'Timed out waiting for OMNIVYRA_EXTENSION_STATUS_RESPONSE' });
    expect(screen.getByText('Not detected')).toBeInTheDocument();
    expect(screen.queryByText('Disconnected')).not.toBeInTheDocument();
    expect(screen.getByText(/was not detected in this browser/)).toBeInTheDocument();
  });

  it('/engagement: the header renders no pairing panel', () => {
    renderHeader();
    expect(screen.queryByText('Omnivyra for LinkedIn extension')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect extension' })).not.toBeInTheDocument();
  });

  it('a parked platform keeps its chip with a reconnect dot to its settings page', () => {
    renderHeader({ reconnect: ['instagram'] });
    expect(screen.getByTestId('chip-attention-instagram')).toHaveAttribute('href', '/settings/integrations/instagram#connection');
  });

  it('a failed platform read shows an explicit error with Retry', () => {
    const onRetry = jest.fn();
    renderHeader({ error: 'Service unavailable', onRetry });
    expect(screen.getByRole('alert')).toHaveTextContent("couldn't load your connected platforms");
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('CONTROL: nothing parked and no error renders neither a dot nor an alert', () => {
    renderHeader();
    expect(screen.queryAllByTestId(/^chip-attention-/)).toHaveLength(0);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('UAT-001 Sales Navigator stopped page', () => {
  // Revised by the owner 2026-12-01: the extension's Omnivyra sign-in IS testable under the stop (from the readiness
  // panel, r31SalesNavReadinessPanel.dom.test.tsx); reading LinkedIn and extraction are not. The stopped state itself
  // still renders no control.
  it('says the extension can be signed in to Omnivyra but reads nothing from LinkedIn, and renders no control itself', () => {
    render(<SalesNavStoppedState importEnabled={false} />);
    const note = screen.getByTestId('salesnav-extension-note');
    expect(note).toHaveTextContent(/can still sign the Omnivyra Sales Navigator extension in to Omnivyra/);
    expect(note).toHaveTextContent(/reads nothing from LinkedIn while this is switched off/);
    expect(note).not.toHaveTextContent(/cannot be signed in/);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
