/**
 * The Company Admin SEAT ATTESTATION wording (060, owner D-3 changed 2026-12-04). The SERVER renders it and checks it:
 * the client sends back only the version and the sha256 it showed, and attestSeat refuses any other pair
 * (CONSENT_TEXT_MISMATCH). Each record stores both (consent_text_version / consent_text_hash), so it is always known
 * WHICH words an admin confirmed.
 *
 * PROPOSED wording - NOT counsel-approved. Changing a single character is a NEW version (bump the number): records
 * already made keep the version + hash they were made under.
 */
import { createHash } from 'crypto';

export const SALESNAV_SEAT_ATTESTATION_TEXT_VERSION = 'sn-seat-attest-v1';

/**
 * SN B1: the approval STATUS of the wording above. 'proposed' until counsel approves it; attestSeat refuses every
 * attestation (ATTESTATION_TEXT_NOT_APPROVED) unless the status is one of SALESNAV_SEAT_ATTESTATION_APPROVED_STATUSES.
 * Registering approved wording = new text + version bump + this constant set to 'approved', in one reviewed commit.
 */
export const SALESNAV_SEAT_ATTESTATION_TEXT_STATUS: string = 'proposed';
export const SALESNAV_SEAT_ATTESTATION_APPROVED_STATUSES: ReadonlySet<string> = new Set(['approved']);
/** Exact strings only (no case folding, no trimming), like noticeIsFinal. */
export function seatAttestationTextApproved(status: unknown): boolean {
  return typeof status === 'string' && SALESNAV_SEAT_ATTESTATION_APPROVED_STATUSES.has(status);
}

export const SALESNAV_SEAT_ATTESTATION_TEXT = [
  'PROPOSED wording (pending counsel approval).',
  'As a Company Admin of this company, I confirm that the LinkedIn account named here is used by a member of our team',
  'who holds a paid LinkedIn Sales Navigator seat that our company is entitled to use, and that the evidence reference',
  'I give identifies a record of that seat (for example an invoice, a licence assignment or an internal ticket).',
  'I understand that this attestation lasts until the date I choose (at most 400 days), that it stops counting if our',
  'company withdraws its acceptance of the Sales Navigator agreement or a new agreement version is not accepted, and',
  'that Omnivyra may revoke it.',
].join('\n');

/** sha256 (hex) of the exact UTF-8 text above - the value the client must send back. */
export function seatAttestationTextSha256(): string {
  return createHash('sha256').update(SALESNAV_SEAT_ATTESTATION_TEXT, 'utf8').digest('hex');
}
