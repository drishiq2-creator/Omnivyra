/**
 * Round 32, package B: the ACCOUNT gate is IN the default execution governance - every path that does not inject its
 * own step (lease claim/renew, /next, /pages, resume, the worker dispatcher) and the Control Tower wiring.
 *
 * TPIG is mocked OPEN in this file only (so the step after it is reached); the membership read is mocked so no
 * database is touched. Production has no subscription verifier, so an otherwise-eligible account is CLOSED
 * 'account_eligibility:subscription_unverified'. Control: the same TPIG injected directly (no account step) is open.
 */
jest.mock('../../services/automationControlPlane/governanceTpig', () => ({
  tpigSalesNavGovernance: () => async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => g,
}));
jest.mock('../../services/extensionMembershipService', () => ({ checkExtensionMembership: async () => ({ ok: true }) }));

import { evaluateExecutionGovernance, salesNavProductionGovernance } from '../../services/automationControlPlane/executionGovernance';
import { controlTowerEngineDeps } from '../../services/automationControlPlane/controlTowerWiring';
import { tpigSalesNavGovernance } from '../../services/automationControlPlane/governanceTpig';
import { withAccountEligibility } from '../../services/salesNav/accountEligibilityGate';

const ctx = { organizationId: 'org-default', initiatedBy: 'user-default' };
const OPEN_GATE = async () => ({ allowed: true, reason: 'cleared' });
const BOUND = { path: 'salesnav_member_bindings' as const, memberFor: async () => 'ACoAAAdefaultMember01', boundInCompany: async () => true, bind: async () => ({}) as never };

describe('the default governance includes the account gate', () => {
  it('evaluateExecutionGovernance with NO governance injected: TPIG open, account unverified -> CLOSED', async () => {
    // the binding read is the store's (no DB here): it fails -> the gate answers unreadable, still CLOSED
    const d = await evaluateExecutionGovernance(ctx, 'extension', { gate: OPEN_GATE });
    expect(d.decision).not.toBe('open');
    expect(d.reason.startsWith('account_eligibility:')).toBe(true);
  });
  it('the production step itself, with a bound member: closed account_eligibility:subscription_unverified', async () => {
    const gov = withAccountEligibility(tpigSalesNavGovernance(), { binding: BOUND });
    expect(await gov(ctx, 'rpa', { allowed: true, reason: 'cleared' })).toEqual({ allowed: false, reason: 'account_eligibility:subscription_unverified' });
  });
  it('the Control Tower wiring uses the composed step (closed for the same account)', async () => {
    const d = await evaluateExecutionGovernance(ctx, 'extension', { gate: OPEN_GATE, governance: controlTowerEngineDeps().governance });
    expect(d.decision).not.toBe('open');
    expect(d.reason.startsWith('account_eligibility:')).toBe(true);
    expect(typeof salesNavProductionGovernance()).toBe('function');
  });
  it('CONTROL: the same (mocked-open) TPIG injected WITHOUT the account step is open', async () => {
    const d = await evaluateExecutionGovernance(ctx, 'extension', { gate: OPEN_GATE, governance: tpigSalesNavGovernance() });
    expect(d).toEqual({ decision: 'open', reason: 'cleared' });
  });
});
