/**
 * @jest-environment jsdom
 *
 * CT B/D/E gap E-3 (2026-12-05), display part only: after a COMPANY switch the Engagement page must not say the
 * "Omnivyra for LinkedIn" extension is "Connected" while the extension's session belongs to ANOTHER company
 * (auth.orgId != the active company). It shows "Signed in for another company" with an explicit reconnect action.
 *
 * Deliberately NOT changed (owner option, CT 2026-12-05): no automatic re-pairing across companies - an
 * authenticated session of another company never starts a pairing (pinned below), and the UAT-08/09 auto-pair for
 * THIS company is unchanged (uatE01E09ExtensionBridgeSync.dom.test.tsx).
 */
import React from 'react';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('@/lib/apiFetch', () => ({ apiFetch: jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })) }));
jest.mock('@/components/CompanyContext', () => ({ useCompanyContext: () => { throw new Error('no provider'); } }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const assist = require('../../../hooks/useBrowserAssist');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ExtensionStatusPanel } = require('../../../components/engagement/ExtensionStatusPanel');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('extensionCompanyState: whose company the extension session is for', () => {
  it('this company -> this_company; another company -> other_company', () => {
    expect(assist.extensionCompanyState({ isAuthenticated: true, orgId: COMPANY }, COMPANY)).toBe('this_company');
    expect(assist.extensionCompanyState({ isAuthenticated: true, orgId: OTHER }, COMPANY)).toBe('other_company');
  });
  it('signed out -> signed_out; not answered yet -> unknown (never "another company")', () => {
    expect(assist.extensionCompanyState({ isAuthenticated: false, orgId: null }, COMPANY)).toBe('signed_out');
    expect(assist.extensionCompanyState(null, COMPANY)).toBe('unknown');
    expect(assist.extensionCompanyState(undefined, COMPANY)).toBe('unknown');
  });
  it('an authenticated session that does not report its company (older build) keeps today\'s behaviour: this_company', () => {
    expect(assist.extensionCompanyState({ isAuthenticated: true }, COMPANY)).toBe('this_company');
    expect(assist.extensionCompanyState({ isAuthenticated: true, orgId: null }, COMPANY)).toBe('this_company');
  });
});

describe('ExtensionStatusPanel: a session of another company is not "Connected"', () => {
  const base = {
    loading: false, error: null, runtimeId: 'rt', version: '1.5.9', platforms: [], onRefresh: jest.fn(),
    onTogglePlatform: jest.fn(), showPlatformGrid: false,
  };
  it('other company -> "Signed in for another company", an explicit reconnect action, never "Connected"', () => {
    const onConnect = jest.fn();
    const { container } = render(<ExtensionStatusPanel {...base} authenticated={false} signedInForOtherCompany orgId={OTHER} onConnect={onConnect} />);
    expect(container.textContent).toContain('Signed in for another company');
    expect(screen.queryByText('Connected')).toBeNull();             // the status badge (its exact text)
    expect(screen.getByRole('button', { name: 'Reconnect extension for this company' })).toBeEnabled();
    expect(onConnect).not.toHaveBeenCalled();                     // nothing happens until the user presses it
  });
  it('CONTROL: this company -> Connected', () => {
    const { container } = render(<ExtensionStatusPanel {...base} authenticated orgId={COMPANY} onConnect={jest.fn()} />);
    expect(screen.getByText('Connected')).toBeInTheDocument();     // the status badge (its exact text)
    expect(container.textContent).not.toContain('Signed in for another company');
  });
});

describe('the Engagement wiring: panel props from the extension auth and the active company', () => {
  it('another company -> authenticated false (all three panels) + signedInForOtherCompany true', () => {
    expect(assist.extensionPanelAuth({ isAuthenticated: true, orgId: OTHER }, COMPANY))
      .toEqual({ authenticated: false, signedInForOtherCompany: true });
  });
  it('CONTROL: this company -> authenticated; signed out -> neither', () => {
    expect(assist.extensionPanelAuth({ isAuthenticated: true, orgId: COMPANY }, COMPANY))
      .toEqual({ authenticated: true, signedInForOtherCompany: false });
    expect(assist.extensionPanelAuth({ isAuthenticated: false }, COMPANY))
      .toEqual({ authenticated: false, signedInForOtherCompany: false });
  });
});

describe('no automatic re-pairing across companies (owner option, unchanged)', () => {
  function harness(auth: unknown, authenticate: jest.Mock) {
    return renderHook(() => {
      const state = assist.useBrowserAssistState();
      const h = assist.useBrowserAssistHandlers(state, {
        organizationId: COMPANY, extensionStatus: { runtimeId: 'rt-1' }, extensionAuth: auth as any, extensionError: null,
        authenticateExtensionViaClaimCode: authenticate, setBrowserPlatformEnabled: jest.fn(), triggerPlatformSync: jest.fn(),
        executePlatformAction: jest.fn(), refreshExtension: jest.fn(), setWorkspacePlatformEnabled: jest.fn(), refreshWorkspacePreferences: jest.fn(),
        syncLinkedInNow: jest.fn(), refreshLinkedInOverview: jest.fn(), getBrowserActionPlatform: (x: string) => x, getBrowserPlatformState: () => null,
        refresh: jest.fn(), refreshCounts: jest.fn(), refreshWorkQueue: jest.fn(), refreshMessages: jest.fn(),
      });
      assist.useBrowserAssistEffects(state, {
        organizationId: COMPANY, extensionStatus: { runtimeId: 'rt-1' }, extensionAuth: auth as any, extensionError: null,
        bootstrapExtensionAuth: h.bootstrapExtensionAuth, syncableBrowserPlatforms: [], runPlatformSyncAndRefresh: jest.fn(), browserAssistEnabled: false,
      });
    });
  }
  it('a session of ANOTHER company never starts a pairing by itself', async () => {
    const authenticate = jest.fn(async () => ({ success: true }));
    harness({ isAuthenticated: true, orgId: OTHER }, authenticate);
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(authenticate).not.toHaveBeenCalled();
  });
  it('CONTROL: signed out still auto-pairs (UAT-08/09 behaviour unchanged)', async () => {
    const authenticate = jest.fn(async () => ({ success: true }));
    harness({ isAuthenticated: false }, authenticate);
    await waitFor(() => expect(authenticate).toHaveBeenCalledTimes(1));
  });
});
