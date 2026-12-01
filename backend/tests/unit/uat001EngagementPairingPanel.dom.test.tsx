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

jest.mock('@/components/engagement/LinkedInOperationsPanel', () => ({
  LinkedInOperationsPanel: () => <div data-testid="linkedin-ops-panel" />,
}));
jest.mock('@/components/engagement/BrowserOperationsPanel', () => ({
  BrowserOperationsPanel: () => <div data-testid="browser-ops-panel" />,
}));
jest.mock('@/components/engagement/PlatformTabs', () => ({ PlatformTabs: () => <div data-testid="platform-tabs" /> }));
jest.mock('@/components/engagement/PlatformHealthStrip', () => ({ PlatformHealthStrip: () => <div data-testid="health-strip" /> }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { InboxHeader } = require('../../../components/engagement/inbox/InboxHeader');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavStoppedState } = require('../../../components/prospects/salesnav/SalesNavStoppedState');

const linkedInRow = {
  platform: 'linkedin', connected: true, workspaceEnabled: true, browserEnabled: true,
  hasOpenTab: true, openTabCount: 1, hasSalesNavigatorTab: true,
};

function renderHeader(over: {
  enabled?: boolean;
  authenticated?: boolean;
  error?: string | null;
  onConnect?: () => Promise<void>;
  platformConnections?: { reconnectPlatforms: string[]; error: string | null; onRetry: () => void };
} = {}) {
  const props = {
    queueStats: { activeQueueFilter: 'Needs Response', actionableThreads: 0, connectedPlatformsCount: 1, visibleThreadCount: 0, refreshDisabled: false },
    platformConnections: over.platformConnections,
    browserAssist: {
      enabled: over.enabled ?? false,
      hasLinkedInConnection: true,
      extensionPanel: {
        loading: false,
        error: over.error ?? null,
        authenticated: over.authenticated ?? false,
        platforms: [linkedInRow],
        onRefresh: jest.fn(),
        onTogglePlatform: jest.fn(async () => undefined),
        onConnect: over.onConnect ?? jest.fn(async () => undefined),
      },
      linkedinPanel: {} as any,
      browserOpsPanel: {} as any,
    },
    platformTabs: {} as any,
    platformHealth: {} as any,
    onRefreshWorkspace: jest.fn(),
    onSetQueueFilter: jest.fn(),
  };
  return render(<InboxHeader {...props} />);
}

describe('UAT-001 Engagement Center extension pairing', () => {
  it('shows the pairing panel with Connect extension while the browser-assist flag is OFF', () => {
    renderHeader({ enabled: false });
    expect(screen.getByText('Omnivyra for LinkedIn extension')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect extension' })).toBeInTheDocument();
    expect(screen.getByText(/works on LinkedIn only/)).toBeInTheDocument();
  });

  it('flag OFF: no browser-assist grid and no gated panels (nothing claims Sales Navigator or browser fallback)', () => {
    renderHeader({ enabled: false, authenticated: true });
    expect(screen.queryByText(/Sales Navigator is open and ready/)).not.toBeInTheDocument();
    expect(screen.queryByText('Sales Navigator tab active')).not.toBeInTheDocument();
    expect(screen.queryByTestId('linkedin-ops-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('browser-ops-panel')).not.toBeInTheDocument();
  });

  it('CONTROL: flag ON keeps the full grid and the gated panels', () => {
    renderHeader({ enabled: true, authenticated: true });
    expect(screen.getByText('Omnivyra Extension')).toBeInTheDocument();
    expect(screen.getByText('Sales Navigator tab active')).toBeInTheDocument();
    expect(screen.getByTestId('linkedin-ops-panel')).toBeInTheDocument();
    expect(screen.getByTestId('browser-ops-panel')).toBeInTheDocument();
  });

  it('a failed Connect is shown, not swallowed', async () => {
    renderHeader({ onConnect: jest.fn(async () => { throw new Error('Claim code expired'); }) });
    fireEvent.click(screen.getByRole('button', { name: 'Connect extension' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Claim code expired'));
  });

  it('an extension that is not installed reads "Not detected", not "Disconnected"', () => {
    renderHeader({ enabled: false, error: 'Timed out waiting for OMNIVYRA_EXTENSION_STATUS_RESPONSE' });
    expect(screen.getByText('Not detected')).toBeInTheDocument();
    expect(screen.queryByText('Disconnected')).not.toBeInTheDocument();
    expect(screen.getByText(/was not detected in this browser/)).toBeInTheDocument();
  });

  it('a parked platform shows a reconnect notice linking to /social-platforms', () => {
    renderHeader({ platformConnections: { reconnectPlatforms: ['linkedin'], error: null, onRetry: jest.fn() } });
    expect(screen.getByRole('status')).toHaveTextContent('LinkedIn needs to be reconnected');
    expect(screen.getByRole('link', { name: 'Reconnect' })).toHaveAttribute('href', '/social-platforms');
  });

  it('a failed platform read shows an explicit error with Retry', () => {
    const onRetry = jest.fn();
    renderHeader({ platformConnections: { reconnectPlatforms: [], error: 'Service unavailable', onRetry } });
    expect(screen.getByRole('alert')).toHaveTextContent("couldn't load your connected platforms");
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('CONTROL: nothing parked and no error renders neither notice', () => {
    renderHeader({ platformConnections: { reconnectPlatforms: [], error: null, onRetry: jest.fn() } });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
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
