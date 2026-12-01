/**
 * @jest-environment jsdom
 *
 * Release UI acceptance (2026-11-29): `/prospects/salesnav` had no link anywhere in the app - an owner could reach it
 * only by typing the URL. The Prospects header now links to it under the SAME build switch as the page itself
 * (NEXT_PUBLIC_SALESNAV_UI_ENABLED, exactly 'true'), so the link never leads to a 404.
 *
 *   - switch 'true'  -> the link is shown and points at /prospects/salesnav (fails on d71ab1ef6: no such link);
 *   - CONTROL: switch unset / 'TRUE' / '1' -> no link (the page answers 404 then, so no link may point at it);
 *   - the link's words make no claim that Omnivyra reads Sales Navigator (the page states the legal stop).
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { SWRConfig } from 'swr';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string) => mockApiFetch(u) }));
jest.mock('@/components/CompanyContext', () => ({ useCompanyContext: () => ({ selectedCompanyId: 'company-1' }) }));
jest.mock('next/head', () => ({ __esModule: true, default: () => null }));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) =>
    React.createElement('a', { href, ...rest }, children),
}));

const ORIGINAL = process.env.NEXT_PUBLIC_SALESNAV_UI_ENABLED;

function renderPage() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const Page = require('../../../pages/prospects/index').default;
  mockApiFetch.mockImplementation(async (u: string) => (
    String(u).startsWith('/api/prospect-sources/review-items')
      ? { ok: true, json: async () => ({ items: [], queue: { pendingRows: 0, oldestCreatedAt: null } }) }
      : { ok: true, json: async () => ({ version: 'ws10.1', organizationId: 'company-1', rows: [], page: { limit: 50, offset: 0, returned: 0 } }) }
  ));
  return render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}><Page /></SWRConfig>);
}

afterEach(() => {
  mockApiFetch.mockReset();
  if (ORIGINAL === undefined) delete process.env.NEXT_PUBLIC_SALESNAV_UI_ENABLED;
  else process.env.NEXT_PUBLIC_SALESNAV_UI_ENABLED = ORIGINAL;
});

describe('Prospects header -> Sales Navigator page', () => {
  it('links to /prospects/salesnav when the page is built in', async () => {
    process.env.NEXT_PUBLIC_SALESNAV_UI_ENABLED = 'true';
    renderPage();
    const link = await waitFor(() => screen.getByTestId('prospects-salesnav-link'));
    expect(link).toHaveAttribute('href', '/prospects/salesnav');
    expect(link.textContent).toBe('Sales Navigator →');
    expect(link.textContent).not.toMatch(/extract|sync|import/i);
  });

  it.each([['unset', undefined], ['TRUE', 'TRUE'], ['1', '1'], ['false', 'false']])(
    'CONTROL: no link when the switch is %s (the page is a 404 then)', async (_label, value) => {
      if (value === undefined) delete process.env.NEXT_PUBLIC_SALESNAV_UI_ENABLED;
      else process.env.NEXT_PUBLIC_SALESNAV_UI_ENABLED = value;
      renderPage();
      await waitFor(() => expect(screen.getByText('No prospects yet')).toBeInTheDocument());
      expect(screen.queryByTestId('prospects-salesnav-link')).toBeNull();
      expect(document.querySelector('a[href="/prospects/salesnav"]')).toBeNull();
    },
  );
});

export {};
