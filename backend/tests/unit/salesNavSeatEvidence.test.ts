/**
 * Round 32, owner decision 2026-12-04: the Sales Navigator subscription mechanism is SUPER-ADMIN SEAT EVIDENCE - a
 * Super Admin (or the system verifier) confirms each seat and the confirmation is recorded. This suite pins the record
 * rule behind THE port (MemberSubscriptionEligibilityPort.readMemberSubscriptionEligibility(org, member)):
 * verified ONLY with a record naming who verified, when, the evidence reference and a re-verify-by date in the
 * future; missing / expired / malformed / revoked / unreadable records fail closed. The storage is Agent C's
 * (migration 050) at integration; here an in-memory store. The mechanism is NOT yet in AUTHORISED_SUBSCRIPTION_MECHANISMS
 * (that waits for G's review of C-1), so production stays 'unverified' - asserted below.
 */
import {
  SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM, seatEvidenceSubscriptionPort, type SeatEvidenceRecord, type SeatEvidenceStore,
} from '../../services/salesNav/seatEvidence';
import { AUTHORISED_SUBSCRIPTION_MECHANISMS, normaliseSubscription } from '../../services/salesNav/accountEligibility';
import { withAccountEligibility } from '../../services/salesNav/accountEligibilityGate';

const ORG = 'org-seat';
const USER = 'user-seat';
const M1 = 'ACoAAAseatMember00001';
const NOW = new Date('2026-12-04T10:00:00Z');
const GOOD: SeatEvidenceRecord = {
  organizationId: ORG, memberId: M1, seat: 'confirmed',
  verifiedBy: { kind: 'super_admin', userId: 'sa-0001' }, verifiedAt: '2026-12-03T09:00:00Z',
  evidenceReference: 'ticket:SN-SEAT-0001', reverifyBy: '2027-01-03T09:00:00Z', revokedAt: null,
};
const store = (r: SeatEvidenceRecord | null | 'unreadable' | Error): SeatEvidenceStore => ({
  latest: async () => { if (r instanceof Error) throw r; return r; },
});
const read = (r: Parameters<typeof store>[0]) => seatEvidenceSubscriptionPort(store(r), () => NOW).readMemberSubscriptionEligibility(ORG, M1);
const AUTH = [SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM];

describe('the seat-evidence record rule', () => {
  it('CONTROL: a complete Super Admin record with a future re-verify date is verified (mechanism named, expiry = re-verify-by)', async () => {
    const e = await read(GOOD);
    expect(e).toEqual({ state: 'verified', mechanism: SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM, verifiedAt: '2026-12-03T09:00:00.000Z', expiresAt: '2027-01-03T09:00:00.000Z' });
    expect(normaliseSubscription(e, NOW, AUTH).state).toBe('verified');
  });
  it('the system verifier may also confirm a seat', async () => {
    expect((await read({ ...GOOD, verifiedBy: { kind: 'system', verifier: 'snap_partner_api' } })).state).toBe('verified');
  });
  it.each([
    ['no record', null, 'unverified'],
    ['unreadable store', 'unreadable', 'unreadable'],
    ['store throws', new Error('down'), 'unreadable'],
    ['re-verify-by passed', { ...GOOD, reverifyBy: '2026-12-01T00:00:00Z' }, 'expired'],
    ['re-verify-by exactly now', { ...GOOD, reverifyBy: NOW.toISOString() }, 'expired'],
    ['revoked', { ...GOOD, revokedAt: '2026-12-03T12:00:00Z' }, 'unverified'],
    ['no evidence reference', { ...GOOD, evidenceReference: '' }, 'unverified'],
    ['no verifier user', { ...GOOD, verifiedBy: { kind: 'super_admin', userId: '' } }, 'unverified'],
    ['unknown verifier kind', { ...GOOD, verifiedBy: { kind: 'company_admin', userId: 'x' } }, 'unverified'],
    ['unparseable verifiedAt', { ...GOOD, verifiedAt: 'yesterday' }, 'unverified'],
    ['verifiedAt in the future', { ...GOOD, verifiedAt: '2026-12-05T00:00:00Z' }, 'unverified'],
    ['no re-verify-by date', { ...GOOD, reverifyBy: '' }, 'unverified'],
    ['record for another company', { ...GOOD, organizationId: 'org-other' }, 'unverified'],
    ['record for another member', { ...GOOD, memberId: 'ACoAAAseatMember00002' }, 'unverified'],
    ['no seat found (free LinkedIn)', { ...GOOD, seat: 'not_found' }, 'free_account'],
  ] as Array<[string, unknown, string]>)('%s -> %s (fails closed)', async (_l, r, state) => {
    const e = await read(r as never);
    expect(e.state).toBe(state);
    expect(normaliseSubscription(e, NOW, AUTH).state).not.toBe('verified');
  });
});

describe('not yet authorised (waits for G review of C-1)', () => {
  it('the production list does NOT contain the mechanism, so even a perfect record stays unverified in production', async () => {
    expect(AUTHORISED_SUBSCRIPTION_MECHANISMS).not.toContain(SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM);
    expect(normaliseSubscription(await read(GOOD), NOW).state).toBe('unverified');
  });
});

describe('behind THE gate port', () => {
  const OPEN_TPIG = async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => g;
  const gate = (r: Parameters<typeof store>[0]) => withAccountEligibility(OPEN_TPIG, {
    membership: async () => 'active',
    binding: { path: 'salesnav_member_bindings', memberFor: async () => M1, boundInCompany: async () => true, bind: async () => ({}) as never },
    subscription: seatEvidenceSubscriptionPort(store(r), () => NOW), authorisedMechanisms: AUTH, now: () => NOW,
  });
  const ctx = { organizationId: ORG, initiatedBy: USER, runMemberId: M1 } as never;
  it('a confirmed seat opens the account gate (authorised in this test only)', async () => {
    expect(await gate(GOOD)(ctx, 'extension', { allowed: true, reason: 'cleared' })).toEqual({ allowed: true, reason: 'cleared' });
  });
  it('a missing record closes it subscription_unverified; an expired one subscription_expired', async () => {
    expect(await gate(null)(ctx, 'extension', { allowed: true, reason: 'cleared' })).toEqual({ allowed: false, reason: 'account_eligibility:subscription_unverified' });
    expect(await gate({ ...GOOD, reverifyBy: '2026-12-01T00:00:00Z' })(ctx, 'extension', { allowed: true, reason: 'cleared' }))
      .toEqual({ allowed: false, reason: 'account_eligibility:subscription_expired' });
  });
});
