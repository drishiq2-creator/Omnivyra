/**
 * @jest-environment jsdom
 *
 * UAT-05 (owner 2026-12-03): the rendered tab badges. YouTube / Reddit (registry, no account) say "Not connected" and
 * the tab bar offers no connect control; a connected platform with no verified inbox action says "Connected, no
 * inbox" in NEUTRAL styling; Reconnect stays amber.
 */
import React from 'react';
import { render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { PlatformTabs } from '../../../components/engagement/PlatformTabs';
import { buildEngagementTabPlatforms } from '../../../lib/engagement/engagementTabPlatforms';

function renderTabs(input: Parameters<typeof buildEngagementTabPlatforms>[0]) {
  const { slugs, state } = buildEngagementTabPlatforms(input);
  return render(<PlatformTabs counts={{}} selectedPlatform="all" onSelectPlatform={() => {}} platforms={slugs} connectionState={state} />);
}

describe('UAT-05 PlatformTabs badges', () => {
  it('YouTube and Reddit: "Not connected" (caveated), amber, no connect control anywhere in the tab bar', () => {
    const { container } = renderTabs({ connected: ['linkedin', 'twitter'], reconnect: [], readFailed: false, listState: 'ready' });
    for (const p of ['youtube', 'reddit']) {
      const b = screen.getByTestId(`tab-connection-${p}`);
      expect(b).toHaveTextContent('Not connected');
      expect(b.className).toMatch(/amber/);
    }
    expect(within(container).queryByRole('link')).toBeNull();
    // tabs are named "<Platform> <badge>"; no control is named Connect / Reconnect
    expect(within(container).queryByRole('button', { name: /^(connect|reconnect)/i })).toBeNull();
    // CONTROL: the connected, evidenced platform (LinkedIn) has no badge; connected X carries the D-W1 caveat
    expect(screen.queryByTestId('tab-connection-linkedin')).toBeNull();
    expect(screen.getByTestId('tab-connection-twitter')).toHaveTextContent('Not yet verified');
  });
  it('"Connected, no inbox" is neutral (slate), never amber; Reconnect stays amber', () => {
    renderTabs({ connected: ['pinterest', 'threads'], reconnect: ['linkedin'], readFailed: false, listState: 'ready' });
    const pin = screen.getByTestId('tab-connection-pinterest');
    expect(pin).toHaveTextContent('Connected, no inbox');
    expect(pin.className).toMatch(/slate/);
    expect(pin.className).not.toMatch(/amber/);
    const re = screen.getByTestId('tab-connection-linkedin');
    expect(re).toHaveTextContent('Reconnect');
    expect(re.className).toMatch(/amber/);
  });
  it('a failed read renders no "Not connected" badge at all', () => {
    renderTabs({ connected: [], reconnect: [], readFailed: true });
    expect(screen.queryByText('Not connected')).toBeNull();
  });
});
