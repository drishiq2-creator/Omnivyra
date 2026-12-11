/**
 * @jest-environment jsdom
 *
 * PL-241: when /api/super-admin/analytics-summary could not be read (pages/super-admin.tsx leaves analyticsSummary
 * null once loading ends), the Analytics tab says the numbers are UNKNOWN - it never renders 0 posts / 0 engagement,
 * and the platform table never says "No analytics data available yet" (that is a READ empty answer).
 */
import React from 'react';
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';

jest.mock('../../../lib/security/stepUpClient', () => ({ triggerWebAuthnStepUp: jest.fn() }));
jest.mock('next/router', () => ({ useRouter: () => ({ isReady: false, query: {} }) }));
jest.mock('@/lib/websiteAnalytics', () => ({ trackWebsiteEvent: jest.fn() }));
jest.mock('../../../components/community-ai/fetchWithAuth', () => ({
  fetchWithAuth: jest.fn(async () => {
    const make = (): unknown => ({
      ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ga_status: { connected: false } }), clone: () => make(),
    });
    return make();
  }),
}));

import AnalyticsTab from '../../../components/super-admin/tabs/AnalyticsTab';

beforeEach(() => { (globalThis as { fetch?: unknown }).fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })); });

const renderTab = (analyticsSummary: unknown, isLoadingAnalytics = false) => render(
  <AnalyticsTab isLoadingAnalytics={isLoadingAnalytics} analyticsSummary={analyticsSummary as never} campaignHealth={null}
    isLoadingCampaignHealth={false} canShowExternalApisTab={false} externalApisHealth={null} companies={[]}
    onNavigateToApis={() => undefined} />,
);

it('an unread summary (null after loading) renders Unknown in every card - never 0', async () => {
  renderTab(null);
  await waitFor(() => expect(screen.getAllByText(/^Measured posts$/i).length).toBeGreaterThanOrEqual(1));
  expect(screen.getAllByText(/^Unknown$/).length).toBe(4);
  expect(screen.queryByText(/^0$/)).toBeNull();
  expect(screen.queryByText(/^0\.00%$/)).toBeNull();
});

it('an unread summary says the analytics could not be read - not "no data yet"', async () => {
  renderTab(null);
  await waitFor(() => expect(screen.getByText(/could not be read/i)).toBeInTheDocument());
  expect(screen.queryByText(/No analytics data available yet/i)).toBeNull();
});

it('a malformed summary (total_posts not a number) is unknown too', async () => {
  renderTab({ total_engagement: 5, platforms: [] });
  await waitFor(() => expect(screen.getAllByText(/^Unknown$/).length).toBe(4));
});

it('CONTROL: a READ empty summary shows real zeros and "no data yet"', async () => {
  renderTab({ total_posts: 0, total_engagement: 0, total_reach: 0, avg_engagement_rate: 0, platforms: [] });
  await waitFor(() => expect(screen.getByText(/No analytics data available yet/i)).toBeInTheDocument());
  expect(screen.queryByText(/^Unknown$/)).toBeNull();
  expect(screen.getAllByText(/^0$/).length).toBeGreaterThanOrEqual(3);
});

it('CONTROL: while loading, the cards show a dash, not Unknown', async () => {
  renderTab(null, true);
  await waitFor(() => expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(4));
  expect(screen.queryByText(/^Unknown$/)).toBeNull();
});
