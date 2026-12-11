/**
 * The Company Admin SEAT ATTESTATION wording (060, owner D-3 changed 2026-12-04) - SN switch-on §3 (CT design approved
 * 2026-12-11): the wording IS the APPROVED Sales Navigator agreement's section carrying role 'seat_attestation'
 * (agreementCatalogue AgreementSection.role, P1b). There is no separate 'proposed' text any more.
 *
 *   text    = heading + "\n\n" + body of that section            (shown to the Company Admin, exactly)
 *   sha256  = sha256(text, utf8)                                   -> consent_text_hash  (060 CHECK ^[0-9a-f]{64}$)
 *   version = `<agreementVersion>.<first 12 hex of sha256>`        -> consent_text_version (060 CHECK
 *             ^[a-z0-9][a-z0-9._-]{0,63}$)
 *
 * G N2 (P1b review): the agreement fingerprint (textSha256) does NOT cover the role, so moving the role to another section
 * would change the attested words without a version bump. Deriving the version FROM the section's hash closes that by
 * construction: a moved or edited section is a NEW attestation version, and the currency check (seatEvidence.ts) lapses
 * every attestation made under another version.
 *
 * The SERVER renders and checks it: the client sends back only the version and the sha256 it showed, and attestSeat
 * refuses any other pair (CONSENT_TEXT_MISMATCH). No wording is EVER served or attested from a draft / placeholder
 * agreement, a missing section, an unfit version or an unreadable catalogue (ATTESTATION_TEXT_UNAVAILABLE).
 */
import { createHash } from 'crypto';
import {
  type AgreementCatalogue, agreementSectionByRole, getAgreementCatalogue, resolveAgreement, resolveProvider,
} from '../tpig/agreementCatalogue';

/** The Sales Navigator provider key in the TPIG catalogue (salesNavTpigCondition.SALESNAV_TPIG_PROVIDER_KEY). */
const SN_PROVIDER_KEY = 'salesnav:linkedin_sales_navigator';
/** 060's consent_text_version CHECK - a version that cannot be stored is never offered. */
const CONSENT_TEXT_VERSION = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export type SeatAttestationUnavailable =
  | 'catalogue_unreadable' | 'agreement_missing' | 'agreement_not_approved' | 'agreement_placeholder' | 'section_missing' | 'version_unfit';
export type SeatAttestationText =
  | { readonly status: 'ok'; readonly text: string; readonly sha256: string; readonly version: string; readonly agreementVersion: string }
  | { readonly status: 'unavailable'; readonly reason: SeatAttestationUnavailable };

/** The current attestation wording (default: the repository catalogue). Pure apart from the catalogue read; never throws. */
export function seatAttestationText(catalogue?: AgreementCatalogue): SeatAttestationText {
  const no = (reason: SeatAttestationUnavailable): SeatAttestationText => ({ status: 'unavailable', reason });
  try {
    const c = catalogue ?? getAgreementCatalogue();
    const provider = resolveProvider(c, SN_PROVIDER_KEY);
    const agreement = provider ? resolveAgreement(c, provider.agreementId) : null;
    if (!agreement) return no('agreement_missing');
    if (agreement.status !== 'approved') return no('agreement_not_approved');
    if (agreement.placeholder === true) return no('agreement_placeholder');
    const section = agreementSectionByRole(agreement, 'seat_attestation');
    if (!section || typeof section.heading !== 'string' || typeof section.body !== 'string') return no('section_missing');
    const text = `${section.heading}\n\n${section.body}`;
    const sha256 = createHash('sha256').update(text, 'utf8').digest('hex');
    const version = `${agreement.version}.${sha256.slice(0, 12)}`;
    if (!CONSENT_TEXT_VERSION.test(version)) return no('version_unfit');
    return { status: 'ok', text, sha256, version, agreementVersion: agreement.version };
  } catch {
    return no('catalogue_unreadable');
  }
}
