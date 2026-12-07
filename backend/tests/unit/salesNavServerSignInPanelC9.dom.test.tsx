/**
 * @jest-environment jsdom
 *
 * C9: the "Sign in to LinkedIn (secure browser)" panel (components/prospects/salesnav/settings/ServerSignInPanel.tsx).
 * Faked: apiFetch (setup + token routes) and the WebSocket. Default OFF behind NEXT_PUBLIC_SALESNAV_SERVER_LOGIN_ENABLED;
 * a closed gate hides the button; disconnect closes the socket and clears the canvas. Each case has a control.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: ServerSignInPanel } = require('../../../components/prospects/salesnav/settings/ServerSignInPanel');

const COMPANY = 'company-c9';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

class FakeWs {
  static last: FakeWs | null = null;
  readyState = 0; binaryType = ''; sent: string[] = []; closed = false;
  onopen: (() => void) | null = null; onmessage: ((e: { data: unknown }) => void) | null = null; onclose: (() => void) | null = null;
  constructor(public url: string, public protocols: string[]) { FakeWs.last = this; }
  send(s: string) { this.sent.push(s); }
  close() { this.closed = true; this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
}

function routes(gate: { allowed: boolean; reason: string } | null, token: { status: number; body: unknown } = { status: 200, body: { token: 'tok', wsUrl: 'wss://w.example.invalid/salesnav/remote-login', protocol: 'omnivyra.remote-login.v1' } }) {
  mockApiFetch.mockImplementation(async (u: string) => {
    if (u.startsWith('/api/salesnav/setup')) return gate ? json(200, { gate }) : json(503, {});
    if (u.startsWith('/api/salesnav/remote-login/token')) return json(token.status, token.body);
    throw new Error(`unexpected ${u}`);
  });
}
const saved = process.env.NEXT_PUBLIC_SALESNAV_SERVER_LOGIN_ENABLED;
beforeEach(() => { mockApiFetch.mockReset(); FakeWs.last = null; process.env.NEXT_PUBLIC_SALESNAV_SERVER_LOGIN_ENABLED = 'true'; });
afterAll(() => { if (saved === undefined) delete process.env.NEXT_PUBLIC_SALESNAV_SERVER_LOGIN_ENABLED; else process.env.NEXT_PUBLIC_SALESNAV_SERVER_LOGIN_ENABLED = saved; });

describe('C9: the server sign-in panel', () => {
  it('default OFF: nothing renders when the switch is not exactly "true"', async () => {
    process.env.NEXT_PUBLIC_SALESNAV_SERVER_LOGIN_ENABLED = 'TRUE';
    routes({ allowed: true, reason: 'cleared' });
    const { container } = render(<ServerSignInPanel companyId={COMPANY} webSocketImpl={FakeWs as never} />);
    await act(async () => { await Promise.resolve(); });
    expect(container).toBeEmptyDOMElement();
  });
  it('a CLOSED gate hides the button and says why; CONTROL: an open gate shows it', async () => {
    routes({ allowed: false, reason: 'legal_not_cleared' });
    const { unmount } = render(<ServerSignInPanel companyId={COMPANY} webSocketImpl={FakeWs as never} />);
    expect(await screen.findByTestId('sn-server-signin-unavailable')).toHaveTextContent('legal_not_cleared');
    expect(screen.queryByTestId('sn-server-signin-start')).toBeNull();
    expect(mockApiFetch).toHaveBeenCalledWith(`/api/salesnav/setup?companyId=${COMPANY}&transport=rpa`, undefined);
    unmount();
    routes({ allowed: true, reason: 'cleared' });
    render(<ServerSignInPanel companyId={COMPANY} webSocketImpl={FakeWs as never} />);
    expect(await screen.findByTestId('sn-server-signin-start')).toBeInTheDocument();
  });
  it('an unreadable gate hides the button too (never "available")', async () => {
    routes(null);
    render(<ServerSignInPanel companyId={COMPANY} webSocketImpl={FakeWs as never} />);
    expect(await screen.findByTestId('sn-server-signin-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('sn-server-signin-start')).toBeNull();
  });
  it('start: token minted, socket opened with [protocol, token] (never in the URL); input is whitelisted messages; disconnect closes the socket and CLEARS the canvas', async () => {
    routes({ allowed: true, reason: 'cleared' });
    render(<ServerSignInPanel companyId={COMPANY} webSocketImpl={FakeWs as never} />);
    fireEvent.click(await screen.findByTestId('sn-server-signin-start'));
    await waitFor(() => expect(FakeWs.last).not.toBeNull());
    const ws = FakeWs.last!;
    expect(ws.url).toBe('wss://w.example.invalid/salesnav/remote-login');
    expect(ws.protocols).toEqual(['omnivyra.remote-login.v1', 'tok']);
    act(() => ws.open());
    const canvas = await screen.findByTestId('sn-server-signin-canvas');
    act(() => ws.onmessage?.({ data: new ArrayBuffer(4) }));
    expect(canvas).toHaveAttribute('data-frames', '1');
    fireEvent.keyDown(canvas, { key: 'a' });
    fireEvent.keyDown(canvas, { key: 'Enter' });
    fireEvent.keyDown(canvas, { key: 'l', ctrlKey: true });                 // a shortcut: never sent
    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
      { t: 'text', text: 'a' },
      { t: 'key', type: 'keyDown', key: 'Enter', modifiers: 0 },
      { t: 'key', type: 'keyUp', key: 'Enter', modifiers: 0 },
    ]);
    fireEvent.click(screen.getByTestId('sn-server-signin-disconnect'));
    expect(ws.closed).toBe(true);
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({ t: 'close' });
    expect(screen.queryByTestId('sn-server-signin-canvas')).toBeNull();      // the picture is gone
    expect(screen.getByTestId('sn-server-signin-start')).toBeInTheDocument();
  });
  it('a refused token (e.g. GATE_CLOSED) -> failed, no socket opened', async () => {
    routes({ allowed: true, reason: 'cleared' }, { status: 403, body: { error: 'GATE_CLOSED', reason: 'ack_missing' } });
    render(<ServerSignInPanel companyId={COMPANY} webSocketImpl={FakeWs as never} />);
    fireEvent.click(await screen.findByTestId('sn-server-signin-start'));
    await waitFor(() => expect(screen.getByTestId('sn-server-signin-status')).toHaveTextContent('Nothing was saved'));
    expect(screen.getByTestId('sn-server-signin-status')).toHaveTextContent('GATE_CLOSED');
    expect(FakeWs.last).toBeNull();
  });
  it('the worker reports succeeded -> the canvas is cleared and "Connected" is shown', async () => {
    routes({ allowed: true, reason: 'cleared' });
    render(<ServerSignInPanel companyId={COMPANY} webSocketImpl={FakeWs as never} />);
    fireEvent.click(await screen.findByTestId('sn-server-signin-start'));
    await waitFor(() => expect(FakeWs.last).not.toBeNull());
    act(() => FakeWs.last!.open());
    await screen.findByTestId('sn-server-signin-canvas');
    act(() => FakeWs.last!.onmessage?.({ data: JSON.stringify({ type: 'state', state: 'succeeded', code: 'saved' }) }));
    expect(screen.getByTestId('sn-server-signin-status')).toHaveTextContent('Connected');
    expect(screen.queryByTestId('sn-server-signin-canvas')).toBeNull();
  });
});

describe('C9: the settings page shows the section only when the switch is on', () => {
  it('isServerSignInUiEnabled: exactly "true"', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { isServerSignInUiEnabled } = require('../../../components/prospects/salesnav/settings/ServerSignInPanel');
    expect(isServerSignInUiEnabled('true')).toBe(true);
    for (const v of ['', 'TRUE', '1', ' true', 'false']) expect(isServerSignInUiEnabled(v)).toBe(false);
  });
});
