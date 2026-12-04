/**
 * @jest-environment jsdom
 *
 * Gap (c) UI: /prospects?source=<source>&run=<run id> - the Sales Navigator run monitor's link - lists only that
 * run's prospects (the API filters; the page passes the filter through and SAYS what it shows, with a way back to
 * everything). Invalid values in the address are ignored (never sent). No filter -> the page is unchanged.
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { SWRConfig } from 'swr';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string) => mockApiFetch(u) }));
jest.mock('@/components/CompanyContext', () => ({ useCompanyContext: () => ({ selectedCompanyId: 'company-1' }) }));
jest.mock('next/head', () => ({ __esModule: true, default: () => null }));
jest.mock('next/link', () => ({ __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) => React.createElement('a', { href }, children) }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ProspectListPage = require('../../../pages/prospects/index').default;

const RUN = '0b6f2c3e-1d2a-4c5b-8e9f-0a1b2c3d4e5f';
const withSwr = (ui: React.ReactElement) => <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{ui}</SWRConfig>;
const body = { version: 'ws10.1', organizationId: 'company-1', rows: [], page: { limit: 50, offset: 0, returned: 0 }, filter: { source: null, runId: null } };
const listCalls = () => mockApiFetch.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/prospects?'));

beforeEach(() => {
  mockApiFetch.mockReset();
  mockApiFetch.mockImplementation(async (u: string) => (String(u).startsWith('/api/prospect-sources/review-items')
    ? { ok: true, json: async () => ({ items: [], queue: { pendingRows: 0, oldestCreatedAt: null } }) }
    : { ok: true, json: async () => body }));
});
afterEach(() => window.history.pushState({}, '', '/'));

it('the monitor\'s link (source + run) filters the list and the page says so, with "Show all prospects"', async () => {
  window.history.pushState({}, '', `/prospects?source=linkedin_sales_navigator&run=${RUN}`);
  render(withSwr(<ProspectListPage />));
  await waitFor(() => expect(listCalls()).toHaveLength(1));
  expect(listCalls()[0]).toBe(`/api/prospects?companyId=company-1&source=linkedin_sales_navigator&run=${RUN}`);
  const banner = await screen.findByTestId('prospects-filter');
  expect(banner).toHaveTextContent('Showing prospects imported by Sales Navigator run');
  expect(banner).toHaveTextContent(RUN.slice(0, 8));
  expect(screen.getByRole('link', { name: 'Show all prospects' })).toHaveAttribute('href', '/prospects');
});

it('G review Q4: a TRUNCATED run filter says so in the banner; control: not truncated says nothing of it', async () => {
  window.history.pushState({}, '', `/prospects?source=linkedin_sales_navigator&run=${RUN}`);
  mockApiFetch.mockImplementation(async (u: string) => (String(u).startsWith('/api/prospect-sources/review-items')
    ? { ok: true, json: async () => ({ items: [], queue: { pendingRows: 0, oldestCreatedAt: null } }) }
    : { ok: true, json: async () => ({ ...body, truncated: true }) }));
  const { unmount } = render(withSwr(<ProspectListPage />));
  expect(await screen.findByTestId('prospects-filter-truncated')).toHaveTextContent('Showing the first 1000 prospects from this run');
  unmount();
  mockApiFetch.mockImplementation(async (u: string) => (String(u).startsWith('/api/prospect-sources/review-items')
    ? { ok: true, json: async () => ({ items: [], queue: { pendingRows: 0, oldestCreatedAt: null } }) }
    : { ok: true, json: async () => ({ ...body, truncated: false }) }));
  render(withSwr(<ProspectListPage />));
  await screen.findByTestId('prospects-filter');
  await waitFor(() => expect(listCalls().length).toBeGreaterThan(1));
  expect(screen.queryByTestId('prospects-filter-truncated')).toBeNull();
});

it('CONTROL: no filter in the address -> the unfiltered list, no banner (unchanged page)', async () => {
  window.history.pushState({}, '', '/prospects');
  render(withSwr(<ProspectListPage />));
  await waitFor(() => expect(listCalls()).toHaveLength(1));
  expect(listCalls()[0]).toBe('/api/prospects?companyId=company-1');
  expect(screen.queryByTestId('prospects-filter')).toBeNull();
});

it('invalid values in the address are ignored - never sent', async () => {
  window.history.pushState({}, '', '/prospects?source=Not%20A%20Source&run=nope');
  render(withSwr(<ProspectListPage />));
  await waitFor(() => expect(listCalls()).toHaveLength(1));
  expect(listCalls()[0]).toBe('/api/prospects?companyId=company-1');
});
