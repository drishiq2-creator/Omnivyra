/**
 * @jest-environment jsdom
 *
 * CT G NO on HP-4 593d83d17..2c561a5e7 (2026-12-10), F1 BLOCKING: the Campaign Design System page's performance card
 *  - had no readState: an UNREADABLE read (assetCount 0) showed "publish assets to build intelligence";
 *  - rendered the server's recommendations only when assets were measured, so the new empty-state text
 *    ("None of the N published posts has measured performance linked to a design") never reached anyone.
 * Fixed: an explicit unreadable message, and the server's recommendations in the empty branch. A failed fetch is
 * unreadable too, never an empty card.
 */
import React from 'react';
import '@testing-library/jest-dom';
import { render, screen, waitFor } from '@testing-library/react';

jest.mock('next/router', () => ({ useRouter: () => ({ isReady: true, query: { campaign_id: 'camp-1' }, back: jest.fn() }) }));
jest.mock('../../../components/CompanyContext', () => ({ useCompanyContext: () => ({ selectedCompanyId: 'co-1', isLoading: false }) }));
jest.mock('../../../components/PageLoader', () => ({ __esModule: true, default: () => null }));

import CampaignDesignSystemPage from '../../../pages/command-center/creator-content/campaign-design-system';

const DS = { designSystem: { campaignId: 'camp-1', collectionId: 'col-1', pinnedVersion: 1, requiredFamilies: [], pinnedSnapshot: { name: 'Spring DS', category: 'promo', templateIds: [] } }, health: null, upgrade: null };
const PUBLISH_ADVICE = /publish assets to build/i;
type PerfAnswer = { ok: boolean; status: number; body: unknown };
let perfAnswer: PerfAnswer;

beforeEach(() => {
  (globalThis as { fetch?: unknown }).fetch = jest.fn(async (url: string) => {
    const answer = (ok: boolean, status: number, body: unknown) => ({ ok, status, json: async () => body });
    if (url.includes('/design-performance/')) return answer(perfAnswer.ok, perfAnswer.status, perfAnswer.body);
    if (url.includes('/campaign-design-system/')) return answer(true, 200, DS);
    if (url.includes('/design-evolution/')) return answer(true, 200, { analysis: null });
    if (url.includes('/collections')) return answer(true, 200, { collections: [] });
    return answer(true, 200, {});
  });
});

const perf = (p: Record<string, unknown>) => ({
  ok: true, status: 200,
  body: { performance: { readState: 'ok', assetCount: 0, templates: [], collections: [], campaignDesign: null, weakFamilies: [], recommendations: [], ...p } },
});

async function renderCard() {
  render(<CampaignDesignSystemPage />);
  await screen.findByText('Spring DS'); // the design system is attached: the performance card can render
  await screen.findByText(/^Performance intelligence$/i);
}

it('an unreadable read says so, never "publish assets"', async () => {
  perfAnswer = perf({ readState: 'unreadable', recommendations: ['Performance could not be read right now.'] });
  await renderCard();
  await waitFor(() => expect(screen.getByText('Performance could not be read right now.')).toBeInTheDocument());
  expect(screen.queryByText(PUBLISH_ADVICE)).toBeNull();
});

it('a failed performance fetch is unreadable, never an empty or missing card', async () => {
  perfAnswer = { ok: false, status: 500, body: { error: 'boom' } };
  await renderCard();
  await waitFor(() => expect(screen.getByText('Performance could not be read right now.')).toBeInTheDocument());
  expect(screen.queryByText(PUBLISH_ADVICE)).toBeNull();
});

it('nothing measured but posts published: the server recommendation is shown, never "publish assets"', async () => {
  const msg = 'No measurements yet: none of the 4 published posts has measured performance linked to a design.';
  perfAnswer = perf({ recommendations: [msg] });
  await renderCard();
  await waitFor(() => expect(screen.getByText(msg)).toBeInTheDocument());
  expect(screen.queryByText(PUBLISH_ADVICE)).toBeNull();
});

it('CONTROL: nothing published: the server publish advice is shown', async () => {
  perfAnswer = perf({ recommendations: ['No measured performance yet — publish assets to build design-system intelligence.'] });
  await renderCard();
  await waitFor(() => expect(screen.getByText(PUBLISH_ADVICE)).toBeInTheDocument());
});

it('CONTROL: measured assets keep the count and the recommendations', async () => {
  perfAnswer = perf({ assetCount: 2, recommendations: ['Performance is healthy across templates and families.'] });
  await renderCard();
  await waitFor(() => expect(screen.getByText('2 measured asset(s)')).toBeInTheDocument());
  expect(screen.getByText('Performance is healthy across templates and families.')).toBeInTheDocument();
});
