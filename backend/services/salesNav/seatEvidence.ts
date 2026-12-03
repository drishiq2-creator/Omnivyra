/**
 * Sales Navigator SUBSCRIPTION ELIGIBILITY from SUPER-ADMIN SEAT EVIDENCE (owner decision 2026-12-04; Agent B).
 *
 * The mechanism: a Super Admin (or the system verifier) confirms each Sales Navigator seat, and the confirmation is
 * RECORDED. This module is the record rule behind THE gate's port (accountEligibilityGate.MemberSubscriptionEligibility
 * Port.readMemberSubscriptionEligibility(org, member)). It answers 'verified' ONLY for a record that names:
 *   - who verified: { kind: 'super_admin', userId } or { kind: 'system', verifier } (nothing else - not a Company Admin,
 *     not the customer: a customer statement is the agreement's obligation, never verification);
 *   - when (verifiedAt: parseable, not in the future);
 *   - the evidence reference (non-empty; an id into the evidence store, never the evidence itself);
 *   - a re-verify-by date still in the FUTURE (at or past it: 'expired');
 *   - this company and this member; not revoked; seat 'confirmed' ('not_found' = a free LinkedIn account).
 * Missing / malformed / revoked -> 'unverified'; unreadable or a throwing store -> 'unreadable'. All fail closed.
 *
 * STORAGE: Agent C's migration 20270316000050 (per-account eligibility record, written by recordAccountEligibility -
 * system verifier or Super Admin only) backs SeatEvidenceStore at integration. Until then SEAT_EVIDENCE_NOT_WIRED
 * (no record -> unverified).
 *
 * NOT YET AUTHORISED: SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM is deliberately NOT in AUTHORISED_SUBSCRIPTION_MECHANISMS
 * (accountEligibility.ts) - a 'verified' answer from here is still normalised to 'unverified' in production until G has
 * reviewed C-1 and the owner (counsel reviews the process) adds it. TODO(owner+G): add it there, in a reviewed change.
 */
import type { SubscriptionEvidence } from './accountEligibility';
import type { MemberSubscriptionEligibilityPort } from './accountEligibilityGate';

export const SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM = 'super_admin_seat_evidence' as const;

export interface SeatEvidenceRecord {
  readonly organizationId: string;
  readonly memberId: string;
  /** 'confirmed': an active Sales Navigator seat was seen; 'not_found': the account has no seat (free LinkedIn). */
  readonly seat: 'confirmed' | 'not_found';
  readonly verifiedBy: { readonly kind: 'super_admin'; readonly userId: string } | { readonly kind: 'system'; readonly verifier: string };
  /** ISO instant of the confirmation. */
  readonly verifiedAt: string;
  /** A reference to the evidence (ticket / document id) - never the evidence content. */
  readonly evidenceReference: string;
  /** ISO instant by which the seat must be verified again; at or after it the record is expired. */
  readonly reverifyBy: string;
  readonly revokedAt?: string | null;
}

/** The newest record for (company, member): null when none, 'unreadable' on a failed read (never "none"). */
export interface SeatEvidenceStore {
  latest(organizationId: string, memberId: string): Promise<SeatEvidenceRecord | null | 'unreadable'>;
}

/** No storage wired yet (Agent C's 050 at integration): no record -> unverified. */
export const SEAT_EVIDENCE_NOT_WIRED: SeatEvidenceStore = { latest: async () => null };

const UNVERIFIED: SubscriptionEvidence = Object.freeze({ state: 'unverified', mechanism: null });
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const SKEW_MS = 60_000;

/** THE seat-evidence implementation of the port. Never throws. */
export function seatEvidenceSubscriptionPort(store: SeatEvidenceStore, now: () => Date = () => new Date()): MemberSubscriptionEligibilityPort {
  return {
    async readMemberSubscriptionEligibility(organizationId, memberId) {
      let r: Awaited<ReturnType<SeatEvidenceStore['latest']>>;
      try { r = await store.latest(organizationId, memberId); } catch { return { state: 'unreadable' }; }
      if (r === 'unreadable') return { state: 'unreadable' };
      if (!r || typeof r !== 'object') return UNVERIFIED;
      if (r.organizationId !== organizationId || r.memberId !== memberId) return UNVERIFIED;
      if (r.revokedAt != null) return UNVERIFIED;
      const by = r.verifiedBy as { kind?: unknown; userId?: unknown; verifier?: unknown } | null | undefined;
      const verifierOk = !!by && ((by.kind === 'super_admin' && nonEmpty(by.userId)) || (by.kind === 'system' && nonEmpty(by.verifier)));
      if (!verifierOk || !nonEmpty(r.evidenceReference)) return UNVERIFIED;
      const t = now().getTime();
      const at = typeof r.verifiedAt === 'string' ? Date.parse(r.verifiedAt) : NaN;
      const until = typeof r.reverifyBy === 'string' ? Date.parse(r.reverifyBy) : NaN;
      if (!Number.isFinite(at) || at > t + SKEW_MS || !Number.isFinite(until)) return UNVERIFIED;
      const mechanism = SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM;
      if (r.seat === 'not_found') return { state: 'free_account', mechanism };
      if (r.seat !== 'confirmed') return UNVERIFIED;
      if (until <= t) return { state: 'expired', mechanism, expiresAt: new Date(until).toISOString() };
      return { state: 'verified', mechanism, verifiedAt: new Date(at).toISOString(), expiresAt: new Date(until).toISOString() };
    },
  };
}
