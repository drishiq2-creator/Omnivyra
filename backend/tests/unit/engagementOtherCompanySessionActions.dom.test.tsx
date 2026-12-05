/**
 * @jest-environment jsdom
 *
 * CT C-4 / G finding 2 (2026-12-05, tenant isolation): on company A's Engagement page, an extension session that is
 * signed in for company B must NOT drive anything. Before the fix bootstrapExtensionAuth() answered true for ANY
 * authenticated session, so B's session ran: the initial platform sync, the background interval / on-focus sync, Run
 * browser assist (LinkedIn and other platforms), the surface capture, and the browser-mode reply bootstrap; and the
 * LinkedIn "Run browser assist" button was gated only on browserEnabled.
 *
 * Every refusal below has a CONTROL that runs: the SAME company, and an OLDER build that reports no orgId (today's
 * behaviour kept).
 */
import React from 'react';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('@/lib/apiFetch', () => ({ apiFetch: jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })) }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const assist = require('../../../hooks/useBrowserAssist');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { LinkedInOperationsPanel } = require('../../../components/engagement/LinkedInOperationsPanel');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const OTHER_CO = { isAuthenticated: true, orgId: OTHER };
const THIS_CO = { isAuthenticated: true, orgId: COMPANY };
const OLD_BUILD = { isAuthenticated: true };          // an older extension build reports no orgId

function setup(auth: unknown, opts: { syncable?: string[] } = {}) {
  const fns = {
    authenticate: jest.fn(async () => ({ success: true })),
    triggerPlatformSync: jest.fn(async () => undefined),
    runPlatformSyncAndRefresh: jest.fn(async () => undefined),
  };
  const hook = renderHook(() => {
    const state = assist.useBrowserAssistState();
    const h = assist.useBrowserAssistHandlers(state, {
      organizationId: COMPANY, extensionStatus: { runtimeId: 'rt-1' }, extensionAuth: auth as any, extensionError: null,
      authenticateExtensionViaClaimCode: fns.authenticate, setBrowserPlatformEnabled: jest.fn(), triggerPlatformSync: fns.triggerPlatformSync,
      executePlatformAction: jest.fn(), refreshExtension: jest.fn(), setWorkspacePlatformEnabled: jest.fn(), refreshWorkspacePreferences: jest.fn(),
      syncLinkedInNow: jest.fn(), refreshLinkedInOverview: jest.fn(async () => undefined), getBrowserActionPlatform: (x: string) => x,
      getBrowserPlatformState: () => ({ hasSalesNavigatorTab: true, hasRecruiterTab: true }),
      refresh: jest.fn(), refreshCounts: jest.fn(), refreshWorkQueue: jest.fn(), refreshMessages: jest.fn(),
    });
    assist.useBrowserAssistEffects(state, {
      organizationId: COMPANY, extensionStatus: { runtimeId: 'rt-1' }, extensionAuth: auth as any, extensionError: null,
      bootstrapExtensionAuth: h.bootstrapExtensionAuth, syncableBrowserPlatforms: opts.syncable ?? [],
      runPlatformSyncAndRefresh: fns.runPlatformSyncAndRefresh, browserAssistEnabled: true,
    });
    return { state, h };
  });
  return { ...hook, fns };
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });

describe('bootstrapExtensionAuth: another company\'s session is NOT authorised here', () => {
  it('other company -> false, and no pairing is started', async () => {
    const { result, fns } = setup(OTHER_CO);
    let ok: boolean | undefined;
    await act(async () => { ok = await result.current.h.bootstrapExtensionAuth(); });
    expect(ok).toBe(false);
    expect(fns.authenticate).not.toHaveBeenCalled();
  });
  it.each([['this company', THIS_CO], ['an older build (no orgId)', OLD_BUILD]])('CONTROL: %s -> true', async (_n, auth) => {
    const { result } = setup(auth);
    let ok: boolean | undefined;
    await act(async () => { ok = await result.current.h.bootstrapExtensionAuth(); });
    expect(ok).toBe(true);
  });
});

describe('the initial and the background / on-focus platform sync never run on another company\'s session', () => {
  it('other company: no sync at mount, none on focus', async () => {
    const { fns, result } = setup(OTHER_CO, { syncable: ['linkedin'] });
    await settle();
    result.current.state.lastPlatformSyncAtRef.current = 0;          // the background sync is due
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await settle();
    expect(fns.runPlatformSyncAndRefresh).not.toHaveBeenCalled();
  });
  it.each([['this company', THIS_CO], ['an older build (no orgId)', OLD_BUILD]])('CONTROL: %s -> the initial sync runs, and the due on-focus sync runs', async (_n, auth) => {
    const { fns, result } = setup(auth, { syncable: ['linkedin'] });
    await waitFor(() => expect(fns.runPlatformSyncAndRefresh).toHaveBeenCalledTimes(1));
    result.current.state.lastPlatformSyncAtRef.current = 0;
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(fns.runPlatformSyncAndRefresh).toHaveBeenCalledTimes(2));
  });
});

describe('user actions refuse to start on another company\'s session (and say why)', () => {
  it('Run browser assist (LinkedIn): nothing triggered; the error names the other company', async () => {
    const { result, fns } = setup(OTHER_CO);
    await act(async () => { await result.current.h.handleRunLinkedInBrowserAssist(); });
    expect(fns.triggerPlatformSync).not.toHaveBeenCalled();
    expect(result.current.state.browserAssistError).toMatch(/another company/);
  });
  it('Run browser assist (another platform): nothing triggered; the platform error names the other company', async () => {
    const { result, fns } = setup(OTHER_CO);
    await act(async () => { await result.current.h.handleRunPlatformBrowserAssist('facebook'); });
    expect(fns.triggerPlatformSync).not.toHaveBeenCalled();
    expect(result.current.state.browserAssistErrorByPlatform.facebook).toMatch(/another company/);
  });
  it('Capture Sales Navigator: refused with the reason (no deferred-capture status)', async () => {
    const { result } = setup(OTHER_CO);
    await act(async () => { await result.current.h.handleCaptureLinkedInSurface('sales_navigator'); });
    expect(result.current.state.browserAssistError).toMatch(/another company/);
    expect(result.current.state.linkedInSurfaceActionStatus).toBeNull();
  });
  it('the reply bootstrap guard throws for another company (the reply path then cancels its unclaimed action)', () => {
    const { result } = setup(OTHER_CO);
    expect(() => result.current.h.ensureExtensionForThisCompany()).toThrow(/another company/);
  });
  it.each([['this company', THIS_CO], ['an older build (no orgId)', OLD_BUILD]])('CONTROL: %s -> the actions run; the guard passes', async (_n, auth) => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const { result, fns } = setup(auth);
      expect(() => result.current.h.ensureExtensionForThisCompany()).not.toThrow();
      await act(async () => {
        const p1 = result.current.h.handleRunLinkedInBrowserAssist();
        const p2 = result.current.h.handleRunPlatformBrowserAssist('facebook');
        await jest.runAllTimersAsync();
        await Promise.all([p1, p2]);
      });
      expect(fns.triggerPlatformSync).toHaveBeenCalledWith('linkedin');
      expect(fns.triggerPlatformSync).toHaveBeenCalledWith('facebook');
    } finally { jest.useRealTimers(); }
  });
});

describe('LinkedInOperationsPanel: Run browser assist is disabled for another company\'s session', () => {
  const base = {
    loading: false, syncing: false, surfaceActionBusy: null, error: null, surfaceActionStatus: null, overview: null,
    lastSyncResult: null, extensionAuthenticated: false, browserAssistAvailable: true, browserTabOpen: true,
    browserMessagingTabOpen: true, browserFeedTabOpen: false, browserSalesNavigatorTabOpen: true, browserRecruiterTabOpen: false,
    onRefresh: jest.fn(), onSyncNow: jest.fn(async () => undefined), onRunBrowserAssist: jest.fn(async () => undefined),
    onCaptureSalesNavigator: jest.fn(async () => undefined), onCaptureRecruiter: null,
  };
  it('other company -> Run and Capture disabled, and the pill says so', () => {
    render(<LinkedInOperationsPanel {...base} extensionSignedInForOtherCompany />);
    expect(screen.getByRole('button', { name: 'Run browser assist' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Capture Sales Navigator' })).toBeDisabled();
    expect(screen.getByText('Extension signed in for another company')).toBeInTheDocument();
  });
  it('CONTROL: this company -> Run enabled', () => {
    render(<LinkedInOperationsPanel {...base} extensionAuthenticated />);
    expect(screen.getByRole('button', { name: 'Run browser assist' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Capture Sales Navigator' })).toBeEnabled();
  });
});
