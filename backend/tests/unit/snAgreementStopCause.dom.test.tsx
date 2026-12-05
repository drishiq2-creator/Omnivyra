/**
 * @jest-environment jsdom
 *
 * SN agreement gaps (Agent A, 2026-12-05) - GAP A-1: a run the execution governance closed (refused / gate_closed)
 * because the company WITHDREW its Sales Navigator customer agreement, because a NEW material version was not yet
 * accepted, or because Omnivyra's provider authorisation is not in force, said only the generic "a required check
 * closed". The account causes already had their own words (G L-1); the agreement and authorisation causes did not, so
 * the customer was not told WHAT closed or WHO acts.
 *
 * The run row records only gate_closed; the cause is the LIVE signal from GET /setup (setup.eligibility.signals), read
 * in the SERVER's order (executionGovernance: provider gate -> TPIG agreement -> account gate). Synthetic data only.
 * Every new message has a control.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import SalesNavRunMonitor from '../../../components/prospects/salesnav/run/SalesNavRunMonitor';
import { buildMonitorModel } from '../../../components/prospects/salesnav/run/runMonitorModel';

const RUN = { status: 'queued', code: null, pagesRead: 0, leadsRead: 0, added: 0, updated: 0, heldForReview: 0, skippedAlreadyHave: 0, dropped: 0, notReadOverCap: 0 };
const closed = { ...RUN, status: 'refused', code: 'gate_closed', pagesRead: 1 };
const AUTHORISED = { extension: true, playwright: false };
const NOT_AUTHORISED = { extension: false, playwright: false };
/** The specific authorisation words (the generic text also mentions "Omnivyra's authorisation", so never assert on that). */
const AUTH_STOP = 'authorisation for Sales Navigator extraction is not in force';

describe('A-1: a run closed because the customer agreement no longer covers it names that cause and who acts', () => {
  it('withdrawn -> says the acceptance was withdrawn and that a Company Admin must accept again', () => {
    const m = buildMonitorModel(closed, { agreement: 'withdrawn', providerAuthorisation: AUTHORISED });
    expect(m.phase).toBe('blocked');
    expect(m.detail).toContain('withdrew its acceptance of the Sales Navigator customer agreement');
    expect(m.detail).toContain('A Company Admin');
    expect(m.detail).not.toContain('a required check closed');
  });
  it('superseded -> says a new version is not yet accepted and that a Company Admin must review and accept it', () => {
    const m = buildMonitorModel(closed, { agreement: 'superseded', providerAuthorisation: AUTHORISED });
    expect(m.detail).toContain('new version of the Sales Navigator customer agreement');
    expect(m.detail).toContain('A Company Admin');
  });
  it('provider authorisation not in force -> Omnivyra acts, and the customer is told acceptance does not change it', () => {
    const m = buildMonitorModel(closed, { agreement: 'accepted', providerAuthorisation: NOT_AUTHORISED });
    expect(m.detail).toContain(AUTH_STOP);
    expect(m.detail).toContain('Who acts: Omnivyra');
    expect(m.detail).not.toContain('A Company Admin');
  });
  it('SERVER ORDER: authorisation is reported before the agreement, the agreement before the account', () => {
    expect(buildMonitorModel(closed, { agreement: 'withdrawn', providerAuthorisation: NOT_AUTHORISED, accountRefusal: 'subscription_unverified' }).detail)
      .toContain(AUTH_STOP);
    expect(buildMonitorModel(closed, { agreement: 'withdrawn', providerAuthorisation: AUTHORISED, accountRefusal: 'subscription_unverified' }).detail)
      .toContain('withdrew its acceptance');
  });
  it('CONTROL: accepted + authorised -> the account cause (G L-1) is still shown', () => {
    const m = buildMonitorModel(closed, { agreement: 'accepted', providerAuthorisation: AUTHORISED, accountRefusal: 'member_not_owned' });
    expect(m.detail).toContain('no longer connected to your Omnivyra account');
  });
  it('CONTROL: an unknown / unreadable agreement signal claims nothing specific (generic words, never "withdrawn")', () => {
    for (const agreement of ['unreadable', 'not_evaluated', 'pending', undefined, null]) {
      const m = buildMonitorModel(closed, { agreement: agreement as never, providerAuthorisation: AUTHORISED });
      expect(m.detail).toContain('a required check closed');
    }
  });
  it('CONTROL: an unreadable authorisation signal (absent) is not reported as "not in force"', () => {
    const m = buildMonitorModel(closed, { agreement: 'accepted' });
    expect(m.detail).not.toContain(AUTH_STOP);
    expect(m.detail).toContain('a required check closed');
  });
  it('CONTROL: only a refused/gate_closed run gets a cause; a running run never does', () => {
    const m = buildMonitorModel({ ...RUN, status: 'running', pagesRead: 1 }, { agreement: 'withdrawn', providerAuthorisation: NOT_AUTHORISED });
    expect(m.detail).not.toContain('withdrew');
    expect(m.detail).not.toContain(AUTH_STOP);
  });
  it('the monitor renders the agreement cause it is given', () => {
    render(<SalesNavRunMonitor run={closed as never} allowance={null} agreement="withdrawn" providerAuthorisation={AUTHORISED}
      onResume={jest.fn()} onCancel={jest.fn()} />);
    expect(screen.getByTestId('run-message')).toHaveTextContent('withdrew its acceptance of the Sales Navigator customer agreement');
  });
});
