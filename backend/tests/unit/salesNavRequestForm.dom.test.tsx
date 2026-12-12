/**
 * @jest-environment jsdom
 *
 * Round 32, package C (owner brief section 6): the saved-list REQUEST form and the RUN MONITOR.
 *   C1  the link (THE contract allowlist; the owner's /sales/lists/people/<id>?sortCriteria=..&sortOrder=.. shape),
 *       the account, the methods (information, never a choice), the remaining allowance, the quantity, a confirmation
 *       step, clear validation errors;
 *   C2  every closed gate keeps submit DISABLED and says why, what is next and who acts; absent eligibility is closed;
 *   C3  accepted is never success; waiting / running / counts / remaining allowance / every end state with reasons.
 * Synthetic data only. Every refusal has a control.
 */
import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { closedEligibility, OPEN_ELIGIBILITY } from '../helpers/salesNavEligibilityFixture';
import SalesNavRequestForm, { validateListUrl } from '../../../components/prospects/salesnav/request/SalesNavRequestForm';
import { ALLOWANCE_REFUSAL_TEXT, BLOCKER_TEXT, OWNER_LABEL } from '../../../components/prospects/salesnav/request/requestReadinessText';
import SalesNavRunMonitor from '../../../components/prospects/salesnav/run/SalesNavRunMonitor';
import { buildMonitorModel, PHASE_TITLE } from '../../../components/prospects/salesnav/run/runMonitorModel';
import { REQUEST_BLOCKERS } from '../../services/salesNav/accountEligibility';

const REF_SHAPE = 'https://www.linkedin.com/sales/lists/people/9000000000000000001?sortCriteria=CREATED_TIME&sortOrder=DESCENDING';

function renderForm(eligibility: unknown, over: Partial<React.ComponentProps<typeof SalesNavRequestForm>> = {}) {
  const onSubmit = jest.fn();
  const onCheckAgain = jest.fn();
  render(<SalesNavRequestForm eligibility={eligibility as never} starting={false} onSubmit={onSubmit} onCheckAgain={onCheckAgain} checking={false} {...over} />);
  return { onSubmit, onCheckAgain };
}
const typeUrl = (v: string) => fireEvent.change(screen.getByLabelText('Sales Navigator list or search link'), { target: { value: v } });

describe('C1: the request', () => {
  it('the owner reference SHAPE is recognised as a saved lead list (by the contract parser, not a hard-coded URL)', () => {
    renderForm(OPEN_ELIGIBILITY);
    typeUrl(REF_SHAPE);
    expect(screen.getByTestId('url-check')).toHaveTextContent('Recognised: Sales Navigator saved lead list.');
    expect(validateListUrl(REF_SHAPE)).toEqual({ ok: true, kind: 'lead_list' });
    expect(screen.getByRole('button', { name: 'Extract' })).toBeEnabled();
  });
  it.each([
    ['https://x', 'not on linkedin.com'],
    ['http://www.linkedin.com/sales/lists/people/1', 'must start with https://'],
    ['https://www.linkedin.com/in/someone', 'not a Sales Navigator one'],
    ['https://www.linkedin.com/sales/lists/company/1', 'Account lists and other pages are not supported'],
    ['not a link', 'Paste the full link'],
  ])('a bad link (%s) is a clear validation error and keeps submit disabled', (v, text) => {
    renderForm(OPEN_ELIGIBILITY);
    typeUrl(v);
    expect(screen.getByRole('alert')).toHaveTextContent(text);
    expect(screen.getByRole('button', { name: 'Extract' })).toBeDisabled();
    // integration 2026-12-04: the exact unmet prerequisites are listed next to the button
    expect(screen.getByTestId('submit-disabled-reason')).toHaveTextContent('Submit is unavailable until');
    expect(screen.getByTestId('submit-unmet')).toHaveTextContent('Paste a Sales Navigator saved lead list, saved search or people search link.');
  });
  it('shows the eligible account, the remaining allowance, the quantity rule and the methods as INFORMATION only', () => {
    renderForm(OPEN_ELIGIBILITY);
    expect(screen.getByTestId('request-account')).toHaveTextContent('Your connected account (eligible)');
    expect(screen.getByTestId('request-allowance')).toHaveTextContent('140 of 150 leads');
    expect(screen.getByTestId('request-quantity')).toHaveTextContent('Choosing a smaller number is not available yet.');
    const methods = within(screen.getByTestId('request-methods')).getAllByRole('listitem').map((li) => li.textContent);
    expect(methods).toEqual(['Chrome extension: ready', 'Omnivyra managed browser: unavailable']);
    const form = screen.getByTestId('request-form');
    expect(within(form).queryAllByRole('checkbox')).toHaveLength(0);
    expect(within(form).queryAllByRole('radio')).toHaveLength(0);
    expect(within(form).queryAllByRole('combobox')).toHaveLength(0);
    expect(form.textContent).not.toMatch(/transport|playwright|rpa/i);
  });
  it('confirmation is a SECOND step: Extract only opens the review; Confirm submits the trimmed link once', () => {
    const { onSubmit } = renderForm(OPEN_ELIGIBILITY);
    typeUrl(`  ${REF_SHAPE}  `);
    fireEvent.click(screen.getByRole('button', { name: 'Extract' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId('request-review')).toHaveTextContent('it does not mean any lead was imported');
    expect(screen.getByTestId('request-review')).toHaveTextContent('up to 140 leads today');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm extraction' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(REF_SHAPE);
  });
  it('control: Back leaves the review without submitting', () => {
    const { onSubmit } = renderForm(OPEN_ELIGIBILITY);
    typeUrl(REF_SHAPE);
    fireEvent.click(screen.getByRole('button', { name: 'Extract' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Extract' })).toBeEnabled();
  });
});

describe('C2: a closed gate keeps submit disabled and says exactly why, what is next and who acts', () => {
  it.each(REQUEST_BLOCKERS.map((b) => [b]))('%s', (code) => {
    const { onSubmit } = renderForm(closedEligibility([code]));
    typeUrl(REF_SHAPE);
    const extract = screen.getByRole('button', { name: 'Extract' });
    expect(extract).toBeDisabled();
    fireEvent.click(extract);
    expect(onSubmit).not.toHaveBeenCalled();
    const t = BLOCKER_TEXT[code as keyof typeof BLOCKER_TEXT];
    expect(screen.getByTestId('submit-disabled-reason')).toHaveTextContent('Submit is unavailable until: 1 prerequisite is met.');
    expect(within(screen.getByTestId('submit-unmet')).getAllByRole('listitem').map((li) => li.textContent)).toEqual([t.why]);
    const item = screen.getByTestId('submit-blockers').querySelector(`[data-blocker="${code}"]`)!;
    expect(item).toHaveTextContent(t.why);
    expect(item).toHaveTextContent(`Next: ${t.next}`);
    expect(item).toHaveTextContent(`Who acts: ${OWNER_LABEL[t.owner]}`);
  });
  it('the readiness states read as named: provider authorisation pending, agreement pending, subscription unverified...', () => {
    renderForm(closedEligibility(['subscription_unverified', 'agreement_pending', 'provider_authorisation_pending'], {
      states: ['chrome_unavailable', 'managed_browser_unavailable', 'provider_authorisation_pending', 'agreement_pending', 'subscription_unverified'],
    }));
    const items = within(screen.getByTestId('submit-blockers')).getAllByRole('listitem');
    expect(items.map((i) => i.getAttribute('data-blocker'))).toEqual(['subscription_unverified', 'agreement_pending', 'provider_authorisation_pending']);
    expect(screen.getByTestId('request-methods')).toHaveTextContent('Chrome extension: unavailable');
  });
  it('NO eligibility from the server (older server / failed read) is CLOSED, never open', () => {
    renderForm(undefined);
    typeUrl(REF_SHAPE);
    expect(screen.getByRole('button', { name: 'Extract' })).toBeDisabled();
    expect(screen.getByTestId('submit-blockers')).toHaveTextContent("We couldn't check whether your account can submit a list right now.");
    expect(screen.getByTestId('request-allowance')).toHaveTextContent('Temporarily unavailable');
  });
  it('an inconsistent answer (canSubmit true WITH a blocker) is still closed (both must agree)', () => {
    renderForm({ ...OPEN_ELIGIBILITY, readiness: { ...OPEN_ELIGIBILITY.readiness, blockers: ['subscription_unverified'], canSubmit: true } });
    typeUrl(REF_SHAPE);
    expect(screen.getByRole('button', { name: 'Extract' })).toBeDisabled();
  });
  it('"Check again" asks the server again', () => {
    const { onCheckAgain } = renderForm(closedEligibility(['no_execution_engine']));
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(onCheckAgain).toHaveBeenCalledTimes(1);
  });
  it('control: every gate open -> no blocker list, Extract enabled once the link is valid', () => {
    renderForm(OPEN_ELIGIBILITY);
    expect(screen.queryByTestId('submit-blockers')).toBeNull();
    expect(screen.getByRole('button', { name: 'Extract' })).toBeDisabled();       // no link yet
    typeUrl(REF_SHAPE);
    expect(screen.getByRole('button', { name: 'Extract' })).toBeEnabled();
    expect(screen.queryByTestId('submit-disabled-reason')).toBeNull();
  });
});

const RUN = { status: 'queued', code: null, pagesRead: 0, leadsRead: 0, added: 0, updated: 0, heldForReview: 0, skippedAlreadyHave: 0, dropped: 0, notReadOverCap: 0 };
const renderRun = (run: Record<string, unknown>, allowance: { dailyLimit: number; remaining: number } | null = { dailyLimit: 150, remaining: 90 }) => {
  const onResume = jest.fn(); const onCancel = jest.fn();
  render(<SalesNavRunMonitor run={{ ...RUN, ...run } as never} allowance={allowance} onResume={onResume} onCancel={onCancel} />);
  return { onResume, onCancel };
};

describe('C3: progress and results', () => {
  it('ACCEPTED is not success: "nothing has been read yet", zero counts, Cancel offered', () => {
    renderRun({ execution: { state: 'starting', message: 'Starting…' } });
    expect(screen.getByTestId('run-phase')).toHaveTextContent('Request accepted - nothing has been read yet');
    expect(screen.getByTestId('run-message')).toHaveTextContent('Nothing has been read or imported yet.');
    expect(screen.queryByText(/Completed/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });
  it('a running run that has not read a page yet is still "accepted"; control: after a page it is "Running"', () => {
    expect(buildMonitorModel({ ...RUN, status: 'running' }).phase).toBe('accepted');
    expect(buildMonitorModel({ ...RUN, status: 'running', pagesRead: 1, leadsRead: 25 }).phase).toBe('running');
  });
  it('waiting for an eligible execution shows the Control Tower\'s words', () => {
    renderRun({ execution: { state: 'needs_action', message: 'Needs your action: sign in the extension.' } });
    expect(screen.getByTestId('run-phase')).toHaveTextContent(PHASE_TITLE.waiting);
    expect(screen.getByTestId('run-message')).toHaveTextContent('Needs your action: sign in the extension.');
  });
  it('the counts: processed, accepted into PI, duplicates, held, rejected, not read, and the remaining allowance', () => {
    renderRun({ status: 'running', pagesRead: 2, leadsRead: 50, added: 30, updated: 5, skippedAlreadyHave: 10, heldForReview: 2, dropped: 3, notReadOverCap: 0 });
    const counts = screen.getByTestId('run-counts');
    const value = (k: string) => counts.querySelector(`[data-count="${k}"] dd`)!.textContent;
    expect(value('processed')).toBe('50');
    expect(value('accepted')).toBe('35');
    expect(value('duplicates')).toBe('10');
    expect(value('held')).toBe('2');
    expect(value('rejected')).toBe('3');
    expect(value('remaining_allowance')).toBe('90 of 150');
  });
  it('an unreadable allowance says "Unknown", never a number', () => {
    renderRun({ status: 'running', pagesRead: 1 }, null);
    const dd = screen.getByTestId('run-counts').querySelector('[data-count="remaining_allowance"] dd')!;
    expect(dd).toHaveTextContent("Unknown (couldn't check)");
    expect(dd.textContent).not.toMatch(/\d/);
  });
  it.each([
    [{ status: 'completed' }, 'completed', 'Done - the whole list was read.'],
    [{ status: 'cancelled' }, 'cancelled', 'Cancelled.'],
    [{ status: 'refused', code: 'member_mismatch' }, 'blocked', 'different LinkedIn account'],
    [{ status: 'rate_limited' }, 'blocked', 'slow down'],
    [{ status: 'failed', code: 'transport_error' }, 'failed', 'something went wrong'],
    [{ status: 'unknown', code: 'response_lost' }, 'outcome_unknown', 'could not confirm a page was read'],
    [{ status: 'paused_daily_cap' }, 'paused', 'after midnight (UTC)'],
    [{ status: 'auth_expired', reconciliationRequired: true }, 'needs_review', 'needs a review in Omnivyra'],
  ] as Array<[Record<string, unknown>, string, string]>)('%o -> %s with its reason', (run, phase, text) => {
    renderRun({ pagesRead: 1, ...run });
    expect(screen.getByTestId('run-monitor')).toHaveAttribute('data-phase', phase);
    expect(screen.getByTestId('run-phase')).toHaveTextContent(PHASE_TITLE[phase as keyof typeof PHASE_TITLE]);
    expect(screen.getByTestId('run-message')).toHaveTextContent(text);
  });
  it('a final run offers neither Resume nor Cancel; a resumable pause offers both; reconciliation offers no Resume', () => {
    const final = buildMonitorModel({ ...RUN, status: 'completed' });
    expect(final).toMatchObject({ final: true, canResume: false, canCancel: false });
    expect(buildMonitorModel({ ...RUN, status: 'paused_engine_unavailable' })).toMatchObject({ canResume: true, canCancel: true });
    expect(buildMonitorModel({ ...RUN, status: 'auth_expired', reconciliationRequired: true })).toMatchObject({ canResume: false, canCancel: true });
  });
});

describe('I-1 (G): a malformed readiness never crashes and is never open', () => {
  it.each([
    ['no blockers array', { ...OPEN_ELIGIBILITY, readiness: { canSubmit: true, states: [] } }],
    ['blockers not an array', { ...OPEN_ELIGIBILITY, readiness: { ...OPEN_ELIGIBILITY.readiness, blockers: 'none' } }],
    ['no account object', { ...OPEN_ELIGIBILITY, readiness: { ...OPEN_ELIGIBILITY.readiness, account: undefined } }],
    ['readiness null', { ...OPEN_ELIGIBILITY, readiness: null }],
  ])('%s -> "Couldn\'t check", submit closed', (_l, elig) => {
    renderForm(elig);
    typeUrl(REF_SHAPE);
    expect(screen.getByRole('button', { name: 'Extract' })).toBeDisabled();
    expect(screen.getByTestId('submit-blockers')).toHaveTextContent("We couldn't check whether your account can submit a list right now.");
    expect(screen.getByTestId('request-account')).toHaveTextContent("Couldn't check");
  });
});

describe('L-1 (G): a run closed by the ACCOUNT gate says the account cause, keyed on the reason', () => {
  const closed = { ...RUN, status: 'refused', code: 'gate_closed', pagesRead: 1 };
  it.each([
    ['subscription_unverified', 'could not verify an active Sales Navigator subscription'],
    ['subscription_expired', 'could not verify an active Sales Navigator subscription'],
    ['member_not_owned', 'no longer connected to your Omnivyra account'],
    ['identity_mismatch', 'no longer connected to your Omnivyra account'],
    ['member_departed', 'membership of this company in Omnivyra has ended'],
    ['company_inactive', 'membership of this company in Omnivyra has ended'],
    ['free_linkedin_account', 'not eligible for Sales Navigator extraction'],
  ])('%s -> its own message, never "not enabled for your company"', (reason, text) => {
    const m = buildMonitorModel(closed, { accountRefusal: reason });
    expect(m.phase).toBe('blocked');
    expect(m.detail).toContain(text);
    expect(m.detail).not.toContain('not enabled for your company');
  });
  it('CONTROL: gate_closed with no known account cause does not blame the company switch either', () => {
    const m = buildMonitorModel(closed);
    expect(m.detail).toContain('a required check closed');
    expect(m.detail).not.toContain('not enabled for your company');
  });
  it('the monitor renders the account message it is given', () => {
    render(<SalesNavRunMonitor run={closed as never} allowance={null} accountRefusal="member_not_owned" onResume={jest.fn()} onCancel={jest.fn()} />);
    expect(screen.getByTestId('run-message')).toHaveTextContent('no longer connected to your Omnivyra account');
  });
});

describe('owner 2026-12-04: the link carries only known parameters (the shared parser)', () => {
  it('an unknown parameter is a clear validation error naming it; submit stays closed', () => {
    renderForm(OPEN_ELIGIBILITY);
    typeUrl(`${REF_SHAPE}&utm_source=mail`);
    expect(screen.getByRole('alert')).toHaveTextContent('utm_source');
    expect(screen.getByRole('alert')).toHaveTextContent('sortCriteria');
    expect(screen.getByRole('button', { name: 'Extract' })).toBeDisabled();
  });
  it('CONTROL: the reference shape (sortCriteria + sortOrder) is accepted', () => {
    renderForm(OPEN_ELIGIBILITY);
    typeUrl(REF_SHAPE);
    expect(screen.getByRole('button', { name: 'Extract' })).toBeEnabled();
  });
});

describe('integration 2026-12-04: the URL field is always usable; submit is disabled with the EXACT unmet list; C\'s allowance', () => {
  const OWNER_REFERENCE = 'https://www.linkedin.com/sales/lists/people/7534247697860702208?sortCriteria=CREATED_TIME&sortOrder=DESCENDING';
  const LEGAL = "Omnivyra's legal and provider review is pending (test words).";
  const unmet = () => within(screen.getByTestId('submit-unmet')).getAllByRole('listitem').map((li) => li.textContent);

  it("the owner's reference URL shows as an accepted saved lead list as soon as it is pasted", () => {
    expect(validateListUrl(OWNER_REFERENCE)).toEqual({ ok: true, kind: 'lead_list' });
    renderForm(closedEligibility(['provider_authorisation_pending']));
    typeUrl(OWNER_REFERENCE);
    expect(screen.getByTestId('url-check')).toHaveTextContent('Recognised: Sales Navigator saved lead list.');
    expect(screen.getByTestId('url-check')).not.toHaveAttribute('role', 'alert');
  });
  it('a page hard stop (the legal stop) keeps Extract DISABLED even when the server says canSubmit, names it FIRST, and never submits', () => {
    const { onSubmit } = renderForm(OPEN_ELIGIBILITY, { hardStops: [LEGAL] });
    typeUrl(OWNER_REFERENCE);
    const extract = screen.getByTestId('request-submit');
    expect(extract).toBeDisabled();
    fireEvent.click(extract);
    expect(screen.queryByTestId('request-review')).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(unmet()).toEqual([LEGAL]);
  });
  it('CONTROL: no hard stop, gates open, valid link -> Extract enabled and no unmet list', () => {
    renderForm(OPEN_ELIGIBILITY, { hardStops: [] });
    typeUrl(OWNER_REFERENCE);
    expect(screen.getByTestId('request-submit')).toBeEnabled();
    expect(screen.queryByTestId('submit-unmet')).toBeNull();
  });
  it('EVERY unmet prerequisite is listed (hard stops, then each server blocker, then the link) - not only the first', () => {
    renderForm(closedEligibility(['subscription_unverified', 'agreement_pending', 'provider_authorisation_pending']), { hardStops: [LEGAL] });
    expect(unmet()).toEqual([LEGAL, BLOCKER_TEXT.subscription_unverified.why, BLOCKER_TEXT.agreement_pending.why,
      BLOCKER_TEXT.provider_authorisation_pending.why, 'Paste a Sales Navigator saved lead list, saved search or people search link.']);
    expect(screen.getByTestId('submit-disabled-reason')).toHaveTextContent('Submit is unavailable until: 5 prerequisites are met.');
  });
  // walk gap 6 (CT 2026-12-12, NAMED copy + owner change): the seat is attested by the Company Admin (060 Team seats)
  it("subscription_unverified tells the customer to ask their Company Admin to attest the seat", () => {
    expect(BLOCKER_TEXT.subscription_unverified.next).toBe('Ask your Company Admin to attest your Sales Navigator seat (Team seats), then press "Check again".');
    expect(BLOCKER_TEXT.subscription_unverified.owner).toBe('company_admin');
  });
  it("subscription_expired tells the customer to ask their Company Admin to renew the attestation", () => {
    expect(BLOCKER_TEXT.subscription_expired.next).toBe('Ask your Company Admin to renew the Sales Navigator seat attestation for the connected account (Team seats), then press "Check again".');
    expect(BLOCKER_TEXT.subscription_expired.owner).toBe('company_admin');
  });
  it('no seat text names an Omnivyra Super Admin as the one who records the seat (entitlement stays Omnivyra\'s)', () => {
    for (const t of [BLOCKER_TEXT.subscription_unverified, BLOCKER_TEXT.subscription_expired, ALLOWANCE_REFUSAL_TEXT.not_eligible, ALLOWANCE_REFUSAL_TEXT.eligibility_expired]) {
      expect(`${t.why} ${t.next}`).not.toMatch(/Super Admin/);
    }
    expect(ALLOWANCE_REFUSAL_TEXT.company_not_entitled.owner).toBe('omnivyra');                              // CONTROL
  });
  it("C's allowance: this account's figure and the company's aggregate (never a default 150)", () => {
    renderForm({ ...OPEN_ELIGIBILITY, allowance: { dailyLimit: 120, usedToday: 20, remaining: 5, companyCap: 50, companyRemaining: 5, refusal: null } });
    expect(screen.getByTestId('request-allowance')).toHaveTextContent('5 of 120 leads left for this account (company: 5 of 50 left)');
  });
  it.each([
    ['not_eligible', 'No Sales Navigator seat is recorded', 'Ask your Company Admin to attest your Sales Navigator seat (Team seats).', 'Your company administrator'],
    ['company_not_entitled', 'no Sales Navigator entitlement', "Ask your Omnivyra Super Admin to set your company's Sales Navigator entitlement.", 'Omnivyra'],
    ['account_suspended', 'suspended this account', 'Ask your company administrator to resume it.', 'Your company administrator'],
    ['eligibility_expired', 'seat record for this account has expired', 'Ask your Company Admin to renew your Sales Navigator seat attestation (Team seats).', 'Your company administrator'],
    // owner brief §7 / coordinator 2026-12-08: the database's newest-row rule lapses an attestation the app still honours
    ['attestation_newer_acceptance_live', 'a newer acceptance of that agreement is also on record',
      'withdraw the current acceptance, accept the Sales Navigator agreement again and then record the seat attestation again', 'Your company administrator'],
  ])("C's refusal %s is shown instead of an allowance, with next step and who acts", (refusal, why, next, who) => {
    renderForm(closedEligibility(['allowance_refused'], {}) && { ...closedEligibility(['allowance_refused']), allowance: { dailyLimit: 0, usedToday: 0, remaining: 0, companyCap: 0, companyRemaining: 0, refusal } });
    const a = screen.getByTestId('request-allowance');
    expect(a).toHaveTextContent('0 today:');
    expect(a).toHaveTextContent(why);
    expect(a).toHaveTextContent(next);
    expect(a).toHaveTextContent(`Who acts: ${who}`);
    expect(a.querySelector('[data-allowance="granted"]')).toBeNull();
  });
  it('no connected account: the allowance says it is per account (not "couldn\'t check"); a failed read says couldn\'t check', () => {
    renderForm({ ...closedEligibility(['account_not_connected']), allowance: null, signals: { ...OPEN_ELIGIBILITY.signals, providerIdentity: 'unbound' } });
    expect(screen.getByTestId('request-allowance').querySelector('[data-allowance="no_account"]')).not.toBeNull();
  });
  it('CONTROL: a bound account whose allowance read failed shows "Couldn\'t check"', () => {
    renderForm({ ...closedEligibility(['allowance_unreadable']), allowance: null });
    const a = screen.getByTestId('request-allowance');
    expect(a.querySelector('[data-allowance="unreadable"]')).toHaveTextContent('Temporarily unavailable');
    expect(a.textContent).not.toMatch(/\d/);
  });
});

describe('UAT-22 / owner 2026-12-06: allowance never "Unknown"; no repeated prerequisite lists', () => {
  it('a BOUND account that is NOT eligible (no allowance from the server) says why, never "Unknown" or "could not check"', () => {
    renderForm({ ...closedEligibility(['account_not_connected'], { account: { eligible: false, refusal: 'account_not_connected' } }), allowance: null });
    const a = screen.getByTestId('request-allowance');
    expect(a.querySelector('[data-allowance="no_account"]')).not.toBeNull();
    expect(a.textContent).not.toMatch(/unknown|couldn.t check/i);
  });
  it('no state anywhere in the allowance cell says "Unknown"', () => {
    renderForm(undefined);
    expect(screen.getByTestId('request-allowance').textContent).not.toMatch(/unknown/i);
  });
  it('readinessShownAbove: the blockers are NOT repeated (no "Before you can submit" box, no per-blocker bullets); one pointer to Readiness instead', () => {
    renderForm({ ...closedEligibility(['subscription_unverified', 'agreement_pending']) }, { readinessShownAbove: true, hardStops: ['Every Sales Navigator prerequisite listed under Readiness above must be met (see Sales Navigator settings).'] });
    expect(screen.queryByTestId('submit-blockers')).toBeNull();
    const unmet = within(screen.getByTestId('submit-unmet')).getAllByRole('listitem').map((li) => li.textContent);
    expect(unmet).toEqual([
      'Every Sales Navigator prerequisite listed under Readiness above must be met (see Sales Navigator settings).',
      'Paste a Sales Navigator saved lead list, saved search or people search link.',
    ]);
  });
  it('CONTROL: without readinessShownAbove the blockers box and bullets are still shown', () => {
    renderForm({ ...closedEligibility(['subscription_unverified', 'agreement_pending']) });
    expect(screen.getByTestId('submit-blockers')).not.toBeNull();
    expect(within(screen.getByTestId('submit-unmet')).getAllByRole('listitem').length).toBeGreaterThan(2);
  });
  it('readinessShownAbove but the readiness could NOT be read: the "could not check" box stays (nothing to point to)', () => {
    renderForm(undefined, { readinessShownAbove: true });
    expect(screen.getByTestId('submit-blockers')).toHaveTextContent("We couldn't check whether your account can submit a list right now.");
  });
});

describe('G F1: a READ FAILURE of the account is never rendered as absence ("no eligible account")', () => {
  it.each([
    ['providerIdentity unreadable', { signals: { ...OPEN_ELIGIBILITY.signals, providerIdentity: 'unreadable' } }, 'identity_unreadable'],
    ['identity_unreadable refusal', {}, 'identity_unreadable'],
    ['membership_unreadable refusal', {}, 'membership_unreadable'],
    ['subscription_unreadable refusal', {}, 'subscription_unreadable'],
  ])('%s -> "Temporarily unavailable", never "0 today: no eligible account"', (_n, over, refusal) => {
    renderForm({ ...closedEligibility([refusal as never], { account: { eligible: false, refusal } }), allowance: null, ...over });
    const a = screen.getByTestId('request-allowance');
    expect(a.querySelector('[data-allowance="unreadable"]')).not.toBeNull();
    expect(a.querySelector('[data-allowance="no_account"]')).toBeNull();
  });
  it('CONTROL: a definite absence (account_not_connected / unbound) still says "no eligible account"', () => {
    renderForm({ ...closedEligibility(['account_not_connected'], { account: { eligible: false, refusal: 'account_not_connected' } }), allowance: null,
      signals: { ...OPEN_ELIGIBILITY.signals, providerIdentity: 'unbound' } });
    expect(screen.getByTestId('request-allowance').querySelector('[data-allowance="no_account"]')).not.toBeNull();
  });
});
