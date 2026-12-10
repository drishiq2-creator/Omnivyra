/**
 * @jest-environment jsdom
 *
 * Engagement redesign C9 (map 4d): text that sent users to /engagement ("the Engagement Center") for the LinkedIn
 * extension now names where it is: Settings -> Integrations -> LinkedIn (/settings/integrations/linkedin). The Sales
 * Navigator extension is signed in from its own settings page (PR #506), not from Prospects.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavStoppedState } = require('../../../components/prospects/salesnav/SalesNavStoppedState');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ExtensionStatusPanel, PAIRING_SCOPE_NOTE } = require('../../../components/engagement/ExtensionStatusPanel');

describe('C9 wording', () => {
  it('Sales Navigator stopped page: the LinkedIn extension is connected from LinkedIn settings (linked), not "the Engagement Center"', () => {
    render(<SalesNavStoppedState />);
    const note = screen.getByTestId('salesnav-extension-note');
    expect(note).not.toHaveTextContent(/Engagement Center/);
    const link = screen.getByRole('link', { name: 'LinkedIn settings' });
    expect(link).toHaveAttribute('href', '/settings/integrations/linkedin#browser-extension');
    // the Sales Navigator settings link is unchanged
    expect(screen.getByRole('link', { name: 'Sales Navigator settings' })).toHaveAttribute('href', '/settings/integrations/sales-navigator#sn-browser-extension');
  });

  it('pairing scope note: the Sales Navigator extension is signed in from Sales Navigator settings', () => {
    expect(PAIRING_SCOPE_NOTE).toContain('works on LinkedIn only');
    expect(PAIRING_SCOPE_NOTE).toContain('Settings → Integrations → Sales Navigator');
    expect(PAIRING_SCOPE_NOTE).not.toContain('Prospects → Sales Navigator');
  });

  it('the full panel\'s unreachable text no longer names the Engagement Center', () => {
    render(<ExtensionStatusPanel loading={false} error="unreachable" authenticated={false} platforms={[]}
      onRefresh={jest.fn()} onTogglePlatform={jest.fn()} showPlatformGrid />);
    expect(screen.getByText(/cannot currently reach the browser extension/)).not.toHaveTextContent(/Engagement Center/);
  });
});
