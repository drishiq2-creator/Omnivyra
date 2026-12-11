/**
 * SN switch-on P2 (CT D1 2026-12-11) - the route gate's reasons are now tpig_agreement:<state> (the SN agreement), and
 * the retired ack_missing / ack_text_changed / ack_unreadable are gone. CT conditions:
 *   1. a REPO-SCAN pin: no production consumer still switches on the retired ack_* reasons;
 *   2. tpig_agreement:unreadable maps to "unreadable / try again" in EVERY consumer - never to "accept" - pinned per
 *      consumer; the customer-action states (required / withdrawn -> accept; superseded / text_changed /
 *      scope_not_accepted -> accept again) map to the customer action; anything else is Omnivyra's (never "accept").
 */
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { salesNavAgreementGateClass } from '../../services/salesNav/contract';
import { agreementAcceptanceFromGate, buildSalesNavReadiness } from '../../services/salesNav/readiness';
import { integrationFromGate } from '../../services/salesNav/accountEligibilityRead';
import { evaluateRequestReadiness } from '../../services/salesNav/accountEligibility';
import { BLOCKER_TEXT } from '../../../components/prospects/salesnav/request/requestReadinessText';
import { gateCategory } from '../../services/automationControlPlane/customerExecutionStatus';
import { isUnreadableGovernanceReason } from '../../services/automationControlPlane/executionGovernance';
import { gateMessage } from '../../../components/prospects/salesnav/SalesNavExtract';

const ROOT = path.resolve(__dirname, '../../..');
const UNREADABLE = 'tpig_agreement:unreadable';
const NOT_ACCEPTED = ['tpig_agreement:required', 'tpig_agreement:withdrawn'];
const CHANGED = ['tpig_agreement:superseded', 'tpig_agreement:text_changed', 'tpig_agreement:scope_not_accepted'];
const OMNIVYRA = ['tpig_agreement:tenant_unresolved', 'tpig_agreement:provider_unresolved', 'tpig_agreement:provider_mismatch',
  'tpig_agreement:agreement_unavailable', 'tpig_agreement:draft_agreement', 'tpig_agreement:not_evaluated', 'tpig_agreement:nonsense'];

describe('the shared classifier (contract.ts)', () => {
  it('classes every state; non-agreement reasons are null', () => {
    expect(salesNavAgreementGateClass(UNREADABLE)).toBe('unreadable');
    for (const r of NOT_ACCEPTED) expect(salesNavAgreementGateClass(r)).toBe('not_accepted');
    for (const r of CHANGED) expect(salesNavAgreementGateClass(r)).toBe('changed');
    for (const r of OMNIVYRA) expect(salesNavAgreementGateClass(r)).toBe('unavailable');
    for (const r of ['legal_not_cleared', 'notice_not_final', 'tenant_flag_off:x', '', null, undefined, 3]) {
      expect(salesNavAgreementGateClass(r as never)).toBeNull();
    }
  });
});

describe('every consumer: unreadable is "try again", never "accept"', () => {
  const LEGAL = { SALESNAV_EXTENSION_LEGAL_CLEARED: 'true', TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'salesnav' };
  const readinessReasons = (reason: string) => buildSalesNavReadiness(
    { extensionGate: { allowed: false, reason } },
    { env: LEGAL, providerAgreement: () => 'approved', rpaLoginDisabled: true },
  ).engines.chrome.reasons;

  it('readiness (salesNav/readiness.ts)', () => {
    expect(readinessReasons(UNREADABLE)).toContain('gate_not_checked');
    expect(readinessReasons(UNREADABLE)).not.toContain('notice_not_accepted');
    for (const r of [...NOT_ACCEPTED, ...CHANGED]) expect(readinessReasons(r)).toContain('notice_not_accepted');
    for (const r of OMNIVYRA) expect(readinessReasons(r)).not.toContain('notice_not_accepted');
    // G S3 (status collapse): a DECIDED Omnivyra-owned refusal is Omnivyra's - never "couldn't check"
    for (const r of OMNIVYRA) {
      expect(readinessReasons(r)).toContain('provider_agreement_unavailable');
      expect(readinessReasons(r)).not.toContain('gate_not_checked');
    }
  });
  it('G N-a / N-b: readiness acceptance - Omnivyra-owned -> unavailable (never "earlier steps"); no gate -> not_evaluated', () => {
    expect(agreementAcceptanceFromGate(null)).toBe('not_evaluated');                       // N-b: rpa /setup, no gate
    for (const r of OMNIVYRA) expect(agreementAcceptanceFromGate({ allowed: false, reason: r })).toBe('unavailable');
    expect(agreementAcceptanceFromGate({ allowed: false, reason: UNREADABLE })).toBe('unreadable');
    for (const r of [...NOT_ACCEPTED, ...CHANGED]) expect(agreementAcceptanceFromGate({ allowed: false, reason: r })).toBe('not_accepted');
    for (const r of ['legal_not_cleared', 'tenant_flag_off:salesnav_extraction', 'notice_not_final']) {
      expect(agreementAcceptanceFromGate({ allowed: false, reason: r })).toBe('not_evaluated');   // closed before step 4
    }
    expect(agreementAcceptanceFromGate({ allowed: true, reason: 'cleared' })).toBe('accepted');
  });
  it('account eligibility (salesNav/accountEligibilityRead.ts)', () => {
    expect(integrationFromGate({ allowed: false, reason: UNREADABLE })).toBe('unreadable');
    for (const r of [...NOT_ACCEPTED, ...CHANGED]) expect(integrationFromGate({ allowed: false, reason: r })).toBe('notice_not_accepted');
    for (const r of OMNIVYRA) expect(integrationFromGate({ allowed: false, reason: r })).not.toBe('notice_not_accepted');
    // G S3: never collapsed into 'unreadable' (which tells the customer "Check again" forever)
    for (const r of OMNIVYRA) expect(integrationFromGate({ allowed: false, reason: r })).toBe('agreement_unavailable');
  });
  it('G S3: the request readiness blocker for an Omnivyra-owned agreement refusal is Omnivyra\'s, never "Check again"', () => {
    const base = { omnivyraUser: 'present', companyMembership: 'active', linkedinOAuth: 'not_checked', providerIdentity: 'bound',
      subscription: { state: 'verified', mechanism: 'm', verifiedAt: null, expiresAt: null }, chromeSession: 'ready', managedBrowserSession: 'login_disabled',
      agreement: 'accepted', providerAuthorisation: { extension: true, playwright: false } };
    const r = evaluateRequestReadiness({ ...base, integration: 'agreement_unavailable' } as never, { dailyLimit: 150, usedToday: 0, remaining: 150 });
    expect(r.blockers).toContain('integration_agreement_unavailable');
    expect(r.blockers).not.toContain('integration_unreadable');
    const text = BLOCKER_TEXT.integration_agreement_unavailable;
    expect(text.owner).toBe('omnivyra');
    expect(`${text.why} ${text.next}`).not.toMatch(/check again|try again|accept/i);
  });
  it('customer execution status (automationControlPlane/customerExecutionStatus.ts)', () => {
    expect(gateCategory(UNREADABLE)).toBe('unreadable');
    for (const r of NOT_ACCEPTED) expect(gateCategory(r)).toBe('notice_not_accepted');
    for (const r of CHANGED) expect(gateCategory(r)).toBe('notice_changed');
    for (const r of OMNIVYRA) expect(gateCategory(r)).toBe('agreement_missing');
  });
  it('execution governance (automationControlPlane/executionGovernance.ts)', () => {
    expect(isUnreadableGovernanceReason(UNREADABLE)).toBe(true);
    for (const r of [...NOT_ACCEPTED, ...CHANGED, ...OMNIVYRA.filter((x) => !x.endsWith('unreadable'))]) {
      expect(isUnreadableGovernanceReason(r)).toBe(false);
    }
  });
  it('the extraction page (components/prospects/salesnav/SalesNavExtract.tsx)', () => {
    const unreadable = gateMessage(UNREADABLE);
    expect(unreadable).toMatch(/couldn't check/i);
    expect(unreadable).toMatch(/try again/i);
    expect(unreadable).not.toMatch(/accept/i);
    for (const r of NOT_ACCEPTED) expect(gateMessage(r)).toMatch(/accept the Sales Navigator agreement/i);
    for (const r of CHANGED) expect(gateMessage(r)).toMatch(/changed.*accept it again/i);
    for (const r of OMNIVYRA) expect(gateMessage(r)).not.toMatch(/accept/i);
    for (const r of [UNREADABLE, ...NOT_ACCEPTED, ...CHANGED]) expect(gateMessage(r)).not.toMatch(/LinkedIn notice/i);
  });
});

describe('REPO-SCAN: no production consumer switches on the retired ack_* gate reasons', () => {
  // G N2: EVERY tracked source file (git ls-files: fast, never node_modules / build output) - .ts/.tsx/.js/.jsx/.mjs/.cjs
  // anywhere in the repo (backend, components, pages, hooks, lib, utils, shared, scripts, ...) - minus tests and docs.
  const RETIRED = /\back_(missing|text_changed|unreadable)\b/;
  const rel = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((p) => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(p))
    .filter((p) => !/\.(test|spec)\.[cm]?[jt]sx?$/.test(p) && !/(^|\/)(tests|__tests__|docs|node_modules)\//.test(p));

  it('the scan sees the consumers it must, across the widened tree (control: the scenario exists)', () => {
    for (const must of ['backend/services/salesNav/readiness.ts', 'backend/services/salesNav/gate.ts',
      'components/prospects/salesnav/SalesNavExtract.tsx', 'backend/services/automationControlPlane/customerExecutionStatus.ts']) {
      expect(rel).toContain(must);
    }
    expect(rel.some((p) => p.startsWith('scripts/'))).toBe(true);
    expect(rel.some((p) => /\.(js|mjs|cjs)$/.test(p))).toBe(true);
  });
  it('G N1 CONTROL: the probe really matches a planted retired reason (and not a near-miss)', () => {
    expect(RETIRED.test("if (r === 'ack_missing') return x;")).toBe(true);
    expect(RETIRED.test('reason: "ack_text_changed"')).toBe(true);
    expect(RETIRED.test('`ack_unreadable`')).toBe(true);
    expect(RETIRED.test('track_missing ack_missings stack_unreadable')).toBe(false);
  });
  it('no production source file mentions ack_missing / ack_text_changed / ack_unreadable', () => {
    const hits = rel.filter((p) => RETIRED.test(fs.readFileSync(path.join(ROOT, p), 'utf8')));
    expect(hits).toEqual([]);
  });
});
