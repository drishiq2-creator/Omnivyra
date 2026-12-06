/**
 * @jest-environment jsdom
 *
 * Owner 2026-12-06 (G F-W2, option "stop auto-reconnect"): after a self-revoke on the Engagement page, the page's
 * automatic pairing (useBrowserAssist bootstrapExtensionAuth: Effect 2 on load / sign-out, Refresh, browser-assist
 * actions) must not re-pair the extension for THAT company in THIS tab session. Another company is unaffected; clearing
 * the flag (what "Connect extension" does) restores automatic pairing.
 */
import { act, renderHook, waitFor } from '@testing-library/react';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const assist = require('../../../hooks/useBrowserAssist');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const suppression = require('../../../lib/extensionAutoPairSuppression');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-8888-4777-8666-555555555555';
const SIGNED_OUT = { isAuthenticated: false };

function harness(organizationId: string, authenticate: jest.Mock) {
  return renderHook(() => {
    const state = assist.useBrowserAssistState();
    const h = assist.useBrowserAssistHandlers(state, {
      organizationId, extensionStatus: { runtimeId: 'rt-1' }, extensionAuth: SIGNED_OUT, extensionError: null,
      authenticateExtensionViaClaimCode: authenticate, setBrowserPlatformEnabled: jest.fn(), triggerPlatformSync: jest.fn(),
      executePlatformAction: jest.fn(), refreshExtension: jest.fn(), setWorkspacePlatformEnabled: jest.fn(), refreshWorkspacePreferences: jest.fn(),
      syncLinkedInNow: jest.fn(), refreshLinkedInOverview: jest.fn(), getBrowserActionPlatform: (x: string) => x, getBrowserPlatformState: () => null,
      refresh: jest.fn(), refreshCounts: jest.fn(), refreshWorkQueue: jest.fn(), refreshMessages: jest.fn(),
    });
    assist.useBrowserAssistEffects(state, {
      organizationId, extensionStatus: { runtimeId: 'rt-1' }, extensionAuth: SIGNED_OUT, extensionError: null,
      bootstrapExtensionAuth: h.bootstrapExtensionAuth, syncableBrowserPlatforms: [], runPlatformSyncAndRefresh: jest.fn(), browserAssistEnabled: false,
    });
    return { h };
  });
}

beforeEach(() => window.sessionStorage.clear());

describe('auto-pairing after a self-revoke on this page', () => {
  it('CONTROL: signed out and nothing suppressed = the page pairs automatically', async () => {
    const authenticate = jest.fn(async () => ({ success: true }));
    harness(COMPANY, authenticate);
    await waitFor(() => expect(authenticate).toHaveBeenCalledTimes(1));
  });

  it('suppressed for this company: no automatic pairing on load, focus or Refresh', async () => {
    suppression.suppressExtensionAutoPair(COMPANY);
    const authenticate = jest.fn(async () => ({ success: true }));
    const { result } = harness(COMPANY, authenticate);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      result.current.h.handleRefreshExtensionPanel();
      await result.current.h.bootstrapExtensionAuth();
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('suppression for one company never affects another company', async () => {
    suppression.suppressExtensionAutoPair(OTHER);
    const authenticate = jest.fn(async () => ({ success: true }));
    harness(COMPANY, authenticate);
    await waitFor(() => expect(authenticate).toHaveBeenCalledTimes(1));
  });

  it('cleared (what Connect extension does) = automatic pairing works again', async () => {
    suppression.suppressExtensionAutoPair(COMPANY);
    suppression.clearExtensionAutoPairSuppression(COMPANY);
    const authenticate = jest.fn(async () => ({ success: true }));
    harness(COMPANY, authenticate);
    await waitFor(() => expect(authenticate).toHaveBeenCalledTimes(1));
  });
});
