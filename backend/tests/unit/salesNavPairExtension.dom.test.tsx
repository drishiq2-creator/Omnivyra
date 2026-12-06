/**
 * @jest-environment jsdom
 *
 * Review 2 S4-10: the Omnivyra SALES NAVIGATOR extension is signed in (paired) with a claim code addressed to product
 * 'salesnav'; only that package's reply counts; pairing starts nothing.
 *
 * Follow-up 2026-12-06 (UAT-17, ONE sign-in action): the operational page (/prospects/salesnav) holds NO pairing control.
 * It links to the settings page's one sign-in (/settings/integrations/sales-navigator#sn-browser-extension). The pairing
 * pins that were here (salesnav-addressed claim code, combined / engagement replies ignored, refusal = alert, nothing
 * started, /setup re-read after a success) moved to snuxSettingsSalesNavPins.dom.test.tsx, on that one sign-in.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
const { default: SalesNavExtract } = require('../../../components/prospects/salesnav/SalesNavExtract');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const ACK = { version: 'placeholder-v0', textSha256: 'a'.repeat(64), text: 'PLACEHOLDER', status: 'placeholder' };
const setup = (over: Record<string, unknown> = {}) => ({ transport: 'extension', ack: ACK, acked: true, gate: { allowed: true, reason: 'cleared' }, bound: false, ...over });

let posted: any[] = [];
const realPost = window.postMessage.bind(window);
beforeEach(() => {
  mockApiFetch.mockReset();
  posted = [];
  (global as any).fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ success: true, data: { claim_code: 'CLAIM-1' } }) }));
  jest.spyOn(window, 'postMessage').mockImplementation(((msg: any) => { posted.push(msg); }) as never);
});
afterEach(() => { (window.postMessage as any).mockRestore?.(); });
// integration 2026-12-04: the onboarding checklist also posts the read-only status request; claim codes are counted apart
const claims = () => posted.filter((m) => m?.type === 'OMNIVYRA_CLAIM_CODE');
const reply = (data: unknown) => act(async () => { window.dispatchEvent(new MessageEvent('message', { data, source: window })); });

describe('the operational page holds NO pairing control (UAT-17) - it links to the settings sign-in', () => {
  it('an unconnected account: the link to #sn-browser-extension, no pair button, and nothing is redeemed', async () => {
    mockApiFetch.mockResolvedValue(json(200, setup()));
    render(<SalesNavExtract companyId={COMPANY} />);
    const link = await screen.findByTestId('connect-extension-link');
    expect(link).toHaveTextContent('Connect the extension in Sales Navigator settings');
    expect(link).toHaveAttribute('href', '/settings/integrations/sales-navigator#sn-browser-extension');
    expect(screen.queryByTestId('pair-extension')).toBeNull();
    expect(screen.queryByRole('button', { name: /Sign in the Sales Navigator extension/ })).toBeNull();
    fireEvent.click(link);
    expect(claims()).toHaveLength(0);
    expect((global as any).fetch).not.toHaveBeenCalled();                   // no /api/extension/bootstrap
    await reply({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', product: 'salesnav', data: { success: true } });   // a stray reply changes nothing
    expect(screen.queryByRole('status')).toBeNull();
  });
  // Owner 2026-12-01: under the LEGAL stop the setup panel's pairing (`pair-extension`) stays absent; the readiness
  // panel offers Omnivyra sign-in instead (r31SalesNavReadinessPanel.dom.test.tsx). The only message the page posts
  // by itself under the stop is the read-only status request addressed to salesnav - never a claim code.
  it('control: a connected account shows no pairing button and no link; under the LEGAL stop there is no pairing and nothing is redeemed unasked', async () => {
    mockApiFetch.mockResolvedValueOnce(json(200, setup({ bound: true })));
    const { unmount } = render(<SalesNavExtract companyId={COMPANY} />);
    expect(await screen.findByTestId('connection')).toHaveTextContent('connected');
    expect(screen.queryByTestId('pair-extension')).toBeNull();
    expect(screen.queryByTestId('connect-extension-link')).toBeNull();
    unmount();
    mockApiFetch.mockResolvedValueOnce(json(200, setup({ gate: { allowed: false, reason: 'legal_not_cleared' } })));
    render(<SalesNavExtract companyId={COMPANY} />);
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('pair-extension')).toBeNull();
    expect(await screen.findByRole('button', { name: 'Extract' })).toBeDisabled();      // integration: shown, disabled
    await waitFor(() => expect(posted.length).toBeGreaterThanOrEqual(1));
    expect(posted.every((m) => m.type === 'OMNIVYRA_EXTENSION_STATUS_REQUEST' && m.product === 'salesnav')).toBe(true);
    expect(posted.some((m) => m.type === 'OMNIVYRA_CLAIM_CODE')).toBe(false);
    void realPost;
  });
});
