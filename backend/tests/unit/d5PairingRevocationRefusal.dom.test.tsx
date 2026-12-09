/**
 * @jest-environment jsdom
 *
 * D5 item 3 (owner acceptance, 2026-12-03): pairing again right after a revocation. The extension (RC5+) answers the
 * page's claim code with OMNIVYRA_CLAIM_CODE_RESULT { success:false, code, message, retryable, retryAfterSeconds }
 * (background/serviceWorker.js REDEEM_REVOCATION_REFUSALS, from the server redeem's 409 / 403 / 503). The page says,
 * in its own words:
 *   PAIRING_RECENTLY_REVOKED        -> wait {retryAfterSeconds, default 60} seconds, then connect again;
 *   PAIRING_USER_INVALID            -> this account can't pair; sign in as an active member;
 *   SESSION_REVOCATION_LOOKUP_ERROR -> couldn't check just now; try again in a moment.
 * Anything else (incl. an older extension that sends no code) keeps the existing message - each surface has a control.
 * Surfaces: the Sales Navigator readiness panel, and the Engagement page's Connect
 * (useExtensionBridge.authenticateExtensionViaClaimCode -> pairExtensionWithClaimCode, the same helper;
 * ExtensionStatusPanel shows the thrown message).
 *
 * Follow-up 2026-12-06 (UAT-17): the operational page (SalesNavExtract) no longer pairs - it links to the settings
 * page's ONE sign-in. Its three pins here (PAIRING_RECENTLY_REVOKED 30 s, PAIRING_USER_INVALID, no code keeps the
 * existing message) moved to snuxSettingsSalesNavPins.dom.test.tsx, through the real bridge on that one sign-in; this
 * file keeps one pin that the operational page offers no pairing to refuse.
 */
import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
// integration 2026-12-04: the page now mounts the onboarding checklist, which reads the TPIG governance routes; they
// answer 404 here (TPIG off), OUTSIDE this file's ordered mock queue, so the page's own calls are unchanged
// gap (b): the page also reads this user's recent runs on load (GET /api/salesnav/runs) - answered empty here,
// outside the ordered queue, so the page's own calls are unchanged (the recent-runs behaviour: snRecentRunsPage)
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => (String(u).startsWith('/api/integration-governance/')
  ? Promise.resolve({ ok: false, status: 404, json: async () => ({ error: 'NOT_FOUND' }) })
  : String(u).startsWith('/api/salesnav/runs?') && !((init as { method?: string } | undefined)?.method)
    ? Promise.resolve({ ok: true, status: 200, json: async () => ({ runs: [] }) }) : mockApiFetch(u, init)) }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { pairingRefusalText } = require('../../../hooks/extensionPairingRefusal');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavReadinessPanel } = require('../../../components/prospects/salesnav/SalesNavReadinessPanel');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavExtract } = require('../../../components/prospects/salesnav/SalesNavExtract');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useExtensionBridge } = require('../../../hooks/useExtensionBridge');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const T_REVOKED = (n: number) => `Extension access was just revoked. Wait ${n} seconds, then connect again.`;
const T_USER = "This Omnivyra account can't pair an extension. Sign in as an active member of this company.";
const T_LOOKUP = "Omnivyra couldn't check this extension's access just now. Try again in a moment.";
const EXT_MSG = 'Extension access was just revoked for this account. Wait a minute, then connect again from Omnivyra.';
const refusal = (code: string | undefined, extra: Record<string, unknown> = {}) =>
  ({ success: false, ...(code ? { code } : {}), message: EXT_MSG, ...extra });

describe('pairingRefusalText (the mapping)', () => {
  it('PAIRING_RECENTLY_REVOKED uses retryAfterSeconds', () => {
    expect(pairingRefusalText(refusal('PAIRING_RECENTLY_REVOKED', { retryable: true, retryAfterSeconds: 45 }))).toBe(T_REVOKED(45));
  });
  it('PAIRING_RECENTLY_REVOKED defaults to 60 when retryAfterSeconds is absent or not a positive whole number', () => {
    expect(pairingRefusalText(refusal('PAIRING_RECENTLY_REVOKED'))).toBe(T_REVOKED(60));
    for (const bad of [0, -5, 1.5, '30', NaN, null]) {
      expect(pairingRefusalText(refusal('PAIRING_RECENTLY_REVOKED', { retryAfterSeconds: bad }))).toBe(T_REVOKED(60));
    }
  });
  it('PAIRING_USER_INVALID and SESSION_REVOCATION_LOOKUP_ERROR', () => {
    expect(pairingRefusalText(refusal('PAIRING_USER_INVALID', { retryable: false }))).toBe(T_USER);
    expect(pairingRefusalText(refusal('SESSION_REVOCATION_LOOKUP_ERROR', { retryable: true }))).toBe(T_LOOKUP);
  });
  it('CONTROL: no code, an unknown code, a success, or no result -> null (the caller keeps its existing message)', () => {
    expect(pairingRefusalText(refusal(undefined))).toBeNull();
    expect(pairingRefusalText(refusal('CLAIM_CODE_REQUIRED'))).toBeNull();
    expect(pairingRefusalText({ success: true, code: 'PAIRING_RECENTLY_REVOKED' })).toBeNull();
    expect(pairingRefusalText(null)).toBeNull();
    expect(pairingRefusalText(undefined)).toBeNull();
  });
});

describe('Sales Navigator readiness panel: Sign in', () => {
  const STOP = undefined;
  const probe = async () => ({ detected: true, readable: true, version: '1.0.3', runtimeId: 'r', auth: { isAuthenticated: false, orgId: null, userId: 'u' }, signedOut: null });
  const run = async (result: unknown) => {
    const pair = jest.fn(async () => result);
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={STOP} bound={null} probe={probe} pair={pair} />);
    fireEvent.click(await screen.findByTestId('readiness-pair'));
    return screen.findByRole('alert');
  };
  it.each([
    ['PAIRING_RECENTLY_REVOKED', refusal('PAIRING_RECENTLY_REVOKED', { retryable: true, retryAfterSeconds: 60 }), T_REVOKED(60)],
    ['PAIRING_RECENTLY_REVOKED (no seconds)', refusal('PAIRING_RECENTLY_REVOKED'), T_REVOKED(60)],
    ['PAIRING_USER_INVALID', refusal('PAIRING_USER_INVALID'), T_USER],
    ['SESSION_REVOCATION_LOOKUP_ERROR', refusal('SESSION_REVOCATION_LOOKUP_ERROR'), T_LOOKUP],
  ])('%s', async (_n, result, text) => {
    const alert = await run(result);
    expect(alert).toHaveTextContent(text);
    expect(alert).not.toHaveTextContent("couldn't sign in. Please try again.");
  });
  it('CONTROL: an older extension that sends no code keeps the existing message', async () => {
    expect(await run({ success: false, message: 'x' })).toHaveTextContent("The Sales Navigator extension couldn't sign in. Please try again.");
  });
});

describe('postMessage surfaces (Sales Navigator setup pairing, Engagement Connect)', () => {
  let posted: any[] = [];
  beforeEach(() => {
    mockApiFetch.mockReset();
    posted = [];
    (global as any).fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, data: { claim_code: 'CLAIM-1' } }) }));
    jest.spyOn(window, 'postMessage').mockImplementation(((msg: any) => { posted.push(msg); }) as never);
  });
  afterEach(() => { (window.postMessage as any).mockRestore?.(); });
  const reply = (data: unknown) => act(async () => { window.dispatchEvent(new MessageEvent('message', { data, source: window })); });
  const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const ACK = { version: 'placeholder-v0', textSha256: 'a'.repeat(64), text: 'PLACEHOLDER', status: 'placeholder' };
  const setup = { transport: 'extension', ack: ACK, acked: true, gate: { allowed: true, reason: 'cleared' }, bound: false };

  it('SalesNavExtract (UAT-17): no pairing control, so no claim code is ever sent from the operational page; it links to the settings sign-in', async () => {
    mockApiFetch.mockResolvedValue(json(200, setup));
    render(<SalesNavExtract companyId={COMPANY} />);
    expect(await screen.findByTestId('connect-extension-link')).toHaveAttribute('href', '/settings/integrations/sales-navigator#sn-browser-extension');
    expect(screen.queryByTestId('pair-extension')).toBeNull();
    await reply({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', product: 'salesnav', data: refusal('PAIRING_RECENTLY_REVOKED', { retryAfterSeconds: 30 }) });
    expect(posted.some((m) => m.type === 'OMNIVYRA_CLAIM_CODE')).toBe(false);
    expect(screen.queryByText(T_REVOKED(30))).toBeNull();
  });

  async function engagementConnect(data: unknown): Promise<string> {
    const { result, unmount } = renderHook(() => useExtensionBridge([]));
    let message = '';
    const p = result.current.authenticateExtensionViaClaimCode(COMPANY).catch((e: Error) => { message = e.message; });
    await waitFor(() => expect(posted.some((m) => m.type === 'OMNIVYRA_CLAIM_CODE')).toBe(true));
    // Engagement pairs without a product (legacy message), so any reply of the type counts
    await reply({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', data });
    await act(async () => { await p; });
    unmount();
    return message;
  }
  it.each([
    ['PAIRING_RECENTLY_REVOKED', refusal('PAIRING_RECENTLY_REVOKED', { retryable: true, retryAfterSeconds: 60 }), T_REVOKED(60)],
    ['PAIRING_USER_INVALID', refusal('PAIRING_USER_INVALID'), T_USER],
    ['SESSION_REVOCATION_LOOKUP_ERROR', refusal('SESSION_REVOCATION_LOOKUP_ERROR'), T_LOOKUP],
  ])('Engagement Connect: %s', async (_n, data, text) => {
    expect(await engagementConnect(data)).toBe(text);
  });
  it("CONTROL Engagement Connect: no code keeps the extension's own message", async () => {
    expect(await engagementConnect({ success: false, message: 'Some extension message' })).toBe('Some extension message');
  });
});
