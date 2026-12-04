/**
 * G-SN-B-D1 D-1 (review of 9a86cd37e): RESUME evaluates the account gate for the RUN's member.
 *
 * A paused run of member M1 whose user has since rebound the extension to M2 is refused BY THE RESUME PATH ITSELF -
 * gate_closed / account_eligibility:member_not_owned - before the store's resume runs (not only at the later /next).
 * Mutant D9 (resumeExtraction drops GovernedContext.runMemberId) makes the gate fall back to the bound member M2,
 * which is verified here, so the resume would open: this suite fails then. Control: the matching member resumes.
 *
 * The provider gate and TPIG are stubbed open (this file only); the account gate is the REAL one
 * (withAccountEligibility) with an injected membership and a synthetic per-member subscription. No network.
 */
import { resumeExtraction } from '../../services/automationControlPlane/salesNavEngineSelection';
import { withAccountEligibility } from '../../services/salesNav/accountEligibilityGate';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';

const ORG = 'org-resume';
const USER = 'user-resume';
const M1 = 'ACoAAAresumeMember001';
const M2 = 'ACoAAAresumeMember002';
const MECH = 'synthetic_authorised_mechanism';
const NOW = new Date('2026-12-04T12:00:00Z');
const ctx = { organizationId: ORG, initiatedBy: USER };
const OPEN_GATE = async () => ({ allowed: true, reason: 'cleared' });
const OPEN_TPIG = async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => g;

async function pausedRunOf(member: string) {
  const db = fakeDb();
  await bindSalesNavMember(ctx, 'extension', member, { table: db.table });
  db.t.salesnav_extraction_runs.push({
    id: 'run-resume-1', organization_id: ORG, initiated_by: USER, transport: 'extension', member_id: member,
    url_kind: 'lead_list', canonical_url: 'https://www.linkedin.com/sales/lists/people/9000000000000000003',
    status: 'paused_engine_unavailable', status_code: 'engine_offline', next_page_index: 1, pages_read: 1,
    active_route: 'extension', uncertain_page_index: null, pending_page_index: null, lease_owner: null, lease_generation: 1,
    seen_lead_keys: [], created_at: NOW.toISOString(), last_activity_at: NOW.toISOString(), closed_at: null,
  });
  const rebindTo = (m: string) => {
    db.t.salesnav_member_owner.push({ member_id: m, organization_id: ORG });
    for (const b of db.t.salesnav_member_bindings) if (b.user_id === USER) b.member_id = m;
  };
  const store = { table: db.table, now: () => NOW };
  const governance = withAccountEligibility(OPEN_TPIG, {
    membership: async () => 'active', store,
    // both members verified: only the RUN-member rule can refuse
    subscription: { readMemberSubscriptionEligibility: async () => ({ state: 'verified', mechanism: MECH, verifiedAt: '2026-12-04T11:00:00Z' }) },
    authorisedMechanisms: [MECH], now: () => NOW,
  }) as never;
  const deps = { gate: OPEN_GATE, governance, store, entitlement: { decide: async () => ({ decision: 'allowed' as const }) } };
  return { db, deps, rebindTo, run: () => db.t.salesnav_extraction_runs[0] };
}

describe('D-1: resume evaluates the RUN member', () => {
  it('an M1 run after the user rebinds to (verified) M2 is refused BY RESUME: gate_closed / account_eligibility:member_not_owned', async () => {
    const w = await pausedRunOf(M1);
    w.rebindTo(M2);
    expect(await resumeExtraction(ctx, 'run-resume-1', w.deps)).toEqual({
      resumed: false, reason: 'gate_closed', gate: 'account_eligibility:member_not_owned',
    });
    expect(w.run().status).toBe('paused_engine_unavailable');          // nothing written
  });
  it('CONTROL: the matching member (still bound to M1) resumes', async () => {
    const w = await pausedRunOf(M1);
    expect(await resumeExtraction(ctx, 'run-resume-1', w.deps)).toEqual({ resumed: true, nextPageIndex: 1 });
    expect(w.run().status).toBe('running');
  });
});
