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
    const { container } = render(<ServerSignInPanel companyId={COMPANY} isCompanyAdmin webSocketImpl={FakeWs as never} />);
    await act(async () => { await Promise.resolve(); });
    expect(container).toBeEmptyDOMElement();
  });
  it('a CLOSED gate hides the button and says why; CONTROL: an open gate shows it', async () => {
    routes({ allowed: false, reason: 'legal_not_cleared' });
    const { unmount } = render(<ServerSignInPanel companyId={COMPANY} isCompanyAdmin webSocketImpl={FakeWs as never} />);
    expect(await screen.findByTestId('sn-server-signin-unavailable')).toHaveTextContent('legal_not_cleared');
    expect(screen.queryByTestId('sn-server-signin-start')).toBeNull();
    expect(mockApiFetch).toHaveBeenCalledWith(`/api/salesnav/setup?companyId=${COMPANY}&transport=rpa`, undefined);
    unmount();
    routes({ allowed: true, reason: 'cleared' });
    render(<ServerSignInPanel companyId={COMPANY} isCompanyAdmin webSocketImpl={FakeWs as never} />);
    expect(await screen.findByTestId('sn-server-signin-start')).toBeInTheDocument();
  });
  it('an unreadable gate hides the button too (never "available")', async () => {
    routes(null);
    render(<ServerSignInPanel companyId={COMPANY} isCompanyAdmin webSocketImpl={FakeWs as never} />);
    expect(await screen.findByTestId('sn-server-signin-unavailable')).toBeInTheDocument();
    expect(screen.queryByTestId('sn-server-signin-start')).toBeNull();
  });
  it('start: token minted, socket opened with [protocol, token] (never in the URL); input is whitelisted messages; disconnect closes the socket and CLEARS the canvas', async () => {
    routes({ allowed: true, reason: 'cleared' });
    render(<ServerSignInPanel companyId={COMPANY} isCompanyAdmin webSocketImpl={FakeWs as never} />);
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
    render(<ServerSignInPanel companyId={COMPANY} isCompanyAdmin webSocketImpl={FakeWs as never} />);
    fireEvent.click(await screen.findByTestId('sn-server-signin-start'));
    await waitFor(() => expect(screen.getByTestId('sn-server-signin-status')).toHaveTextContent('Nothing was saved'));
    expect(screen.getByTestId('sn-server-signin-status')).toHaveTextContent('GATE_CLOSED');
    expect(FakeWs.last).toBeNull();
  });
  it('the worker reports succeeded -> the canvas is cleared and "Connected" is shown', async () => {
    routes({ allowed: true, reason: 'cleared' });
    render(<ServerSignInPanel companyId={COMPANY} isCompanyAdmin webSocketImpl={FakeWs as never} />);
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

describe('owner 2026-12-07: sign-in is Company Admin only; disconnect is always offered', () => {
  it('a NON-admin (e.g. Content Publisher) sees no sign-in button even with the gate open; CONTROL: an admin does (other tests)', async () => {
    routes({ allowed: true, reason: 'cleared' });
    render(<ServerSignInPanel companyId={COMPANY} isCompanyAdmin={false} webSocketImpl={FakeWs as never} />);
    expect(await screen.findByTestId('sn-server-signin-admin-only')).toBeInTheDocument();
    expect(screen.queryByTestId('sn-server-signin-start')).toBeNull();
  });
  it('"Disconnect LinkedIn sign-in" is offered even with a CLOSED gate, posts the disconnect and reports the deletion', async () => {
    mockApiFetch.mockImplementation(async (u: string) => {
      if (u.startsWith('/api/salesnav/setup')) return json(200, { gate: { allowed: false, reason: 'legal_not_cleared' } });
      if (u.startsWith('/api/salesnav/remote-login/disconnect')) return json(200, { live_revoke_requested: true, stored: 'revoked', credentials_deleted: true });
      throw new Error(`unexpected ${u}`);
    });
    render(<ServerSignInPanel companyId={COMPANY} isCompanyAdmin={false} webSocketImpl={FakeWs as never} />);
    fireEvent.click(await screen.findByTestId('sn-server-signin-disconnect-stored'));
    await waitFor(() => expect(screen.getByTestId('sn-server-signin-disconnect-result')).toHaveTextContent('stored LinkedIn session was deleted'));
    expect(mockApiFetch).toHaveBeenCalledWith(`/api/salesnav/remote-login/disconnect?companyId=${COMPANY}`, { method: 'POST' });
  });
  it('a failed disconnect says so (never "deleted")', async () => {
    mockApiFetch.mockImplementation(async (u: string) => {
      if (u.startsWith('/api/salesnav/setup')) return json(200, { gate: { allowed: true, reason: 'cleared' } });
      return json(503, { error: 'NOT_PROVEN_DELETED' });
    });
    render(<ServerSignInPanel companyId={COMPANY} isCompanyAdmin webSocketImpl={FakeWs as never} />);
    fireEvent.click(await screen.findByTestId('sn-server-signin-disconnect-stored'));
    await waitFor(() => expect(screen.getByTestId('sn-server-signin-disconnect-result')).toHaveTextContent('did not complete (NOT_PROVEN_DELETED)'));
  });
});

describe('review fixes: the panel never stays stuck and says "revoked" honestly', () => {
  async function liveVerifying() {
    routes({ allowed: true, reason: 'cleared' });
    render(<ServerSignInPanel companyId={COMPANY} isCompanyAdmin webSocketImpl={FakeWs as never} />);
    fireEvent.click(await screen.findByTestId('sn-server-signin-start'));
    await waitFor(() => expect(FakeWs.last).not.toBeNull());
    act(() => FakeWs.last!.open());
    act(() => FakeWs.last!.onmessage?.({ data: JSON.stringify({ type: 'state', state: 'verifying' }) }));
    expect(screen.getByTestId('sn-server-signin-status')).toHaveTextContent('Checking your Sales Navigator account');
  }
  it('G-FLOW N-10: the socket drops during "verifying" -> the failed state is shown, the canvas cleared', async () => {
    await liveVerifying();
    act(() => FakeWs.last!.onclose?.());
    expect(screen.getByTestId('sn-server-signin-status')).toHaveTextContent('Nothing was saved');
    expect(screen.queryByTestId('sn-server-signin-canvas')).toBeNull();
  });
  it('the worker reports failed/revoked -> "Disconnected ... revoked", never "Connected"; a plain failure stays failed (control)', async () => {
    await liveVerifying();
    act(() => FakeWs.last!.onmessage?.({ data: JSON.stringify({ type: 'state', state: 'failed', code: 'revoked' }) }));
    expect(screen.getByTestId('sn-server-signin-status')).toHaveTextContent('sign-in was revoked');
    expect(screen.getByTestId('sn-server-signin-status')).not.toHaveTextContent('Connected');
  });
  it('G-SEC N2: the worker reports revoke_not_proven -> the panel says the session MAY still exist (never "revoked" / "Connected")', async () => {
    await liveVerifying();
    act(() => FakeWs.last!.onmessage?.({ data: JSON.stringify({ type: 'state', state: 'failed', code: 'revoke_not_proven' }) }));
    const t = screen.getByTestId('sn-server-signin-status');
    expect(t).toHaveTextContent('may still exist');
    expect(t).not.toHaveTextContent('nothing was kept');
    expect(t).not.toHaveTextContent('Connected');
  });
  it('G-4: the worker refuses REMOTE_LOGIN_BUSY -> "busy, try again shortly", never "did not complete"; the canvas is gone', async () => {
    routes({ allowed: true, reason: 'cleared' });
    render(<ServerSignInPanel companyId={COMPANY} isCompanyAdmin webSocketImpl={FakeWs as never} />);
    fireEvent.click(await screen.findByTestId('sn-server-signin-start'));
    await waitFor(() => expect(FakeWs.last).not.toBeNull());
    act(() => FakeWs.last!.open());
    act(() => FakeWs.last!.onmessage?.({ data: JSON.stringify({ type: 'state', state: 'failed', code: 'REMOTE_LOGIN_BUSY' }) }));
    expect(screen.getByTestId('sn-server-signin-status')).toHaveTextContent('busy');
    expect(screen.getByTestId('sn-server-signin-status')).toHaveTextContent('try again shortly');
    expect(screen.getByTestId('sn-server-signin-status')).not.toHaveTextContent('did not complete');
    expect(screen.queryByTestId('sn-server-signin-canvas')).toBeNull();
  });

  it('CONTROL: a plain failure from the worker stays visible as failed (with its code)', async () => {
    await liveVerifying();
    act(() => FakeWs.last!.onmessage?.({ data: JSON.stringify({ type: 'state', state: 'failed', code: 'identity_unreadable' }) }));
    expect(screen.getByTestId('sn-server-signin-status')).toHaveTextContent('Nothing was saved. (identity_unreadable)');
  });
});
