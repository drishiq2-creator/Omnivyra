/**
 * Sales Navigator SUBSCRIPTION ELIGIBILITY from SUPER-ADMIN SEAT EVIDENCE (owner decision 2026-12-04) and - 060, owner
 * D-3 changed 2026-12-04 - from a COMPANY ADMIN SEAT ATTESTATION.
 *
 * CT/G ruling (integration 2026-12-04): Agent C OWNS the read and the numbers. This module is ONLY a thin adapter that
 * puts C's readMemberSubscriptionEligibility (allowancePolicy.ts, over 20270316000050 salesnav_account_eligibility)
 * behind THE gate's port (accountEligibilityGate.MemberSubscriptionEligibilityPort). B's own record rules and its
 * {kind:'system'} verifier are gone: a Super Admin (recordSeatEvidence) or the owning company's Company Admin
 * (attestSeat, 060) are the only verifiers; C's writers refuse anyone else.
 *
 *   C's state     ->  the port's answer
 *   verified      ->  verified (mechanism SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM, verifiedAt, expiresAt, evidenceRef)
 *   verified, a Company Admin ATTESTATION (060): TPIG is asked NOW for the company's Sales Navigator decision -
 *                     allowed, and the SAME consent record and the SAME accepted version the attestation was made
 *                     under -> verified (mechanism COMPANY_ADMIN_ATTESTATION_MECHANISM);
 *                     anything else (withdrawn, superseded / a version change, a newer acceptance, another version)
 *                     -> unverified, reason 'attestation_agreement_lapsed';
 *                     §3 (G F1/F4 2026-12-12): the agreement current but the attestation WORDING is not (an edited or
 *                     moved section, or no approved section) -> unverified, reason 'attestation_wording_changed'
 *                     (remedy: renew the attestation); a catalogue that cannot be read -> unreadable;
 *                     an unreadable decision or a throw -> unreadable. Super Admin evidence never asks TPIG.
 *   unverified    ->  unverified   (no record, or a REVOKED record; never 'free_account' on this path)
 *   expired       ->  expired
 *   unreadable    ->  unreadable   (a failed read or a MALFORMED record: fail closed)
 *   anything else / a throw -> unreadable
 *
 * The member id is canonicalised HERE (canonicalMemberId) before C's read; a member that does not canonicalise is
 * 'unverified' (nothing to read).
 *
 * AUTHORISATION: both mechanisms are in AUTHORISED_SUBSCRIPTION_MECHANISMS, but a 'verified' answer naming either
 * counts ONLY when THIS adapter minted it (a module-private WeakSet, like allowanceActor's resolved actors):
 * normaliseSeatEvidence demotes a forged / copied / hand-built answer with either mechanism to 'unverified'. So
 * "verified" means exactly: C read a valid, unexpired, unrevoked Super Admin record, or Company Admin attestation whose
 * TPIG acceptance is still the active, current one.
 */
import { normaliseSubscription, type SubscriptionEvidence, type SubscriptionSignal } from './accountEligibility';
import type { MemberSubscriptionEligibilityPort } from './accountEligibilityGate';
import {
  readMemberSubscriptionEligibility, SALESNAV_TPIG_PROVIDER, type DecideAgreement, type MemberSubscriptionEligibility,
} from './allowancePolicy';
import { canonicalMemberId, SALESNAV_COMPANY_ADMIN_ATTESTATION_MECHANISM, SALESNAV_ELIGIBILITY_MECHANISM } from './contract';
import type { SalesNavStoreDeps } from './store';
import { seatAttestationText } from './seatAttestationText';
import type { AgreementCatalogue } from '../tpig/agreementCatalogue';

/** THE mechanism name - C's (contract.SALESNAV_ELIGIBILITY_MECHANISM), never a second spelling. */
export const SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM = SALESNAV_ELIGIBILITY_MECHANISM;
/** 060: C's Company Admin attestation mechanism (contract.SALESNAV_COMPANY_ADMIN_ATTESTATION_MECHANISM). */
export const COMPANY_ADMIN_ATTESTATION_MECHANISM = SALESNAV_COMPANY_ADMIN_ATTESTATION_MECHANISM;
const SEAT_MECHANISMS: readonly string[] = [SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM, COMPANY_ADMIN_ATTESTATION_MECHANISM];

/** The port's answer, plus C's evidence REFERENCE (never the evidence itself) and, on a lapse, why. */
export interface SeatEvidenceAnswer extends SubscriptionEvidence {
  readonly evidenceRef: string | null;
  /** 060: set ONLY when an attestation does not count because its TPIG acceptance is no longer the current one. */
  readonly reason?: 'attestation_agreement_lapsed' | 'attestation_wording_changed';
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const defaultDecide: DecideAgreement = async (req) => (await import('../tpig/governanceService')).decideIntegrationAgreement(req);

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
  decide: DecideAgreement = defaultDecide,
  /** §3: the agreement catalogue the CURRENT attestation wording comes from (default: the repository's). Tests only. */
  catalogue?: AgreementCatalogue,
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
        case 'verified': {
          // C names its mechanism and both instants on a verified record; anything less is malformed -> unreadable
          if (!c.mechanism || !SEAT_MECHANISMS.includes(c.mechanism) || !c.verifiedAt || !c.expiresAt || !ref) return mint(UNREADABLE);
          if (c.mechanism === SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM) {
            return mint({ state: 'verified', mechanism: SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM, verifiedAt: c.verifiedAt, expiresAt: c.expiresAt, evidenceRef: ref });
          }
          // 060: an attestation counts only on the ACTIVE, CURRENT acceptance it was made under (TPIG asked now)
          if (typeof c.tpigConsentRecordId !== 'string' || !UUID.test(c.tpigConsentRecordId) || typeof c.agreementVersion !== 'string' || !c.agreementVersion) {
            return mint(UNREADABLE);
          }
          let d: Awaited<ReturnType<DecideAgreement>>;
          try { d = await decide({ organizationId, providerKey: SALESNAV_TPIG_PROVIDER }); } catch { return mint(UNREADABLE); }
          if (!d || typeof d !== 'object' || d.state === 'unreadable') return mint(UNREADABLE);
          const lapsed = (reason: 'attestation_agreement_lapsed' | 'attestation_wording_changed') =>
            mint({ state: 'unverified', mechanism: COMPANY_ADMIN_ATTESTATION_MECHANISM, verifiedAt: null, expiresAt: null, evidenceRef: ref, reason });
          // G F1 order: the AGREEMENT first (remedy: accept it again) ...
          if (d.allowed !== true || d.consentRecordId !== c.tpigConsentRecordId || d.acceptedVersion !== c.agreementVersion) {
            return lapsed('attestation_agreement_lapsed');
          }
          // §3 (G N2): ...then the CURRENT attestation wording - a moved / edited seat_attestation section (a new version by
          // construction) or no approved section at all lapses it (remedy: renew the attestation). G F4: a catalogue that
          // cannot be read is UNREADABLE, never "lapsed".
          const wording = seatAttestationText(catalogue);
          if (wording.status !== 'ok' && wording.reason === 'catalogue_unreadable') return mint(UNREADABLE);
          if (wording.status === 'ok' && typeof c.consentTextVersion === 'string' && c.consentTextVersion === wording.version) {
            return mint({ state: 'verified', mechanism: COMPANY_ADMIN_ATTESTATION_MECHANISM, verifiedAt: c.verifiedAt, expiresAt: c.expiresAt, evidenceRef: ref });
          }
          return lapsed('attestation_wording_changed');
        }
        case 'expired': {
          const mechanism = c.mechanism === COMPANY_ADMIN_ATTESTATION_MECHANISM ? COMPANY_ADMIN_ATTESTATION_MECHANISM : SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM;
          return mint({ state: 'expired', mechanism, verifiedAt: c.verifiedAt ?? null, expiresAt: c.expiresAt ?? null, evidenceRef: ref });
        }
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
 * normaliseSubscription, with the provenance rule: a 'verified' answer naming a seat mechanism (Super Admin evidence or
 * a Company Admin attestation) is honoured ONLY when this adapter minted it. Every other answer is normalised unchanged.
 */
export function normaliseSeatEvidence(raw: SubscriptionEvidence | null | undefined, now: Date, authorised?: readonly string[]): SubscriptionSignal {
  if (raw && typeof raw === 'object' && raw.state === 'verified' && typeof raw.mechanism === 'string' && SEAT_MECHANISMS.includes(raw.mechanism) && !isSeatEvidenceAnswer(raw)) {
    return normaliseSubscription({ state: 'unverified', mechanism: raw.mechanism }, now, authorised);
  }
  return normaliseSubscription(raw, now, authorised);
}
