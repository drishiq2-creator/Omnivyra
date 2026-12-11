/**
 * @jest-environment jsdom
 *
 * HP-4 (#499 consumer check, CT 2026-12-10): since #499 a post whose analytics could not be read has no
 * content_analytics row, so /api/super-admin/analytics-summary's `total_posts` counts MEASURED posts. The Super Admin
 * Analytics tab must say so ("Measured posts"), never "Total Posts". The API key stays `total_posts` (this tab and
 * pages/super-admin.types.ts read it).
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

const SUMMARY = {
  total_posts: 7, total_engagement: 120, total_reach: 900, avg_engagement_rate: 2.5,
  platforms: [{ platform: 'linkedin', total_posts: 7, total_engagement: 120, total_reach: 900, avg_engagement_rate: 2.5 }],
};

beforeEach(() => { (globalThis as { fetch?: unknown }).fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })); });

it('the post count is labelled "Measured posts" (card and per-platform column), never "Total Posts"', async () => {
  render(<AnalyticsTab isLoadingAnalytics={false} analyticsSummary={SUMMARY as never} campaignHealth={null}
    isLoadingCampaignHealth={false} canShowExternalApisTab={false} externalApisHealth={null} companies={[]}
    onNavigateToApis={() => undefined} />);
  await waitFor(() => expect(screen.getAllByText(/^Measured posts$/i).length).toBe(2));
  expect(screen.queryByText(/^Total Posts$/)).toBeNull();
  expect(screen.queryByRole('columnheader', { name: /^Posts$/ })).toBeNull();
  // CONTROL: the value itself is still the API's total_posts.
  expect(screen.getAllByText('7').length).toBeGreaterThanOrEqual(2);
});
