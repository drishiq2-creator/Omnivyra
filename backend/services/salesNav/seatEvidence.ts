/**
 * Sales Navigator SUBSCRIPTION ELIGIBILITY from SUPER-ADMIN SEAT EVIDENCE (owner decision 2026-12-04).
 *
 * CT/G ruling (integration 2026-12-04): Agent C OWNS the read and the numbers. This module is ONLY a thin adapter that
 * puts C's readMemberSubscriptionEligibility (allowancePolicy.ts, over 20270316000050 salesnav_account_eligibility)
 * behind THE gate's port (accountEligibilityGate.MemberSubscriptionEligibilityPort). B's own record rules and its
 * {kind:'system'} verifier are gone: a Super Admin is the ONLY verifier (C's recordSeatEvidence refuses anyone else).
 *
 *   C's state     ->  the port's answer
 *   verified      ->  verified (mechanism SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM, verifiedAt, expiresAt, evidenceRef)
 *   unverified    ->  unverified   (no record, or a REVOKED record; never 'free_account' on this path)
 *   expired       ->  expired
 *   unreadable    ->  unreadable   (a failed read or a MALFORMED record: fail closed)
 *   anything else / a throw -> unreadable
 *
 * The member id is canonicalised HERE (canonicalMemberId) before C's read; a member that does not canonicalise is
 * 'unverified' (nothing to read).
 *
 * AUTHORISATION: SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM is in AUTHORISED_SUBSCRIPTION_MECHANISMS, but a 'verified' answer
 * naming it counts ONLY when THIS adapter minted it (a module-private WeakSet, like allowanceActor's resolved actors):
 * normaliseSeatEvidence demotes a forged / copied / hand-built answer with this mechanism to 'unverified'. So
 * "verified" means exactly: C read a valid, unexpired, unrevoked Super Admin record.
 */
import { normaliseSubscription, type SubscriptionEvidence, type SubscriptionSignal } from './accountEligibility';
import type { MemberSubscriptionEligibilityPort } from './accountEligibilityGate';
import { readMemberSubscriptionEligibility, type MemberSubscriptionEligibility } from './allowancePolicy';
import { canonicalMemberId, SALESNAV_ELIGIBILITY_MECHANISM } from './contract';
import type { SalesNavStoreDeps } from './store';

/** THE mechanism name - C's (contract.SALESNAV_ELIGIBILITY_MECHANISM), never a second spelling. */
export const SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM = SALESNAV_ELIGIBILITY_MECHANISM;

/** The port's answer, plus C's evidence REFERENCE (never the evidence itself). */
export interface SeatEvidenceAnswer extends SubscriptionEvidence {
  readonly evidenceRef: string | null;
}

const MINTED = new WeakSet<object>();
const mint = (a: SeatEvidenceAnswer): SeatEvidenceAnswer => { const f = Object.freeze({ ...a }); MINTED.add(f); return f; };

/** True only for an answer THIS adapter produced from C's read in this process. */
export function isSeatEvidenceAnswer(a: unknown): boolean {
  return typeof a === 'object' && a !== null && MINTED.has(a);
}

const UNVERIFIED = (evidenceRef: string | null = null): SeatEvidenceAnswer => ({ state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null, evidenceRef });
const UNREADABLE: SeatEvidenceAnswer = { state: 'unreadable', mechanism: null, verifiedAt: null, expiresAt: null, evidenceRef: null };

export type SeatEvidenceRead = (org: string, memberId: string, deps?: SalesNavStoreDeps) => Promise<MemberSubscriptionEligibility>;

/** THE seat-evidence implementation of the port: C's read, adapted. Never throws. */
export function seatEvidenceSubscriptionPort(
  deps: SalesNavStoreDeps = {}, read: SeatEvidenceRead = readMemberSubscriptionEligibility,
  _decide?: (req: { organizationId: string; providerKey: string }) => Promise<unknown>,   // RED stub: wired in GREEN
): MemberSubscriptionEligibilityPort {
  return {
    async readMemberSubscriptionEligibility(organizationId, memberId) {
      const member = canonicalMemberId(memberId);
      if (typeof organizationId !== 'string' || !organizationId || !member) return mint(UNVERIFIED());
      let c: MemberSubscriptionEligibility;
      try { c = await read(organizationId, member, deps); } catch { return mint(UNREADABLE); }
      if (!c || typeof c !== 'object') return mint(UNREADABLE);
      const ref = typeof c.evidenceRef === 'string' && c.evidenceRef ? c.evidenceRef : null;
      switch (c.state) {
        case 'verified':
          // C names its mechanism and both instants on a verified record; anything less is malformed -> unreadable
          if (c.mechanism !== SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM || !c.verifiedAt || !c.expiresAt || !ref) return mint(UNREADABLE);
          return mint({ state: 'verified', mechanism: SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM, verifiedAt: c.verifiedAt, expiresAt: c.expiresAt, evidenceRef: ref });
        case 'expired':
          return mint({ state: 'expired', mechanism: SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM, verifiedAt: c.verifiedAt ?? null, expiresAt: c.expiresAt ?? null, evidenceRef: ref });
        case 'unverified':
          return mint(UNVERIFIED(ref));
        default:
          return mint(UNREADABLE);
      }
    },
  };
}

/** THE production port (C's read over the owned database client). */
export const SEAT_EVIDENCE_SUBSCRIPTION_PORT: MemberSubscriptionEligibilityPort = seatEvidenceSubscriptionPort();

/**
 * normaliseSubscription, with the provenance rule: a 'verified' answer naming the Super Admin mechanism is honoured
 * ONLY when this adapter minted it. Every other answer is normalised unchanged.
 */
export function normaliseSeatEvidence(raw: SubscriptionEvidence | null | undefined, now: Date, authorised?: readonly string[]): SubscriptionSignal {
  if (raw && typeof raw === 'object' && raw.state === 'verified' && raw.mechanism === SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM && !isSeatEvidenceAnswer(raw)) {
    return normaliseSubscription({ state: 'unverified', mechanism: raw.mechanism }, now, authorised);
  }
  return normaliseSubscription(raw, now, authorised);
}
