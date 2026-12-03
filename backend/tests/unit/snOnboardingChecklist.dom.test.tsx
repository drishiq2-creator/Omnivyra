/**
 * @jest-environment jsdom
 *
 * Round 32 A1/A2 - the Sales Navigator onboarding checklist and agreement UI, rendered.
 *
 * Real code: SalesNavOnboardingChecklist, SalesNavAgreementPanel, onboardingClient, onboardingSteps. Faked: apiFetch
 * (the server answers) and the extension probe. Each closed state is paired with a control that opens.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockApiFetch = jest.fn();
jest.mock('@/lib/apiFetch', () => ({ apiFetch: (u: string, init?: unknown) => mockApiFetch(u, init) }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: SalesNavOnboardingChecklist } = require('../../../components/prospects/salesnav/onboarding/SalesNavOnboardingChecklist');

const COMPANY = '11111111-2222-4333-8444-555555555555';
const SN = 'salesnav:linkedin_sales_navigator';
const SHA = 'd'.repeat(64);
const CONSENT = '33333333-3333-4333-8333-333333333333';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

const STOP_READINESS = {
  providerAuthorisation: { extension: false, playwright: false },
  customerAgreement: { notice: { wordingStatus: 'placeholder', accepted: false }, providerAgreement: 'draft' },
  engines: {
    chrome: { status: 'unavailable', reasons: ['legal_not_cleared', 'governance_off', 'provider_agreement_draft'] },
    playwright: { status: 'unavailable', reasons: ['legal_not_cleared', 'browser_login_disabled', 'governance_off', 'provider_agreement_draft'] },
  },
};
const stopSetup = { transport: 'extension', ack: { version: 'p0', textSha256: SHA, text: 'PLACEHOLDER', status: 'placeholder' }, acked: false, gate: { allowed: false, reason: 'legal_not_cleared' }, bound: false, readiness: STOP_READINESS };
/** The LinkedIn notice is final and acknowledged (step 4 also needs it); everything else still under the stop. */
const noticeOkSetup = { ...stopSetup, ack: { ...stopSetup.ack, status: 'final' }, acked: true };
const paired = { detected: true, readable: true, version: '1.0.6', runtimeId: 'r', auth: { isAuthenticated: true, orgId: COMPANY, userId: 'u' }, signedOut: null };

const agreement = (over: Record<string, unknown> = {}) => ({
  agreementId: 'provider-salesnav-linkedin_sales_navigator', version: 'synthetic-sn-1', status: 'approved', title: 'Synthetic SN agreement',
  publishedAt: '2027-03-01T00:00:00.000Z', material: true, scopes: ['page_transfer'], text: 'Synthetic SN agreement\nSynthetic terms.\n', textSha256: SHA, placeholder: false, ...over,
});
const decision = (state: string, over: Record<string, unknown> = {}) => ({
  allowed: ['current', 'current_immaterial_update'].includes(state), state, agreementVersion: 'synthetic-sn-1',
  acceptedVersion: state === 'required' ? null : 'synthetic-sn-1', consentRecordId: state === 'required' ? null : CONSENT,
  acceptedAt: state === 'required' ? null : '2027-03-02T10:00:00.000Z', graceEndsAt: null, missingScopes: [], ...over,
});
const agreementsBody = (a: Record<string, unknown>, d: Record<string, unknown>, isCompanyAdmin = true) => ({
  readable: true, general: { agreementId: 'tpig-general', agreement: null, decision: decision('draft_agreement') },
  onboardingPlatforms: { selection: null, status: 'configuration_pending', declarationStates: [] },
  providers: [
    { key: 'social:linkedin', category: 'social', name: 'LinkedIn', integrationName: 'x', agreementId: 'provider-social-linkedin', agreement: null, decision: decision('draft_agreement') },
    { key: SN, category: 'salesnav', name: 'LinkedIn Sales Navigator', integrationName: 'Sales Navigator transfer into your Omnivyra tenant', agreementId: 'provider-salesnav-linkedin_sales_navigator', agreement: a, decision: d },
  ],
  authorityDeclaration: { prefix: 'I confirm that I am authorised to accept this agreement and bind ', suffix: ' to its applicable terms.' },
  viewer: { isCompanyAdmin }, acceptanceEnabled: true,
});
const historyBody = (entries: unknown[] = []) => ({ audience: 'company_admin', entries });

/** Route the fake server by URL. `routes` values are either a response or a function of the request. */
function serve(routes: Record<string, unknown>) {
  mockApiFetch.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    const path = url.split('?')[0];
    const r = routes[`${init?.method ?? 'GET'} ${path}`];
    if (typeof r === 'function') return (r as (u: string, i: unknown) => unknown)(url, init);
    if (r) return r;
    return json(404, { error: 'Not found' });
  });
}
const step = (id: string) => screen.getByTestId(`onboarding-step-${id}`);
const status = (id: string) => step(id).getAttribute('data-status');

beforeEach(() => { mockApiFetch.mockReset(); try { window.sessionStorage.clear(); } catch { /* none */ } });

describe('under the legal/provider stop (TPIG surface off)', () => {
  it('nine steps with honest reasons; no accept anywhere; submission closed', async () => {
    serve({ 'GET /api/salesnav/setup': json(200, stopSetup) });   // agreements route answers 404 (surface off)
    render(<SalesNavOnboardingChecklist companyId={COMPANY} isCompanyAdmin probe={async () => paired} />);
    await waitFor(() => expect(status('membership')).toBe('complete'));
    await waitFor(() => expect(status('extension')).toBe('reported'));
    expect(screen.getAllByTestId(/^onboarding-step-[a-z_]+$/)).toHaveLength(9);
    expect(status('agreement_presented')).toBe('unavailable');
    expect(within(step('agreement_presented')).getByText(/awaiting legal review/i)).toBeInTheDocument();
    expect(within(step('agreement_presented')).getByTestId('onboarding-step-agreement_presented-actor')).toHaveTextContent('Omnivyra');
    expect(status('subscription_eligibility')).toBe('not_yet_verifiable');
    expect(within(step('subscription_eligibility')).getByTestId('onboarding-step-subscription_eligibility-status')).toHaveTextContent('Not yet verifiable');
    expect(within(step('provider_authorisation')).getByTestId('onboarding-step-provider_authorisation-actor')).toHaveTextContent('LinkedIn');
    expect(status('submission')).toBe('unavailable');
    expect(screen.queryByTestId('sn-agreement-accept')).toBeNull();
    expect(screen.queryByTestId('onboarding-step-agreement_accepted-action')).toBeNull();
    expect(screen.getByTestId('sn-onboarding')).not.toHaveTextContent(/\bReady\b/);
  });

  it('not a member: membership says so and nothing later passes', async () => {
    serve({ 'GET /api/salesnav/setup': json(403, { error: 'Tenant access denied', code: 'NOT_A_MEMBER' }) });
    render(<SalesNavOnboardingChecklist companyId={COMPANY} isCompanyAdmin={false} probe={async () => ({ detected: false })} />);
    await waitFor(() => expect(status('membership')).toBe('action_needed'));
    expect(within(step('membership')).getByText(/not an active member/)).toBeInTheDocument();
    expect(status('submission')).toBe('unavailable');
  });

  it('setup unreadable (500): "Couldn\'t check", never "not a member"', async () => {
    serve({ 'GET /api/salesnav/setup': json(500, { error: 'boom' }) });
    render(<SalesNavOnboardingChecklist companyId={COMPANY} isCompanyAdmin probe={async () => paired} />);
    await waitFor(() => expect(status('membership')).toBe('unknown'));
  });
});

describe('agreement UI (TPIG surface on, synthetic approved agreement)', () => {
  it('a Company Admin reviews id/version/hash, must confirm authority, accepts; the step turns complete from the SERVER answer', async () => {
    let accepted = false;
    const acceptCalls: Array<Record<string, unknown>> = [];
    serve({
      'GET /api/salesnav/setup': json(200, noticeOkSetup),
      'GET /api/integration-governance/agreements': () => json(200, agreementsBody(agreement(), decision(accepted ? 'current' : 'required'))),
      'GET /api/integration-governance/history': () => json(200, historyBody(accepted ? [{ consentRecordId: CONSENT, kind: 'provider', providerKey: SN, providerName: 'LinkedIn Sales Navigator', integrationName: 'x', version: 'synthetic-sn-1', status: 'current', acceptedAt: '2027-03-02T10:00:00.000Z', timezone: 'Europe/London', fingerprint: SHA, documentAvailable: true, withdrawn: false, withdrawnAt: null, acceptedByName: 'Ada Admin', legalCompanyName: 'Synthetic Co Ltd' }] : [])),
      'POST /api/integration-governance/accept': (_u: string, init: { body: string }) => { acceptCalls.push(JSON.parse(init.body)); accepted = true; return json(201, { consentRecordId: CONSENT, documentId: 'x', replayed: false }); },
    });
    render(<SalesNavOnboardingChecklist companyId={COMPANY} isCompanyAdmin probe={async () => paired} />);
    await waitFor(() => expect(status('agreement_presented')).toBe('complete'));
    expect(status('agreement_accepted')).toBe('action_needed');

    fireEvent.click(screen.getByTestId('onboarding-step-agreement_accepted-action'));
    const panel = await screen.findByTestId('sn-agreement-panel');
    expect(panel).toHaveTextContent('provider-salesnav-linkedin_sales_navigator');
    expect(panel).toHaveTextContent('synthetic-sn-1');
    expect(panel).toHaveTextContent(SHA);
    expect(within(panel).getByTestId('sn-agreement-text')).toHaveTextContent('Synthetic terms.');

    const accept = screen.getByTestId('sn-agreement-accept');
    expect(accept).toBeDisabled();                                  // CONTROL below: enabled only once complete
    fireEvent.change(screen.getByTestId('sn-agreement-legal-name'), { target: { value: 'Synthetic Co Ltd' } });
    fireEvent.change(screen.getByTestId('sn-agreement-your-name'), { target: { value: 'Ada Admin' } });
    expect(accept).toBeDisabled();                                  // authority not yet confirmed
    expect(screen.getByTestId('sn-agreement-authority')).toHaveTextContent('bind Synthetic Co Ltd to its applicable terms');
    fireEvent.click(screen.getByTestId('sn-agreement-authority-confirm'));
    expect(accept).not.toBeDisabled();
    await act(async () => { fireEvent.click(accept); });

    expect(acceptCalls).toHaveLength(1);
    expect(acceptCalls[0]).toMatchObject({
      kind: 'provider', providerKey: SN, shownVersion: 'synthetic-sn-1', shownTextSha256: SHA, authorityConfirmed: true,
      legalCompanyName: 'Synthetic Co Ltd', acceptedByName: 'Ada Admin', requestedScopes: ['page_transfer'],
    });
    expect(String(acceptCalls[0].idempotencyKey)).toMatch(/^[A-Za-z0-9_.:-]{8,200}$/);
    await waitFor(() => expect(status('agreement_accepted')).toBe('complete'));
    const hist = await screen.findByTestId('sn-agreement-history');
    expect(hist).toHaveTextContent('synthetic-sn-1');
    expect(hist).toHaveTextContent(/current/i);
  });

  it('a lost accept response claims nothing and keeps the same idempotency key for the retry', async () => {
    const keys: string[] = [];
    serve({
      'GET /api/salesnav/setup': json(200, stopSetup),
      'GET /api/integration-governance/agreements': json(200, agreementsBody(agreement(), decision('required'))),
      'GET /api/integration-governance/history': json(200, historyBody()),
      'POST /api/integration-governance/accept': (_u: string, init: { body: string }) => { keys.push(JSON.parse(init.body).idempotencyKey); return json(503, { error: 'x', code: 'write_failed' }); },
    });
    render(<SalesNavOnboardingChecklist companyId={COMPANY} isCompanyAdmin probe={async () => paired} />);
    await waitFor(() => expect(status('agreement_accepted')).toBe('action_needed'));
    fireEvent.click(screen.getByTestId('onboarding-step-agreement_accepted-action'));
    await screen.findByTestId('sn-agreement-panel');
    fireEvent.change(screen.getByTestId('sn-agreement-legal-name'), { target: { value: 'Synthetic Co Ltd' } });
    fireEvent.change(screen.getByTestId('sn-agreement-your-name'), { target: { value: 'Ada Admin' } });
    fireEvent.click(screen.getByTestId('sn-agreement-authority-confirm'));
    await act(async () => { fireEvent.click(screen.getByTestId('sn-agreement-accept')); });
    expect(await screen.findByTestId('sn-agreement-error')).toHaveTextContent(/Nothing was recorded|couldn.t confirm/i);
    expect(status('agreement_accepted')).toBe('action_needed');
    await act(async () => { fireEvent.click(screen.getByTestId('sn-agreement-accept')); });
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  // ---- F7 (G) + Control Tower refinement: the idempotency key covers ONE in-flight attempt ----------------------
  /** A tiny server ledger: accept by key (replay = same key), withdraw, and a governance view of the NEWEST row. */
  function ledgerServer(opts: { loseFirstAccept?: boolean; hideUntilSecondAccept?: boolean; alwaysReplayWithdrawn?: boolean } = {}) {
    const rows: Array<{ id: string; key: string; revoked: boolean; visible: boolean }> = [];
    const keys: string[] = [];
    let n = 0;
    let agreementReads = 0;
    const newest = () => [...rows].reverse().find((r) => r.visible) ?? null;
    const view = () => {
      const r = newest();
      return r ? decision(r.revoked ? 'withdrawn' : 'current', { consentRecordId: r.id }) : decision('required');
    };
    const entry = (r: { id: string; revoked: boolean }) => ({ consentRecordId: r.id, kind: 'provider', providerKey: SN, providerName: 'x', integrationName: 'x', version: 'synthetic-sn-1', status: r.revoked ? 'withdrawn' : 'current', acceptedAt: '2027-03-02T10:00:00.000Z', timezone: 'UTC', fingerprint: SHA, documentAvailable: true, withdrawn: r.revoked, withdrawnAt: r.revoked ? '2027-03-03T10:00:00.000Z' : null });
    if (opts.alwaysReplayWithdrawn) rows.push({ id: '66666666-6666-4666-8666-666666666666', key: 'old-key', revoked: true, visible: true });
    serve({
      'GET /api/salesnav/setup': json(200, noticeOkSetup),
      'GET /api/integration-governance/agreements': () => { agreementReads += 1; return json(200, agreementsBody(agreement(), view())); },
      'GET /api/integration-governance/history': () => json(200, historyBody([...rows].reverse().filter((r) => r.visible).map(entry))),
      'POST /api/integration-governance/accept': (_u: string, init: { body: string }) => {
        const key = JSON.parse(init.body).idempotencyKey as string;
        keys.push(key);
        if (opts.alwaysReplayWithdrawn) return json(200, { consentRecordId: rows[0].id, documentId: 'd', replayed: true });
        const prior = rows.find((r) => r.key === key);
        if (prior) { prior.visible = true; return json(200, { consentRecordId: prior.id, documentId: 'd', replayed: true }); }
        n += 1;
        const row = { id: `77777777-7777-4777-8777-${String(n).padStart(12, '0')}`, key, revoked: false, visible: !(opts.hideUntilSecondAccept && n === 1) };
        rows.push(row);
        if (opts.loseFirstAccept && n === 1) return json(503, { error: 'x' });          // recorded, answer lost
        return json(201, { consentRecordId: row.id, documentId: 'd', replayed: false });
      },
      'POST /api/integration-governance/withdraw': (_u: string, init: { body: string }) => {
        const id = JSON.parse(init.body).consentRecordId;
        const r = rows.find((x) => x.id === id && !x.revoked);
        if (!r) return json(404, { error: 'Not found', code: 'not_found_or_already_withdrawn' });
        r.revoked = true;
        return json(200, { outcome: 'withdrawn' });
      },
    });
    return { rows, keys, reads: () => agreementReads };
  }
  async function openAndFill() {
    await waitFor(() => expect(screen.queryByTestId('onboarding-step-agreement_accepted-action')).not.toBeNull());
    fireEvent.click(screen.getByTestId('onboarding-step-agreement_accepted-action'));
    await screen.findByTestId('sn-agreement-panel');
    fireEvent.change(screen.getByTestId('sn-agreement-legal-name'), { target: { value: 'Synthetic Co Ltd' } });
    fireEvent.change(screen.getByTestId('sn-agreement-your-name'), { target: { value: 'Ada Admin' } });
    fireEvent.click(screen.getByTestId('sn-agreement-authority-confirm'));
  }
  const clickAccept = async () => { await act(async () => { fireEvent.click(screen.getByTestId('sn-agreement-accept')); }); };

  it('F7(a): unknown answer, CLOSE the panel, reopen, accept -> the same key -> exactly ONE acceptance row; governance re-read after unknown', async () => {
    const srv = ledgerServer({ loseFirstAccept: true, hideUntilSecondAccept: true });
    render(<SalesNavOnboardingChecklist companyId={COMPANY} isCompanyAdmin probe={async () => paired} />);
    await openAndFill();
    const readsBefore = srv.reads();
    await clickAccept();
    expect(await screen.findByTestId('sn-agreement-error')).toHaveTextContent(/couldn.t confirm/i);
    await waitFor(() => expect(srv.reads()).toBeGreaterThan(readsBefore));       // governance reloaded after 'unknown'
    fireEvent.click(screen.getByText('Close'));                                   // the panel unmounts
    expect(screen.queryByTestId('sn-agreement-panel')).toBeNull();
    await openAndFill();                                                          // a NEW panel instance
    await clickAccept();
    expect(srv.keys).toHaveLength(2);
    expect(srv.keys[1]).toBe(srv.keys[0]);
    expect(srv.rows).toHaveLength(1);
    await waitFor(() => expect(status('agreement_accepted')).toBe('complete'));
  });

  it('F7(b): accept, withdraw, accept the SAME version again -> a NEW key and a NEW active row; shown accepted only from that row', async () => {
    const srv = ledgerServer();
    jest.spyOn(window, 'confirm').mockReturnValue(true);
    render(<SalesNavOnboardingChecklist companyId={COMPANY} isCompanyAdmin probe={async () => paired} />);
    await openAndFill();
    await clickAccept();
    await waitFor(() => expect(status('agreement_accepted')).toBe('complete'));
    const first = srv.rows[0].id;
    await act(async () => { fireEvent.click(screen.getByTestId(`sn-agreement-withdraw-${first}`)); });
    await waitFor(() => expect(status('agreement_accepted')).toBe('action_needed'));
    await openAndFill();
    await clickAccept();
    expect(srv.keys).toHaveLength(2);
    expect(srv.keys[1]).not.toBe(srv.keys[0]);
    expect(srv.rows).toHaveLength(2);
    expect(srv.rows[0].revoked).toBe(true);
    expect(srv.rows[1].revoked).toBe(false);
    await waitFor(() => expect(status('agreement_accepted')).toBe('complete'));
    expect(screen.getByTestId(`sn-agreement-withdraw-${srv.rows[1].id}`)).toBeInTheDocument();
    (window.confirm as jest.Mock).mockRestore?.();
  });

  it("F7(c): a 'replayed' answer pointing at a WITHDRAWN row is never shown as accepted; the next attempt uses a fresh key", async () => {
    const srv = ledgerServer({ alwaysReplayWithdrawn: true });
    render(<SalesNavOnboardingChecklist companyId={COMPANY} isCompanyAdmin probe={async () => paired} />);
    await waitFor(() => expect(status('agreement_accepted')).toBe('action_needed'));
    await openAndFill();
    await clickAccept();
    expect(await screen.findByTestId('sn-agreement-error')).toHaveTextContent(/withdrawn/i);
    expect(status('agreement_accepted')).toBe('action_needed');
    expect(screen.queryByText(/The acceptance was recorded/)).toBeNull();
    await clickAccept();
    expect(srv.keys).toHaveLength(2);
    expect(srv.keys[1]).not.toBe(srv.keys[0]);
  });

  it('a member (server says not admin) gets "Ask a Company Admin", which calls the existing request route; no accept form', async () => {
    const requests: unknown[] = [];
    serve({
      'GET /api/salesnav/setup': json(200, stopSetup),
      'GET /api/integration-governance/agreements': json(200, agreementsBody(agreement(), decision('required'), false)),
      'GET /api/integration-governance/history': json(200, { audience: 'member', entries: [] }),
      'POST /api/integration-governance/request': (_u: string, init: { body: string }) => { requests.push(JSON.parse(init.body)); return json(201, { created: true }); },
    });
    render(<SalesNavOnboardingChecklist companyId={COMPANY} isCompanyAdmin probe={async () => paired} />);
    await waitFor(() => expect(status('agreement_accepted')).toBe('action_needed'));
    const btn = screen.getByTestId('onboarding-step-agreement_accepted-action');
    expect(btn).toHaveTextContent(/Ask a Company Admin/);
    await act(async () => { fireEvent.click(btn); });
    expect(requests).toEqual([{ providerKey: SN }]);
    expect(await screen.findByTestId('sn-onboarding-notice')).toHaveTextContent(/Company Admins were asked/);
    expect(screen.queryByTestId('sn-agreement-accept')).toBeNull();
  });

  it('a placeholder agreement: said to be a placeholder, nothing to read or accept', async () => {
    serve({
      'GET /api/salesnav/setup': json(200, stopSetup),
      'GET /api/integration-governance/agreements': json(200, agreementsBody(agreement({ status: 'draft', placeholder: true, text: null, textSha256: null }), decision('draft_agreement'))),
      'GET /api/integration-governance/history': json(200, historyBody()),
    });
    render(<SalesNavOnboardingChecklist companyId={COMPANY} isCompanyAdmin probe={async () => paired} />);
    await waitFor(() => expect(status('agreement_presented')).toBe('unavailable'));
    expect(within(step('agreement_presented')).getByText(/placeholder/i)).toBeInTheDocument();
    expect(screen.queryByTestId('onboarding-step-agreement_presented-action')).toBeNull();
    expect(screen.queryByTestId('onboarding-step-agreement_accepted-action')).toBeNull();
  });

  it('withdrawal: a Company Admin withdraws the current acceptance through the existing route; the step re-opens', async () => {
    let withdrawn = false;
    const withdrawCalls: unknown[] = [];
    const entry = () => ({ consentRecordId: CONSENT, kind: 'provider', providerKey: SN, providerName: 'LinkedIn Sales Navigator', integrationName: 'x', version: 'synthetic-sn-1', status: withdrawn ? 'withdrawn' : 'current', acceptedAt: '2027-03-02T10:00:00.000Z', timezone: 'Europe/London', fingerprint: SHA, documentAvailable: true, withdrawn, withdrawnAt: withdrawn ? '2027-03-03T10:00:00.000Z' : null });
    serve({
      'GET /api/salesnav/setup': json(200, noticeOkSetup),
      'GET /api/integration-governance/agreements': () => json(200, agreementsBody(agreement(), decision(withdrawn ? 'withdrawn' : 'current'))),
      'GET /api/integration-governance/history': () => json(200, historyBody([entry()])),
      'POST /api/integration-governance/withdraw': (_u: string, init: { body: string }) => { withdrawCalls.push(JSON.parse(init.body)); withdrawn = true; return json(200, { outcome: 'withdrawn' }); },
    });
    const confirm = jest.spyOn(window, 'confirm').mockReturnValue(true);
    render(<SalesNavOnboardingChecklist companyId={COMPANY} isCompanyAdmin probe={async () => paired} />);
    await waitFor(() => expect(status('agreement_accepted')).toBe('complete'));
    const w = await screen.findByTestId(`sn-agreement-withdraw-${CONSENT}`);
    await act(async () => { fireEvent.click(w); });
    expect(withdrawCalls).toEqual([{ consentRecordId: CONSENT }]);
    await waitFor(() => expect(status('agreement_accepted')).toBe('action_needed'));
    expect(within(step('agreement_accepted')).getByText(/withdrew/i)).toBeInTheDocument();
    confirm.mockRestore();
  });

  it('an accepted agreement with the LinkedIn notice still a draft is not complete (both are needed)', async () => {
    serve({
      'GET /api/salesnav/setup': json(200, stopSetup),
      'GET /api/integration-governance/agreements': json(200, agreementsBody(agreement(), decision('current'))),
      'GET /api/integration-governance/history': json(200, historyBody()),
    });
    render(<SalesNavOnboardingChecklist companyId={COMPANY} isCompanyAdmin probe={async () => paired} />);
    await waitFor(() => expect(status('agreement_presented')).toBe('complete'));
    expect(status('agreement_accepted')).toBe('unavailable');
    expect(within(step('agreement_accepted')).getByText(/accepted version synthetic-sn-1/)).toBeInTheDocument();
    expect(within(step('agreement_accepted')).getByText(/LinkedIn notice is a draft/)).toBeInTheDocument();
  });

  it('CONTROL: every mandatory signal green -> submission step open', async () => {
    const CLEARED = {
      providerAuthorisation: { extension: true, playwright: false },
      customerAgreement: { notice: { wordingStatus: 'final', accepted: true }, providerAgreement: 'approved' },
      engines: { chrome: { status: 'decided_at_submission', reasons: [] }, playwright: { status: 'unavailable', reasons: ['browser_login_disabled'] } },
    };
    serve({
      'GET /api/salesnav/setup': json(200, { ...stopSetup, ack: { ...stopSetup.ack, status: 'final' }, acked: true, bound: true, gate: { allowed: true, reason: 'cleared' }, readiness: CLEARED }),
      'GET /api/integration-governance/agreements': json(200, agreementsBody(agreement(), decision('current'))),
      'GET /api/integration-governance/history': json(200, historyBody()),
    });
    const onSubmissionChange = jest.fn();
    render(<SalesNavOnboardingChecklist companyId={COMPANY} isCompanyAdmin probe={async () => paired} onSubmissionChange={onSubmissionChange}
      accountSignal={{ association: { state: 'associated', accountLabel: null }, subscription: { state: 'verified', verifiedAt: '2027-03-02T10:00:00.000Z' } }} />);
    await waitFor(() => expect(status('submission')).toBe('complete'));
    expect(onSubmissionChange).toHaveBeenLastCalledWith(true);
  });
});
