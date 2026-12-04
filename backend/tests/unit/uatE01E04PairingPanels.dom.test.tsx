/**
 * @jest-environment jsdom
 *
 * Owner UAT 2026-12-03 (package I), the two pairing surfaces:
 *   Sales Navigator readiness panel (components/prospects/salesnav/SalesNavReadinessPanel.tsx, pairing block):
 *     UAT-01  an extension not answering the first check is found by the bounded re-reads - no reload, no Check again;
 *     UAT-04  "Extension access was just revoked. Wait N seconds..." counts down to the SERVER's deadline
 *             (retryAfterSeconds) and is gone when it passes - also after Check again - and at once when the
 *             extension reports a session for this company;
 *     UAT-09  a session shown as signed in is not replaced by a woken worker's reason-less "signed out".
 *   Engagement extension panel (components/engagement/ExtensionStatusPanel.tsx):
 *     UAT-03  company and user NAMES from Omnivyra's own session; never the raw ids;
 *     UAT-04  the Connect refusal counts down and clears at the deadline, and clears when the extension connects.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('@/lib/apiFetch', () => ({ apiFetch: jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })) }));
const mockCompanyCtx: { value: unknown } = { value: null };
jest.mock('@/components/CompanyContext', () => ({
  useCompanyContext: () => { if (!mockCompanyCtx.value) throw new Error('no provider'); return mockCompanyCtx.value; },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavReadinessPanel } = require('../../../components/prospects/salesnav/SalesNavReadinessPanel');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ExtensionStatusPanel } = require('../../../components/engagement/ExtensionStatusPanel');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PairingRefusalError } = require('../../../hooks/extensionPairingRefusal');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const USER = '99999999-8888-4777-8666-555555555555';
const status = (auth: boolean, extra: Record<string, unknown> = {}) => ({
  detected: true, readable: true, version: '1.0.6', runtimeId: 'r', auth: { isAuthenticated: auth, orgId: auth ? COMPANY : null, userId: auth ? USER : null }, signedOut: null, ...extra,
});
const FAST = [10, 10, 10];

describe('SalesNavReadinessPanel (pairing block)', () => {
  it('UAT-01: not answering at first, found on a re-read - without Check again', async () => {
    let n = 0;
    const probe = jest.fn(async () => { n += 1; return n < 3 ? { detected: false } : status(false); });
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={undefined} bound={null} probe={probe} retryDelaysMs={FAST} />);
    await waitFor(() => expect(screen.getByTestId('readiness-extension-status')).toHaveTextContent('Ready'));
    expect(probe).toHaveBeenCalledTimes(3);
  });
  it('CONTROL UAT-01: no extension -> "not detected" after a BOUNDED number of reads', async () => {
    const probe = jest.fn(async () => ({ detected: false }));
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={undefined} bound={null} probe={probe} retryDelaysMs={FAST} />);
    await waitFor(() => expect(screen.getByTestId('readiness-extension')).toHaveTextContent('was not detected'));
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    expect(probe).toHaveBeenCalledTimes(4);
  });

  const refusal = (seconds: number) => ({ success: false, code: 'PAIRING_RECENTLY_REVOKED', retryable: true, retryAfterSeconds: seconds, message: 'x' });
  it('UAT-04: the warning counts down and is gone once the server\'s deadline passes (Check again cannot keep it)', async () => {
    const probe = jest.fn(async () => status(false));
    const pair = jest.fn(async () => refusal(2));
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={undefined} bound={null} probe={probe} pair={pair} retryDelaysMs={FAST} />);
    fireEvent.click(await screen.findByTestId('readiness-pair'));
    expect(await screen.findByTestId('readiness-pair-note')).toHaveTextContent(/Extension access was just revoked\. Wait [12] seconds?, then connect again\./);
    fireEvent.click(screen.getByTestId('readiness-check-again'));     // inside the cooldown: still shown
    await waitFor(() => expect(screen.getByTestId('readiness-check-again')).toHaveTextContent('Check again'));
    expect(screen.getByTestId('readiness-pair-note')).toHaveTextContent('Extension access was just revoked');
    await waitFor(() => expect(screen.queryByTestId('readiness-pair-note')).toBeNull(), { timeout: 4000 });
    fireEvent.click(screen.getByTestId('readiness-check-again'));
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.queryByText(/Extension access was just revoked/)).toBeNull();
  });
  it('UAT-04: a session for this company (re-paired) clears the warning at once', async () => {
    let paired = false;
    const probe = jest.fn(async () => status(paired));
    const pair = jest.fn(async () => refusal(60));
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={undefined} bound={null} probe={probe} pair={pair} retryDelaysMs={FAST} />);
    fireEvent.click(await screen.findByTestId('readiness-pair'));
    expect(await screen.findByTestId('readiness-pair-note')).toHaveTextContent('Wait 60 seconds');
    paired = true;
    fireEvent.click(screen.getByTestId('readiness-check-again'));
    await waitFor(() => expect(screen.queryByTestId('readiness-pair-note')).toBeNull());
  });
  it('CONTROL UAT-04: a refusal WITHOUT a cooldown (lookup error) is not a countdown and stays until the next attempt', async () => {
    const probe = jest.fn(async () => status(false));
    const pair = jest.fn(async () => ({ success: false, code: 'SESSION_REVOCATION_LOOKUP_ERROR' }));
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={undefined} bound={null} probe={probe} pair={pair} retryDelaysMs={FAST} />);
    fireEvent.click(await screen.findByTestId('readiness-pair'));
    expect(await screen.findByTestId('readiness-pair-note')).toHaveTextContent("Omnivyra couldn't check this extension's access just now.");
    await act(async () => { await new Promise((r) => setTimeout(r, 1200)); });
    expect(screen.getByTestId('readiness-pair-note')).toBeInTheDocument();
  });
  it('UAT-09: signed in, then a reason-less "signed out" on re-check is re-read before it is shown', async () => {
    const answers = [status(true), status(false), status(true)];
    const probe = jest.fn(async () => answers.length > 1 ? answers.shift()! : answers[0]);
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={undefined} bound={null} probe={probe} retryDelaysMs={FAST} />);
    await waitFor(() => expect(screen.getByTestId('readiness-pairing-status')).toHaveTextContent('Reported by extension'));
    fireEvent.click(screen.getByTestId('readiness-check-again'));
    await waitFor(() => expect(screen.getByTestId('readiness-pairing-status')).toHaveTextContent('Reported by extension'));
    expect(screen.queryByText('The extension is not signed in to Omnivyra.')).toBeNull();
  });
  it('CONTROL UAT-09: a sign-out WITH a reason (revoked) is shown at once', async () => {
    const answers = [status(true), status(false, { signedOut: { code: 'SESSION_REVOKED', at: 1 } })];
    const probe = jest.fn(async () => answers.length > 1 ? answers.shift()! : answers[0]);
    render(<SalesNavReadinessPanel companyId={COMPANY} readiness={undefined} bound={null} probe={probe} retryDelaysMs={FAST} />);
    await waitFor(() => expect(screen.getByTestId('readiness-pairing-status')).toHaveTextContent('Reported by extension'));
    fireEvent.click(screen.getByTestId('readiness-check-again'));
    expect(await screen.findByTestId('readiness-signed-out')).toHaveTextContent('The extension session was ended by Omnivyra.');
  });
});

describe('ExtensionStatusPanel', () => {
  const base = {
    loading: false, error: null, runtimeId: 'khlballmijciomdbigljpafliajdekbg', version: '1.5.8', platforms: [],
    onRefresh: jest.fn(), onTogglePlatform: jest.fn(), showPlatformGrid: false,
  };
  afterEach(() => { mockCompanyCtx.value = null; });

  it('UAT-03: company and user NAMES from the signed-in Omnivyra session; no id is printed', () => {
    mockCompanyCtx.value = { companies: [{ company_id: COMPANY, name: 'Omnivyra' }], user: { userId: USER }, userName: 'Kuldeep Rawat' };
    const { container } = render(<ExtensionStatusPanel {...base} authenticated orgId={COMPANY} userLabel={USER} />);
    expect(screen.getByTestId('extension-org')).toHaveTextContent('Omnivyra');
    expect(screen.getByTestId('extension-user')).toHaveTextContent('Kuldeep Rawat');
    expect(container.textContent).not.toContain(COMPANY);
    expect(container.textContent).not.toContain(USER);
  });
  it('UAT-03: ids that match nothing in this session are described, never printed', () => {
    mockCompanyCtx.value = { companies: [{ company_id: COMPANY, name: 'Omnivyra' }], user: { userId: USER }, userName: 'K' };
    const OTHER_ORG = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const OTHER_USER = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const { container } = render(<ExtensionStatusPanel {...base} authenticated orgId={OTHER_ORG} userLabel={OTHER_USER} />);
    expect(screen.getByTestId('extension-org')).toHaveTextContent('A company you are not signed in to here');
    expect(screen.getByTestId('extension-user')).toHaveTextContent('Another Omnivyra user');
    expect(container.textContent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });
  it('CONTROL UAT-03: an email label is shown as it is; outside the provider nothing throws and no id leaks', () => {
    const { container } = render(<ExtensionStatusPanel {...base} authenticated orgId={COMPANY} userLabel="k@omnivyra.com" />);
    expect(screen.getByTestId('extension-user')).toHaveTextContent('k@omnivyra.com');
    expect(container.textContent).not.toContain(COMPANY);
  });

  it('UAT-04: the Connect cooldown counts down and clears at the deadline', async () => {
    const onConnect = jest.fn(async () => { throw new PairingRefusalError('Extension access was just revoked. Wait 60 seconds, then connect again.', 'PAIRING_RECENTLY_REVOKED', Date.now() + 1500); });
    render(<ExtensionStatusPanel {...base} authenticated={false} onConnect={onConnect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect extension' }));
    expect(await screen.findByTestId('extension-connect-error')).toHaveTextContent(/Wait [12] seconds?, then connect again\./);
    await waitFor(() => expect(screen.queryByTestId('extension-connect-error')).toBeNull(), { timeout: 4000 });
  });
  it('UAT-04: a connection that now works clears the warning at once', async () => {
    const onConnect = jest.fn(async () => { throw new PairingRefusalError('wait', 'PAIRING_RECENTLY_REVOKED', Date.now() + 60_000); });
    const { rerender } = render(<ExtensionStatusPanel {...base} authenticated={false} onConnect={onConnect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect extension' }));
    await screen.findByTestId('extension-connect-error');
    rerender(<ExtensionStatusPanel {...base} authenticated onConnect={onConnect} />);
    await waitFor(() => expect(screen.queryByTestId('extension-connect-error')).toBeNull());
  });
  it('CONTROL UAT-04: a plain failure (no cooldown) keeps its message', async () => {
    const onConnect = jest.fn(async () => { throw new Error('Something else'); });
    render(<ExtensionStatusPanel {...base} authenticated={false} onConnect={onConnect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Connect extension' }));
    expect(await screen.findByTestId('extension-connect-error')).toHaveTextContent('Something else');
    await act(async () => { await new Promise((r) => setTimeout(r, 1200)); });
    expect(screen.getByTestId('extension-connect-error')).toHaveTextContent('Something else');
  });
});
