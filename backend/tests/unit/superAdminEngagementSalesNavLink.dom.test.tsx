/**
 * @jest-environment jsdom
 *
 * Owner 2026-12-05: on the Super Admin page, the Engagement tab shows at its top a button that opens the Sales
 * Navigator seat evidence and allowance page (/super-admin/salesnav-seat-evidence), so nobody has to remember its URL.
 * The button is a plain link. It changes no state and writes nothing.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: CommunityAiTab } = require('../../../components/super-admin/tabs/CommunityAiTab');

const POLICY = {
  execution_enabled: true, auto_rules_enabled: false, require_human_approval: true,
} as Record<string, unknown>;

function renderTab(executionEnabled = true) {
  return render(
    <CommunityAiTab
      communityPolicy={{ ...POLICY, execution_enabled: executionEnabled }}
      defaultPolicy={POLICY}
      communityMetrics={null}
      communityPolicyUpdatedBy={null}
      isSavingPolicy={false}
      openPolicyConfirm={() => undefined}
    />,
  );
}

describe('Super Admin > Engagement: Sales Navigator seats and allowance link', () => {
  it('shows a button linking to /super-admin/salesnav-seat-evidence', () => {
    renderTab();
    const link = screen.getByRole('link', { name: /sales navigator seats and allowance/i });
    expect(link).toHaveAttribute('href', '/super-admin/salesnav-seat-evidence');
  });

  it('is the FIRST thing in the tab, above the execution-paused banner', () => {
    const { container } = renderTab(false);
    const link = screen.getByRole('link', { name: /sales navigator seats and allowance/i });
    const banner = screen.getByText('Engagement Center Execution Paused');
    // DOCUMENT_POSITION_FOLLOWING (4): the banner comes after the link.
    expect(link.compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelector('a[href="/super-admin/salesnav-seat-evidence"]')).not.toBeNull();
  });

  it('control: exactly one such link, and it opens in the same tab (no target)', () => {
    renderTab();
    const links = screen.getAllByRole('link', { name: /sales navigator seats and allowance/i });
    expect(links).toHaveLength(1);
    expect(links[0]).not.toHaveAttribute('target');
  });
});
