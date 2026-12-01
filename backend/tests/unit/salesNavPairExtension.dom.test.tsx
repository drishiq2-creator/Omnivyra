/**
 * @jest-environment jsdom
 *
 * Review 2 S4-10: the Sales Navigator page can sign in (pair) the Omnivyra SALES NAVIGATOR extension - the claim code
 * is addressed to product 'salesnav' and only that package's reply counts. Pairing starts nothing: no run, no read.
 * Under the legal stop the page shows only the stopped state (no pairing either).
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));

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
const reply = (data: unknown) => act(async () => { window.dispatchEvent(new MessageEvent('message', { data, source: window })); });

describe('pairing the Sales Navigator extension from the Sales Navigator page', () => {
  it('posts a claim code ADDRESSED to salesnav; a combined / engagement reply is ignored; the salesnav reply signs in; NO run is started', async () => {
    mockApiFetch.mockResolvedValueOnce(json(200, setup())).mockResolvedValueOnce(json(200, setup()));
    render(<SalesNavExtract companyId={COMPANY} />);
    fireEvent.click(await screen.findByTestId('pair-extension'));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual({ type: 'OMNIVYRA_CLAIM_CODE', product: 'salesnav', data: { claim_code: 'CLAIM-1' } });
    expect((global as any).fetch).toHaveBeenCalledWith('/api/extension/bootstrap', expect.objectContaining({ method: 'POST', body: JSON.stringify({ organization_id: COMPANY }) }));
    await reply({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', product: 'combined', data: { success: true } });
    await reply({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', product: 'linkedin_engagement', data: { success: true } });
    expect(screen.queryByRole('status')).toBeNull();                       // still waiting for THE salesnav reply
    await reply({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', product: 'salesnav', data: { success: true } });
    expect(await screen.findByRole('status')).toHaveTextContent('Sales Navigator extension is signed in');
    // pairing started nothing: the only API calls are the two setup reads (no POST /runs)
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(2));
    expect(mockApiFetch.mock.calls.map((c) => c[0]).every((u: string) => u.startsWith('/api/salesnav/setup'))).toBe(true);
  });
  it('a refused redemption says so (alert), and nothing is started', async () => {
    mockApiFetch.mockResolvedValueOnce(json(200, setup()));
    render(<SalesNavExtract companyId={COMPANY} />);
    fireEvent.click(await screen.findByTestId('pair-extension'));
    await waitFor(() => expect(posted).toHaveLength(1));
    await reply({ type: 'OMNIVYRA_CLAIM_CODE_RESULT', product: 'salesnav', data: { success: false } });
    expect(await screen.findByRole('alert')).toHaveTextContent("couldn't sign in");
    expect(mockApiFetch).toHaveBeenCalledTimes(1);
  });
  // Owner 2026-12-01: under the LEGAL stop the setup panel's pairing (`pair-extension`) stays absent; the readiness
  // panel offers Omnivyra sign-in instead (r31SalesNavReadinessPanel.dom.test.tsx). The only message the page posts
  // by itself under the stop is the read-only status request addressed to salesnav - never a claim code.
  it('control: a connected account shows no pairing button; under the LEGAL stop the setup pairing is absent and nothing is redeemed unasked', async () => {
    mockApiFetch.mockResolvedValueOnce(json(200, setup({ bound: true })));
    const { unmount } = render(<SalesNavExtract companyId={COMPANY} />);
    expect(await screen.findByTestId('connection')).toHaveTextContent('connected');
    expect(screen.queryByTestId('pair-extension')).toBeNull();
    unmount();
    mockApiFetch.mockResolvedValueOnce(json(200, setup({ gate: { allowed: false, reason: 'legal_not_cleared' } })));
    render(<SalesNavExtract companyId={COMPANY} />);
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('pair-extension')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Extract' })).toBeNull();
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted).toEqual([{ type: 'OMNIVYRA_EXTENSION_STATUS_REQUEST', product: 'salesnav' }]);
    expect(posted.some((m) => m.type === 'OMNIVYRA_CLAIM_CODE')).toBe(false);
    void realPost;
  });
});
