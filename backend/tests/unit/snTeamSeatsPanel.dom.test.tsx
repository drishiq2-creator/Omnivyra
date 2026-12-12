/**
 * @jest-environment jsdom
 *
 * 060 / owner D-3 changed: the "Team seats" panel in the Sales Navigator onboarding step - a Company Admin attests their
 * team's seats. Real component; faked apiFetch (the server answers). Every closed state is paired with a control.
 */
import React from 'react';
import { readFileSync } from 'fs';
import { join } from 'path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavTeamSeatsPanel } = require('../../../components/prospects/salesnav/onboarding/SalesNavTeamSeatsPanel');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const M1 = 'ACoAAApanelTest00001';
const M2 = 'ACoAAApanelTest00002';
const SHA = 'c'.repeat(64);
// walk gap 4 (NAMED): the route names accounts by an opaque key + a last-4 label; the member ids above never reach the panel
const K1 = `acct_${'1'.repeat(24)}`;
const K2 = `acct_${'2'.repeat(24)}`;
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const listing = (over: Record<string, unknown> = {}) => ({
  members: [
    { accountKey: K1, label: 'LinkedIn account ending 0001', state: 'verified', mechanism: 'company_admin_seat_attestation', verifiedAt: '2026-12-04T10:00:00.000Z', expiresAt: '2027-12-04T10:00:00.000Z', evidenceRef: 'CA-1', dailyAllocation: null, suspended: false },
    { accountKey: K2, label: 'LinkedIn account ending 0002', state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null, evidenceRef: null, dailyAllocation: null, suspended: false },
  ],
  agreement: { accepted: true, state: 'current', agreementVersion: 'v1' },
  attestationText: { version: 'sn-seat-attest-v1', text: 'PROPOSED attestation wording for the test.', sha256: SHA },
  defaults: { termDays: 365, maxTermDays: 400 },
  ...over,
});
function serve(get: unknown, post?: (body: Record<string, unknown>) => unknown) {
  mockApiFetch.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    if (!url.startsWith('/api/salesnav/seat-attestation?companyId=')) return json(404, { error: 'Not found' });
    if ((init?.method ?? 'GET') === 'GET') return get;
    return post ? post(JSON.parse(init?.body ?? '{}')) : json(500, {});
  });
}
beforeEach(() => mockApiFetch.mockReset());

describe('the Team seats panel', () => {
  it('lists the company\'s linked accounts with state, mechanism and expiry; shows the attestation wording', async () => {
    serve(json(200, listing()));
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    expect(await screen.findByTestId(`team-seat-${K1}-state`)).toHaveTextContent(/attested/i);
    expect(screen.getByTestId(`team-seat-${K1}-mechanism`)).toHaveTextContent(/company admin/i);
    expect(screen.getByTestId(`team-seat-${K2}-state`)).toHaveTextContent(/not attested/i);
    expect(screen.getByTestId('team-seats-attestation-text')).toHaveTextContent('PROPOSED attestation wording for the test.');
  });
  // SN §3 / CT D-B (NAMED): attest also needs the seat's PAID-THROUGH date, sends it, and reports which limit applied
  it('attest: disabled until a reference, the paid-through date AND the confirmation; sends them with the text version + hash, 365 days by default', async () => {
    const posted: Array<Record<string, unknown>> = [];
    serve(json(200, listing()), (b) => { posted.push(b); return json(200, { ok: true, attestation: { expiresAt: '2027-03-31T23:59:59.999Z', bindingLimit: 'paid_through', paidThrough: '2027-03-31' }, eligibility: { state: 'verified' } }); });
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    const btn = await screen.findByTestId(`team-seat-${K2}-attest`);
    expect(btn).toBeDisabled();
    fireEvent.change(screen.getByTestId(`team-seat-${K2}-ref`), { target: { value: 'TICKET-77' } });
    fireEvent.click(screen.getByTestId(`team-seat-${K2}-confirm`));
    expect(btn).toBeDisabled();                                                                         // no paid-through date yet
    fireEvent.change(screen.getByTestId(`team-seat-${K2}-paid-through`), { target: { value: '2027-03-31' } });
    expect(btn).not.toBeDisabled();
    fireEvent.click(btn);
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual({ action: 'attest', accountKey: K2, evidenceRef: 'TICKET-77', termDays: 365, paidThrough: '2027-03-31', consentTextVersion: 'sn-seat-attest-v1', consentTextHash: SHA });
    expect(await screen.findByTestId('team-seats-result')).toHaveTextContent(/paid-through date \(2027-03-31\) decided this/);
    expect(mockApiFetch.mock.calls.filter((c) => (c[1]?.method ?? 'GET') === 'GET').length).toBeGreaterThanOrEqual(2);   // re-read
  });
  it('SN §3: no approved agreement section (attestationText null) -> no wording, no attest control; it says why', async () => {
    serve(json(200, listing({ attestationText: null, attestationTextUnavailable: 'agreement_not_approved' })));
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    expect(await screen.findByTestId('team-seats-text-unavailable')).toHaveTextContent(/not approved yet, so seats cannot be attested/);
    expect(screen.queryByTestId('team-seats-attestation-text')).toBeNull();
    expect(screen.queryByTestId(`team-seat-${K2}-attest`)).toBeNull();
  });
  it('the agreement is not accepted -> no attest control; it says what to do first', async () => {
    serve(json(200, listing({ agreement: { accepted: false, state: 'withdrawn', agreementVersion: null } })));
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    expect(await screen.findByTestId('team-seats-agreement')).toHaveTextContent(/accept the current Sales Navigator agreement first/i);
    expect(screen.queryByTestId(`team-seat-${K2}-attest`)).toBeNull();
  });
  it.each([
    ['SUPER_ADMIN_REVOKED', 409, /revoked by Omnivyra/i],
    ['NEW_EVIDENCE_REQUIRED', 422, /new evidence reference/i],
    ['AGREEMENT_NOT_ACCEPTED', 409, /accept the current Sales Navigator agreement/i],
    ['EVIDENCE_NOT_RECORDED', 503, /could not be recorded, so nothing was attested/i],
    ['ATTESTATION_TEXT_UNAVAILABLE', 409, /not approved yet, so seats cannot be attested/i],
  ])('a %s answer is explained', async (code, status, text) => {
    serve(json(200, listing()), () => json(status as number, { error: code }));
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    fireEvent.change(await screen.findByTestId(`team-seat-${K2}-ref`), { target: { value: 'TICKET-78' } });
    fireEvent.change(screen.getByTestId(`team-seat-${K2}-paid-through`), { target: { value: '2027-12-31' } });
    fireEvent.click(screen.getByTestId(`team-seat-${K2}-confirm`));
    fireEvent.click(screen.getByTestId(`team-seat-${K2}-attest`));
    expect(await screen.findByTestId('team-seats-error')).toHaveTextContent(text);
  });
  // G F1 on §3: an attested seat that no longer COUNTS says so and offers Renew (never a plain "Attested")
  it.each([
    ['wording_changed', /Lapsed: the attestation wording changed - renew it/],
    ['agreement_lapsed', /Lapsed: attested under an earlier acceptance of the agreement - renew it/],   // A-1 (NAMED): listing() is accepted
    ['unreadable', /Attested - could not be checked/],
  ])('a verified seat with currency %s is shown as such, with a Renew control', async (currency, text) => {
    const l = listing();
    (l.members[0] as Record<string, unknown>).currency = currency;
    serve(json(200, l));
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    expect(await screen.findByTestId(`team-seat-${K1}-state`)).toHaveTextContent(text);
    expect(screen.getByTestId(`team-seat-${K1}-attest`)).toHaveTextContent('Renew');
  });
  // G A-1 on §3: once the company has accepted the current agreement again, the seat only needs RENEWING - never
  // "accept the current agreement" (it already is accepted)
  it('A-1: agreement_lapsed while the company acceptance IS current -> "renew it" only, no "accept the agreement"', async () => {
    const l = listing();
    (l.members[0] as Record<string, unknown>).currency = 'agreement_lapsed';
    serve(json(200, l));
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    const state = await screen.findByTestId(`team-seat-${K1}-state`);
    expect(state).toHaveTextContent('Lapsed: attested under an earlier acceptance of the agreement - renew it');
    expect(state).not.toHaveTextContent(/accept the current/i);
    expect(screen.getByTestId(`team-seat-${K1}-attest`)).toHaveTextContent('Renew');
  });
  it('A-1 CONTROL: agreement_lapsed while the company has NOT accepted -> accept first, then renew', async () => {
    const l = listing({ agreement: { accepted: false, state: 'withdrawn', agreementVersion: null } });
    (l.members[0] as Record<string, unknown>).currency = 'agreement_lapsed';
    serve(json(200, l));
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    expect(await screen.findByTestId(`team-seat-${K1}-state`)).toHaveTextContent('Lapsed: accept the current Sales Navigator agreement, then renew');
  });
  it('CONTROL: currency current -> "Attested"', async () => {
    const l = listing();
    (l.members[0] as Record<string, unknown>).currency = 'current';
    serve(json(200, l));
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    expect(await screen.findByTestId(`team-seat-${K1}-state`)).toHaveTextContent(/^Attested$/);
  });
  // G F6 on §3: the paid-through date is a UTC calendar day - labelled so, and no earlier than today (UTC)
  it('the paid-through input is labelled UTC and cannot pick a day before today (UTC)', async () => {
    serve(json(200, listing()));
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    const input = await screen.findByTestId(`team-seat-${K2}-paid-through`);
    expect(input).toHaveAttribute('min', new Date().toISOString().slice(0, 10));
    expect(screen.getAllByText(/Seat paid through \(UTC\)/).length).toBeGreaterThan(0);
  });
  it('revoke is offered for an attested account', async () => {
    const posted: Array<Record<string, unknown>> = [];
    serve(json(200, listing()), (b) => { posted.push(b); return json(200, { ok: true, eligibility: { state: 'unverified' } }); });
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    fireEvent.click(await screen.findByTestId(`team-seat-${K1}-revoke`));
    await waitFor(() => expect(posted).toEqual([{ action: 'revoke', accountKey: K1 }]));
  });
  it('walk gap 4: each account shows its label; no member id is rendered or sent (text, attributes, request bodies)', async () => {
    const posted: Array<Record<string, unknown>> = [];
    serve(json(200, listing()), (b) => { posted.push(b); return json(200, { ok: true, eligibility: { state: 'unverified' } }); });
    const { container } = render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    expect(await screen.findByText('LinkedIn account ending 0001')).toBeInTheDocument();
    expect(screen.getByText('LinkedIn account ending 0002')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId(`team-seat-${K1}-revoke`));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(container.innerHTML).not.toMatch(/ACoA/);
    expect(JSON.stringify(posted)).not.toMatch(/ACoA|memberId/);
  });
  it('a failed read is said, never shown as "no accounts"', async () => {
    serve(json(503, { error: 'UNREADABLE' }));
    render(<SalesNavTeamSeatsPanel companyId={COMPANY} />);
    expect(await screen.findByTestId('team-seats-error')).toHaveTextContent(/could not be read/i);
    expect(screen.queryByText(/no linked/i)).toBeNull();
  });
  it('the checklist renders the panel ONLY for a server-confirmed Company Admin', () => {
    const src = readFileSync(join(__dirname, '..', '..', '..', 'components', 'prospects', 'salesnav', 'onboarding', 'SalesNavOnboardingChecklist.tsx'), 'utf8');
    expect(src).toMatch(/\{serverAdmin && \(?\s*<SalesNavTeamSeatsPanel companyId=\{companyId\}/);
  });
});
