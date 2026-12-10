/**
 * @jest-environment jsdom
 *
 * Owner 2026-12-07 (Engagement redesign): each platform card on /social-platforms links to that platform's
 * Engagement settings page - ONLY for the 7 in-scope platforms (LinkedIn, X, Facebook, Instagram, YouTube, Reddit,
 * Pinterest). TikTok, Threads, WhatsApp and the community APIs get no link. Real hook, real card renderers.
 */
import React from 'react';
import { render, renderHook, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('next/router', () => ({ useRouter: () => ({ query: {}, push: jest.fn(), replace: jest.fn(), isReady: true, pathname: '/social-platforms' }) }));
jest.mock('../../../components/CompanyContext', () => ({
  useCompanyContext: () => ({ selectedCompanyId: 'c1', user: { userId: 'u1' }, userRole: 'COMPANY_ADMIN', isLoading: false }),
}));
jest.mock('../../../lib/apiFetch', () => ({ apiFetch: jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ accounts: [] }) })) }));
jest.mock('../../../lib/supabaseBrowser', () => ({ getSupabaseBrowser: () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }) }));

import { useSocialPlatforms } from '../../../hooks/useSocialPlatforms';

const platform = (key: string, connected = true) => ({
  platform_key: key, platform_label: key, auth_path: `/api/auth/${key}`, oauth_configured: true, connected,
}) as never;

function card(key: string, kind: 'platform' | 'community' = 'platform', connected = true) {
  const { result } = renderHook(() => useSocialPlatforms());
  const el = kind === 'platform'
    ? result.current.renderPlatformCard(platform(key, connected))
    : result.current.renderCommunityCard(platform(key, connected));
  return render(<>{el}</>);
}

describe('/social-platforms cards link to the Engagement settings page', () => {
  it.each([
    ['linkedin', '/settings/integrations/linkedin'],
    ['x', '/settings/integrations/x'],
    ['twitter', '/settings/integrations/x'],
    ['facebook', '/settings/integrations/facebook'],
    ['instagram', '/settings/integrations/instagram'],
    ['youtube', '/settings/integrations/youtube'],
    ['reddit', '/settings/integrations/reddit'],
    ['pinterest', '/settings/integrations/pinterest'],
  ])('%s -> %s', (key, href) => {
    card(key);
    expect(screen.getByRole('link', { name: /Engagement settings/ })).toHaveAttribute('href', href);
  });

  it('also on a card that is not connected yet', () => {
    card('youtube', 'platform', false);
    expect(screen.getByRole('link', { name: /Engagement settings/ })).toHaveAttribute('href', '/settings/integrations/youtube');
  });

  it('reddit as a community card links too', () => {
    card('reddit', 'community');
    expect(screen.getByRole('link', { name: /Engagement settings/ })).toHaveAttribute('href', '/settings/integrations/reddit');
  });

  it.each([['tiktok'], ['threads'], ['whatsapp']])('CONTROL: %s (out of scope) has no link', (key) => {
    card(key);
    expect(screen.queryByRole('link', { name: /Engagement settings/ })).toBeNull();
  });

  it.each([['discord'], ['github']])('CONTROL: community API %s has no link', (key) => {
    card(key, 'community');
    expect(screen.queryByRole('link', { name: /Engagement settings/ })).toBeNull();
  });
});
