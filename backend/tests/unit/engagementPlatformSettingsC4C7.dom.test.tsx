/**
 * @jest-environment jsdom
 *
 * Engagement redesign C4-C7: /settings/integrations/[platform] (EngagementPlatformSettings + the page shell).
 * Real: the settings body, ExtensionStatusPanel, useBrowserAssistState / Handlers / extensionPanelAuth, the auto-pair
 * suppression store, the C6 result text. Doubled: the data hooks (integrations, bridge data), CompanyContext,
 * PlatformHealthStrip (props recorded), next/link.
 *
 *  1. route: the 7 platforms resolve (x -> twitter); sales-navigator / tiktok / unknown are notFound;
 *  2. a failed connected-platform read is "unknown" with Retry, never "Not connected" (control: a read list says it);
 *  3. D8: the page never pairs by itself (useBrowserAssistEffects is not mounted); Connect pairs with the SAME
 *     product-less call (one argument); Connect clears the post-revoke "no automatic reconnect" (control: mount alone
 *     leaves it set);
 *  4. C6 on the page: the one check button always shows its outcome, (a) nothing published vs (b) published none
 *     checkable;
 *  5. C7: browser assist only with the flag on and the platform connected; another company's session is refused;
 *     non-LinkedIn pages have no extension pairing and no official check; diagnostics get only this platform.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const COMPANY = '4bdbec26-4f7e-4e77-a965-d499e1472f5c';
const OTHER = '11111111-2222-4333-8444-555555555555';

const mockCompanyCtx = {
  companies: [{ company_id: COMPANY, name: 'Omnivyra' }], selectedCompanyId: COMPANY,
  user: { userId: 'u1', userIdSource: 'server' }, userName: 'K', userRole: 'COMPANY_ADMIN',
};
jest.mock('@/components/CompanyContext', () => ({ useCompanyContext: () => mockCompanyCtx }));
jest.mock('next/link', () => ({ __esModule: true, default: ({ href, children, ...rest }: any) => require('react').createElement('a', { href, ...rest }, children) }));

const integ: { value: any } = { value: null };
jest.mock('@/hooks/useCompanyIntegrations', () => ({ useCompanyIntegrations: () => integ.value }));

const healthProps: any[] = [];
jest.mock('@/components/engagement/PlatformHealthStrip', () => ({
  PlatformHealthStrip: (p: any) => { healthProps.push(p); return null; },
}));

const authenticate = jest.fn(async (..._a: unknown[]) => undefined);
const syncNow = jest.fn();
const triggerPlatformSync = jest.fn(async () => undefined);
const effectsSpy = jest.fn();
const bridge: { auth: any; overview: any } = { auth: { isAuthenticated: false }, overview: null };
jest.mock('@/hooks/useBrowserAssist', () => {
  const actual = jest.requireActual('@/hooks/useBrowserAssist');
  return {
    ...actual,
    useBrowserAssistEffects: (...a: unknown[]) => effectsSpy(...a),
    useBrowserAssistData: () => ({
      platformHealth: [{ platform: 'linkedin' }, { platform: 'twitter' }, { platform: 'youtube' }], platformHealthLoading: false, refreshPlatformHealth: jest.fn(),
      extensionStatus: { runtimeId: 'rt-1', version: '1.5.9' }, extensionAuth: bridge.auth, extensionLoading: false,
      extensionError: null, refreshExtension: jest.fn(), mergedPlatforms: [{ platform: 'x', browserEnabled: true, hasOpenTab: true }, { platform: 'linkedin', browserEnabled: true, hasOpenTab: true, hasSalesNavigatorTab: true }],
      updatingBrowserPlatform: null, extensionAuthenticating: false,
      setBrowserPlatformEnabled: jest.fn(), authenticateExtensionViaClaimCode: authenticate, pollExtensionCommandsNow: jest.fn(),
      triggerPlatformSync, executePlatformAction: jest.fn(), workspacePreferenceMap: {}, workspacePreferencesLoading: false,
      refreshWorkspacePreferences: jest.fn(), updatingWorkspacePlatform: null, setWorkspacePlatformEnabled: jest.fn(),
      linkedinOverview: bridge.overview, linkedinOverviewLoading: false, linkedinSyncing: false, linkedinOverviewError: null,
      linkedinLastSyncResult: null, refreshLinkedInOverview: jest.fn(async () => undefined), syncLinkedInNow: syncNow,
    }),
  };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: EngagementPlatformSettings } = require('../../../components/engagement/settings/EngagementPlatformSettings');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const page = require('../../../pages/settings/integrations/[platform]');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const suppression = require('../../../lib/extensionAutoPairSuppression');

const ready = (platforms: string[], reconnect: string[] = []) => ({
  platforms: platforms.map((platform) => ({ platform })), reconnectPlatforms: reconnect.map((platform) => ({ platform })),
  error: null, listState: 'ready', refresh: jest.fn(),
});
const FLAG = 'NEXT_PUBLIC_FEATURE_BROWSER_ASSIST';

beforeEach(() => {
  integ.value = ready(['linkedin', 'twitter']);
  bridge.auth = { isAuthenticated: false };
  bridge.overview = null;
  authenticate.mockClear(); syncNow.mockReset(); triggerPlatformSync.mockClear(); effectsSpy.mockClear();
  healthProps.length = 0;
  delete process.env[FLAG];
  try { window.localStorage.clear(); window.sessionStorage.clear(); } catch { /* jsdom */ }
});

describe('route', () => {
  it.each([['linkedin', 'linkedin'], ['x', 'twitter'], ['twitter', 'twitter'], ['facebook', 'facebook'], ['instagram', 'instagram'],
    ['youtube', 'youtube'], ['reddit', 'reddit'], ['pinterest', 'pinterest']])('%s -> %s', async (param, slug) => {
    await expect(page.getServerSideProps({ params: { platform: param } })).resolves.toEqual({ props: { platform: slug } });
  });
  it.each([['sales-navigator'], ['tiktok'], ['threads'], ['nope'], [undefined]])('%s is notFound', async (param) => {
    await expect(page.getServerSideProps({ params: { platform: param } })).resolves.toEqual({ notFound: true });
  });
  it('the page keys the body by the selected company', () => {
    const { container } = render(<page.default platform="youtube" />);
    expect(container.querySelector('[data-engagement-settings-platform="youtube"]')).not.toBeNull();
  });
});

describe('connection', () => {
  it('a failed read is unknown with Retry, never "Not connected"', () => {
    integ.value = { platforms: [], reconnectPlatforms: [], error: 'boom', listState: 'unknown', refresh: jest.fn() };
    render(<EngagementPlatformSettings companyId={COMPANY} platform="linkedin" />);
    const card = screen.getByTestId('eng-settings-connection-status');
    expect(card).toHaveAttribute('data-status', 'unknown');
    expect(card).toHaveTextContent(/couldn't load your connected platforms/);
    expect(card).not.toHaveTextContent(/Not connected/);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(integ.value.refresh).toHaveBeenCalled();
  });
  it('CONTROL: a read list without the platform says Not connected, with a link to connect', () => {
    integ.value = ready(['twitter']);
    render(<EngagementPlatformSettings companyId={COMPANY} platform="linkedin" />);
    const card = screen.getByTestId('eng-settings-connection-status');
    expect(card).toHaveAttribute('data-status', 'not_connected');
    expect(screen.getByRole('link', { name: 'Connect' })).toHaveAttribute('href', '/social-platforms');
  });
  it('a parked account says it needs reconnecting', () => {
    integ.value = ready([], ['linkedin']);
    render(<EngagementPlatformSettings companyId={COMPANY} platform="linkedin" />);
    expect(screen.getByTestId('eng-settings-connection-status')).toHaveAttribute('data-status', 'reconnect');
  });
});

describe('pairing on the settings page (D8, map 4a / 4b)', () => {
  it('never pairs by itself: no effects hook, no claim-code call on mount', async () => {
    render(<EngagementPlatformSettings companyId={COMPANY} platform="linkedin" />);
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(effectsSpy).not.toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
  });
  it('Connect pairs with the same product-less call', async () => {
    render(<EngagementPlatformSettings companyId={COMPANY} platform="linkedin" />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect extension' }));
    await waitFor(() => expect(authenticate).toHaveBeenCalledTimes(1));
    expect(authenticate.mock.calls[0]).toEqual([COMPANY]);
  });
  it('Connect clears the post-revoke "no automatic reconnect" (control: mounting alone does not)', async () => {
    suppression.suppressExtensionAutoPair('u1', COMPANY);
    render(<EngagementPlatformSettings companyId={COMPANY} platform="linkedin" />);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(suppression.isExtensionAutoPairSuppressed('u1', COMPANY)).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Connect extension' }));
    await waitFor(() => expect(suppression.isExtensionAutoPairSuppressed('u1', COMPANY)).toBe(false));
  });
  it('the revoke control is on the page (the same panel, LinkedIn Engagement)', () => {
    render(<EngagementPlatformSettings companyId={COMPANY} platform="linkedin" />);
    expect(screen.getByRole('button', { name: 'Revoke extension access' })).toBeInTheDocument();
  });
});

describe('C6 on the page: the check always shows its outcome', () => {
  it('(a) nothing published', async () => {
    syncNow.mockResolvedValue({ processedPosts: 0, ingestedComments: 0, failedPosts: 0, latestPublishedAt: null });
    render(<EngagementPlatformSettings companyId={COMPANY} platform="linkedin" />);
    expect(screen.queryByTestId('eng-settings-official-check-result')).toBeNull();
    fireEvent.click(screen.getByTestId('eng-settings-official-check-button'));
    await waitFor(() => expect(screen.getByTestId('eng-settings-official-check-result'))
      .toHaveTextContent('No LinkedIn posts published from Omnivyra in the last 30 days, so there are no comments to check.'));
  });
  it('(b) published but none checkable names the count from the overview', async () => {
    bridge.overview = { connected: true, activeAccountCount: 1, publishedPosts: 3, syncCandidates: 0, rawComments: 0, inboxThreads: 0, dmThreads: 0, blockers: ['Published LinkedIn posts are missing platform post IDs or linked social accounts.'], latestPublishedAt: '2026-12-05T10:00:00.000Z' };
    syncNow.mockResolvedValue({ processedPosts: 0, ingestedComments: 0, failedPosts: 0, latestPublishedAt: '2026-12-05T10:00:00.000Z' });
    render(<EngagementPlatformSettings companyId={COMPANY} platform="linkedin" />);
    fireEvent.click(screen.getByTestId('eng-settings-official-check-button'));
    await waitFor(() => expect(screen.getByTestId('eng-settings-official-check-result'))
      .toHaveTextContent('3 LinkedIn posts published from Omnivyra in the last 30 days, but none can be checked (missing LinkedIn post id or account).'));
    expect(screen.getByTestId('eng-settings-blockers')).toHaveTextContent('missing platform post IDs');
  });
  it('the button is off without a LinkedIn connection', () => {
    integ.value = ready(['twitter']);
    render(<EngagementPlatformSettings companyId={COMPANY} platform="linkedin" />);
    expect(screen.getByTestId('eng-settings-official-check-button')).toBeDisabled();
  });
});

describe('C7: browser assist, toggles, other platforms', () => {
  it('flag off: no browser-assist section, pairing-only panel', () => {
    render(<EngagementPlatformSettings companyId={COMPANY} platform="linkedin" />);
    expect(screen.queryByTestId('eng-settings-browser-assist')).toBeNull();
    expect(screen.queryByText('Run browser assist')).toBeNull();
  });
  it('flag on, another company\'s session: LinkedIn browser actions are disabled', () => {
    process.env[FLAG] = 'true';
    bridge.auth = { isAuthenticated: true, orgId: OTHER };
    render(<EngagementPlatformSettings companyId={COMPANY} platform="linkedin" />);
    expect(screen.getByRole('button', { name: 'Run browser assist' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Capture Sales Navigator' })).toBeDisabled();
    expect(screen.getByText('Extension signed in for another company')).toBeInTheDocument();
  });
  it('CONTROL flag on, this company: LinkedIn Run and Capture are enabled', () => {
    process.env[FLAG] = 'true';
    bridge.auth = { isAuthenticated: true, orgId: COMPANY };
    render(<EngagementPlatformSettings companyId={COMPANY} platform="linkedin" />);
    expect(screen.getByRole('button', { name: 'Run browser assist' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Capture Sales Navigator' })).toBeEnabled();
  });
  it('flag on, X page: the run is refused for another company\'s session and nothing is triggered', async () => {
    process.env[FLAG] = 'true';
    bridge.auth = { isAuthenticated: true, orgId: OTHER };
    render(<EngagementPlatformSettings companyId={COMPANY} platform="twitter" />);
    const run = screen.getByRole('button', { name: /Run X browser assist/i });
    expect(run).toBeDisabled(); // another company's session is not "authenticated" here (extensionPanelAuth)
    fireEvent.click(run);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(triggerPlatformSync).not.toHaveBeenCalled();
  });
  it('CONTROL flag on, X page, this company: the run triggers the X sync', async () => {
    process.env[FLAG] = 'true';
    bridge.auth = { isAuthenticated: true, orgId: COMPANY };
    render(<EngagementPlatformSettings companyId={COMPANY} platform="twitter" />);
    fireEvent.click(screen.getByRole('button', { name: /Run X browser assist/i }));
    await waitFor(() => expect(triggerPlatformSync).toHaveBeenCalledWith('x'));
  });
  it('a non-LinkedIn page has no extension pairing and no official check; diagnostics get only its platform', () => {
    integ.value = ready(['youtube']);
    render(<EngagementPlatformSettings companyId={COMPANY} platform="youtube" />);
    expect(screen.queryByTestId('eng-settings-extension')).toBeNull();
    expect(screen.queryByTestId('eng-settings-official-check')).toBeNull();
    expect(healthProps[healthProps.length - 1].platforms).toEqual([{ platform: 'youtube' }]);
    expect(healthProps[healthProps.length - 1].selectedPlatform).toBe('youtube');
  });
});
