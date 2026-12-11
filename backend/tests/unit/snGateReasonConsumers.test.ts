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
import { buildSalesNavReadiness } from '../../services/salesNav/readiness';
import { integrationFromGate } from '../../services/salesNav/accountEligibilityRead';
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
    { extensionGate: { allowed: false, reason }, noticeWordingStatus: 'placeholder', noticeAccepted: null },
    { env: LEGAL, providerAgreement: () => 'approved', rpaLoginDisabled: true },
  ).engines.chrome.reasons;

  it('readiness (salesNav/readiness.ts)', () => {
    expect(readinessReasons(UNREADABLE)).toContain('gate_not_checked');
    expect(readinessReasons(UNREADABLE)).not.toContain('notice_not_accepted');
    for (const r of [...NOT_ACCEPTED, ...CHANGED]) expect(readinessReasons(r)).toContain('notice_not_accepted');
    for (const r of OMNIVYRA) expect(readinessReasons(r)).not.toContain('notice_not_accepted');
  });
  it('account eligibility (salesNav/accountEligibilityRead.ts)', () => {
    expect(integrationFromGate({ allowed: false, reason: UNREADABLE })).toBe('unreadable');
    for (const r of [...NOT_ACCEPTED, ...CHANGED]) expect(integrationFromGate({ allowed: false, reason: r })).toBe('notice_not_accepted');
    for (const r of OMNIVYRA) expect(integrationFromGate({ allowed: false, reason: r })).not.toBe('notice_not_accepted');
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
  // the TRACKED production sources (git ls-files: fast, and never node_modules / build output)
  const files = execFileSync('git', ['ls-files', '-z', '--', 'backend', 'components', 'pages', 'hooks', 'lib'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0').filter((p) => /\.(ts|tsx)$/.test(p) && !/\.test\.tsx?$/.test(p) && !/(^|\/)(tests|__tests__)\//.test(p))
    .map((p) => path.join(ROOT, p));

  it('the scan sees the consumers it must (control: the scenario exists)', () => {
    const rel = files.map((f) => path.relative(ROOT, f).replace(/\\/g, '/'));
    for (const must of ['backend/services/salesNav/readiness.ts', 'backend/services/salesNav/gate.ts',
      'components/prospects/salesnav/SalesNavExtract.tsx', 'backend/services/automationControlPlane/customerExecutionStatus.ts']) {
      expect(rel).toContain(must);
    }
  });
  it('no production file mentions ack_missing / ack_text_changed / ack_unreadable', () => {
    const hits = files.filter((f) => /\back_(missing|text_changed|unreadable)\b/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(ROOT, f).replace(/\\/g, '/'));
    expect(hits).toEqual([]);
  });
});
