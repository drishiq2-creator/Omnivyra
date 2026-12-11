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
 * in the SERVER's exact order (executionGovernance.ts:62-71 -> gate.ts salesNavRouteGate): legal switch of the RUN's
 * engine -> tenant flags -> LinkedIn notice / acknowledgement -> TPIG agreement -> account gate. The run's engine is
 * the extraction view's execution.engine (the view carries no transport); when it is unknown and EITHER engine's
 * switch is off, the cause is ambiguous and the words fail toward the authorisation cause (G 1-2).
 * Synthetic data only. Every new message has a control.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import SalesNavRunMonitor from '../../../components/prospects/salesnav/run/SalesNavRunMonitor';
import { buildMonitorModel } from '../../../components/prospects/salesnav/run/runMonitorModel';

const RUN = { status: 'queued', code: null, pagesRead: 0, leadsRead: 0, added: 0, updated: 0, heldForReview: 0, skippedAlreadyHave: 0, dropped: 0, notReadOverCap: 0 };
const closed = { ...RUN, status: 'refused', code: 'gate_closed', pagesRead: 1, execution: { state: 'refused', message: 'x', engine: 'extension' } };
const closedNoEngine = { ...RUN, status: 'refused', code: 'gate_closed', pagesRead: 1 };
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
  it('CONTROL: an unreadable / absent agreement signal claims nothing specific (generic words, never "withdrawn")', () => {
    for (const agreement of ['unreadable', undefined, null]) {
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

describe('G 1-1: the cause follows the server order exactly (legal -> tenant flags -> notice -> agreement -> account)', () => {
  const AGREEMENT_NOT_IN_FORCE = 'Sales Navigator customer agreement is not in force for your company';
  const FLAG_OFF = 'not switched on for your company';
  // P2 (CT D1 2026-12-11) NAMED COPY CHANGE: was 'LinkedIn notice'. The gate's message (integration
  // notice_not_accepted) is the only one that says "at its current version" - the TPIG agreement messages do not.
  const NOTICE = 'has not accepted the Sales Navigator agreement at its current version';
  it.each(['pending', 'not_evaluated', 'draft_agreement'])('agreement %s + subscription_unverified -> the AGREEMENT message (it closes first)', (agreement) => {
    const m = buildMonitorModel(closed, { agreement, providerAuthorisation: AUTHORISED, integration: 'enabled', accountRefusal: 'subscription_unverified' });
    expect(m.detail).toContain(AGREEMENT_NOT_IN_FORCE);
    expect(m.detail).not.toContain('could not verify an active Sales Navigator subscription');
  });
  it('tenant flag off + withdrawn -> the FLAG message (flags close before TPIG)', () => {
    const m = buildMonitorModel(closed, { agreement: 'withdrawn', providerAuthorisation: AUTHORISED, integration: 'not_enabled' });
    expect(m.detail).toContain(FLAG_OFF);
    expect(m.detail).not.toContain('withdrew');
  });
  it('notice not accepted + withdrawn -> the NOTICE message (the acknowledgement closes before TPIG)', () => {
    const m = buildMonitorModel(closed, { agreement: 'withdrawn', providerAuthorisation: AUTHORISED, integration: 'notice_not_accepted' });
    expect(m.detail).toContain(NOTICE);
    expect(m.detail).not.toContain('withdrew');
  });
  it('legal switch off + tenant flag off -> the AUTHORISATION message (the legal switch is first)', () => {
    const m = buildMonitorModel(closed, { agreement: 'withdrawn', providerAuthorisation: NOT_AUTHORISED, integration: 'not_enabled' });
    expect(m.detail).toContain(AUTH_STOP);
  });
  it('CONTROL: integration enabled + agreement accepted -> the account cause', () => {
    const m = buildMonitorModel(closed, { agreement: 'accepted', providerAuthorisation: AUTHORISED, integration: 'enabled', accountRefusal: 'member_departed' });
    expect(m.detail).toContain('membership of this company in Omnivyra has ended');
  });
  it('CONTROL: an unreadable integration signal names no flag/notice cause and falls through to the next decided one', () => {
    const m = buildMonitorModel(closed, { agreement: 'withdrawn', providerAuthorisation: AUTHORISED, integration: 'unreadable' });
    expect(m.detail).not.toContain(FLAG_OFF);
    expect(m.detail).toContain('withdrew');
  });
});

describe("G 1-2: the legal switch is per ENGINE (the run's execution.engine)", () => {
  const extOnly = { extension: true, playwright: false };
  it('an extension run with the extension switch ON is not told "authorisation not in force" (the other engine is irrelevant)', () => {
    const m = buildMonitorModel(closed, { agreement: 'withdrawn', providerAuthorisation: extOnly });
    expect(m.detail).not.toContain(AUTH_STOP);
    expect(m.detail).toContain('withdrew');
  });
  it('a cloud_browser run with the managed-browser switch OFF -> the AUTHORISATION message', () => {
    const run = { ...closed, execution: { state: 'refused', message: 'x', engine: 'cloud_browser' } };
    expect(buildMonitorModel(run, { agreement: 'withdrawn', providerAuthorisation: extOnly }).detail).toContain(AUTH_STOP);
  });
  it('engine UNKNOWN and either switch off -> ambiguous -> fails toward the AUTHORISATION message', () => {
    expect(buildMonitorModel(closedNoEngine, { agreement: 'withdrawn', providerAuthorisation: extOnly }).detail).toContain(AUTH_STOP);
  });
  it('CONTROL: engine unknown and BOTH switches on -> no authorisation message', () => {
    const m = buildMonitorModel(closedNoEngine, { agreement: 'withdrawn', providerAuthorisation: { extension: true, playwright: true } });
    expect(m.detail).not.toContain(AUTH_STOP);
    expect(m.detail).toContain('withdrew');
  });
});
