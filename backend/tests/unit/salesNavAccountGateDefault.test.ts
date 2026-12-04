/**
 * Round 32, package B: the ACCOUNT gate is IN the default execution governance - every path that does not inject its
 * own step (lease claim/renew, /next, /pages, resume, the worker dispatcher) and the Control Tower wiring.
 *
 * TPIG is mocked OPEN in this file only (so the step after it is reached). G C-2: NO live read - the membership
 * service and THE binding port are mocked here, so every assertion names the EXACT decided reason
 * ('account_eligibility:subscription_unverified': no seat-evidence record for the member), never an
 * 'unreadable' that a network timeout would also produce. Control: the same TPIG injected directly is open.
 */
jest.mock('../../services/automationControlPlane/governanceTpig', () => ({
  tpigSalesNavGovernance: () => async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => g,
}));
const mockMembership = jest.fn(async () => ({ ok: true }));
jest.mock('../../services/extensionMembershipService', () => ({ checkExtensionMembership: (...a: unknown[]) => mockMembership(...(a as [])) }));
const mockMemberFor = jest.fn(async () => 'ACoAAAdefaultMember01' as string | null);
// Integration (CT/G ruling): the default subscription port is Agent C's seat-evidence read (through B's adapter). No
// live read here either: C's read is mocked to "no record" (unverified) and asserted to be asked for THIS member.
const mockSeatRead = jest.fn(async () => ({ state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null, evidenceRef: null }));
jest.mock('../../services/salesNav/allowancePolicy', () => ({
  ...jest.requireActual('../../services/salesNav/allowancePolicy'),
  readMemberSubscriptionEligibility: (...a: unknown[]) => mockSeatRead(...(a as [])),
}));
jest.mock('../../services/salesNav/memberBinding', () => {
  const actual = jest.requireActual('../../services/salesNav/memberBinding');
  return {
    ...actual,
    activeExtensionBinding: {
      path: 'salesnav_member_bindings', memberFor: (...a: unknown[]) => mockMemberFor(...(a as [])),
      boundInCompany: async () => true, bind: async () => ({}),
    },
  };
});

/* eslint-disable import/first */
import { evaluateExecutionGovernance, salesNavProductionGovernance } from '../../services/automationControlPlane/executionGovernance';
import { controlTowerEngineDeps } from '../../services/automationControlPlane/controlTowerWiring';
import { tpigSalesNavGovernance } from '../../services/automationControlPlane/governanceTpig';
/* eslint-enable import/first */

const ctx = { organizationId: 'org-default', initiatedBy: 'user-default' };
const OPEN_GATE = async () => ({ allowed: true, reason: 'cleared' });
const CLOSED = { decision: 'closed', reason: 'account_eligibility:subscription_unverified' };

beforeEach(() => { mockMembership.mockClear(); mockMemberFor.mockClear(); mockSeatRead.mockClear(); });

describe('the default governance includes the account gate (exact reason, no live read)', () => {
  it('evaluateExecutionGovernance with NO governance injected: TPIG open, account unverified -> CLOSED subscription_unverified', async () => {
    expect(await evaluateExecutionGovernance(ctx, 'extension', { gate: OPEN_GATE })).toEqual(CLOSED);
    expect(mockMembership).toHaveBeenCalledWith('user-default', 'org-default', expect.anything());
    expect(mockMemberFor).toHaveBeenCalled();
    expect(mockSeatRead).toHaveBeenCalledWith('org-default', 'ACoAAAdefaultMember01', expect.anything());   // C's read, the bound member
  });
  it('the production step itself (rpa): closed subscription_unverified', async () => {
    expect(await salesNavProductionGovernance()(ctx, 'rpa', { allowed: true, reason: 'cleared' }))
      .toEqual({ allowed: false, reason: 'account_eligibility:subscription_unverified' });
  });
  it('the Control Tower wiring uses the composed step (closed for the same account, exact reason)', async () => {
    expect(await evaluateExecutionGovernance(ctx, 'extension', { gate: OPEN_GATE, governance: controlTowerEngineDeps().governance })).toEqual(CLOSED);
  });
  it('a RUN member the user no longer owns is closed member_not_owned on the default path too', async () => {
    expect(await evaluateExecutionGovernance({ ...ctx, runMemberId: 'ACoAAAdefaultMember02' } as never, 'extension', { gate: OPEN_GATE }))
      .toEqual({ decision: 'closed', reason: 'account_eligibility:member_not_owned' });
  });
  it('the worker dispatcher puts the RUN member on the governance context (source pin; behaviour: the case above)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const src: string = require('fs').readFileSync(require('path').join(__dirname, '../../services/workerDispatch/salesNavDispatchLoop.ts'), 'utf8');
    expect(src).toMatch(/const ctx: SalesNavCallerContext & \{ readonly runMemberId: string \} = \{ organizationId: c\.organization_id, initiatedBy: c\.initiated_by, runMemberId: c\.member_id \};/);
    expect(src).toMatch(/governance: \(\) => governance\(ctx, 'rpa'\)/);
  });
  it('CONTROL: the same (mocked-open) TPIG injected WITHOUT the account step is open', async () => {
    expect(await evaluateExecutionGovernance(ctx, 'extension', { gate: OPEN_GATE, governance: tpigSalesNavGovernance() })).toEqual({ decision: 'open', reason: 'cleared' });
  });
});

describe('harness gap 1 (CT): the REAL composition root reaches C\'s seat-evidence read and DECIDES by it', () => {
  // Nothing injected but C's database read (mockSeatRead stands for the salesnav_account_eligibility row read);
  // the adapter, normalisation, the authorised list and the governance composition are all production code.
  const AT = new Date();
  const iso = (days: number) => new Date(AT.getTime() + days * 86400_000).toISOString();
  const C = (state: string, extra: Record<string, unknown> = {}) => ({ state, mechanism: state === 'verified' || state === 'expired' ? 'super_admin_seat_evidence' : null,
    verifiedAt: state === 'verified' || state === 'expired' ? iso(-10) : null, expiresAt: state === 'verified' ? iso(20) : state === 'expired' ? iso(-1) : null,
    evidenceRef: state === 'unreadable' ? null : 'SN-SEAT-REF-1', ...extra });
  const paths = [
    ['evaluateExecutionGovernance (default)', () => evaluateExecutionGovernance(ctx, 'extension', { gate: OPEN_GATE })],
    ['the Control Tower wiring', () => evaluateExecutionGovernance(ctx, 'extension', { gate: OPEN_GATE, governance: controlTowerEngineDeps().governance })],
  ] as const;

  it.each(paths)('%s: a VALID C record (verified, unexpired, unrevoked) -> OPEN', async (_l, run) => {
    mockSeatRead.mockResolvedValueOnce(C('verified') as never);
    expect(await run()).toEqual({ decision: 'open', reason: 'cleared' });
    expect(mockSeatRead).toHaveBeenCalledWith('org-default', 'ACoAAAdefaultMember01', expect.anything());
  });
  it.each(paths)('%s: EXPIRED -> closed subscription_expired', async (_l, run) => {
    mockSeatRead.mockResolvedValueOnce(C('expired') as never);
    expect(await run()).toEqual({ decision: 'closed', reason: 'account_eligibility:subscription_expired' });
  });
  it.each(paths)('%s: REVOKED (C answers unverified with the revoked ref) -> closed subscription_unverified', async (_l, run) => {
    mockSeatRead.mockResolvedValueOnce(C('unverified') as never);
    expect(await run()).toEqual(CLOSED);
  });
  it.each(paths)('%s: MISSING (no record) -> closed subscription_unverified', async (_l, run) => {
    mockSeatRead.mockResolvedValueOnce(C('unverified', { evidenceRef: null }) as never);
    expect(await run()).toEqual(CLOSED);
  });
  it.each(paths)('%s: MALFORMED (C unreadable) -> unreadable (refused, nothing decided)', async (_l, run) => {
    mockSeatRead.mockResolvedValueOnce(C('unreadable') as never);
    expect(await run()).toEqual({ decision: 'unreadable', reason: 'account_eligibility:unreadable' });
  });
});
