/**
 * 060 (owner D-3 changed 2026-12-04; design round32/SN-COMPANY-ADMIN-SEAT-ATTESTATION-DESIGN.md, accepted): the
 * COMPANY ADMIN seat-attestation route. Company admins only, for their OWN company:
 *
 *   GET  /api/salesnav/seat-attestation?companyId=<uuid>
 *        -> { members: [{ accountKey, label, state, mechanism, verifiedAt, expiresAt, evidenceRef, dailyAllocation, suspended,
 *                         currency? }],   (G F1 on §3: on a verified seat - 'current' | 'agreement_lapsed' |
 *                         'wording_changed' | 'unreadable', the run gate's own seat-evidence adapter asked now)
 *             agreement: { accepted, state, agreementVersion },          (TPIG's decision for Sales Navigator, now)
 *             attestationText: { version, text, sha256 } | null,         (the wording the server will check; null +
 *             attestationTextUnavailable: <reason> while no approved seat_attestation section exists)
 *             defaults: { termDays: 365, maxTermDays: 400 } }
 *   POST /api/salesnav/seat-attestation?companyId=<uuid>
 *        { accountKey, action: 'attest' | 'renew', evidenceRef, consentTextVersion, consentTextHash, paidThrough, termDays? }
 *          (paidThrough: REQUIRED, a real UTC calendar day YYYY-MM-DD, today or later; the attestation never outlasts it)
 *        { accountKey, action: 'revoke' }
 *        -> { ok: true, attestation?: { expiresAt, bindingLimit: 'term' | 'paid_through', paidThrough }, eligibility }
 *           |  { error }  (403 FORBIDDEN, 400 INVALID / CONSENT_TEXT_MISMATCH / ACCOUNT_KEY_REQUIRED, 404 NOT_OWNED,
 *           409 NO_RECORD / AGREEMENT_NOT_ACCEPTED / ATTESTATION_TEXT_UNAVAILABLE / SUPER_ADMIN_REVOKED /
 *           EVIDENCE_HISTORY_FULL, 422 NEW_EVIDENCE_REQUIRED, 503 UNREADABLE / WRITE_FAILED / EVIDENCE_NOT_RECORDED)
 *
 * Two server-side checks, both from the session, before anything is read or written:
 *   1. requireTenant (TenantGuard.requireTenantAccess): the caller belongs to companyId;
 *   2. resolveAllowanceActor (G-2): the caller's role IN THAT COMPANY is COMPANY_ADMIN (a member, a Super Admin, a
 *      synthetic principal -> 403). A role anywhere in the request is ignored.
 * A Super Admin records evidence on its own route (/api/super-admin/salesnav-seat-evidence), never here.
 *
 * Walk gap 4 (CT 2026-12-12): THE LINKEDIN MEMBER ID NEVER LEAVES THE SERVER on this Company Admin surface - an account is
 * its opaque per-company accountKey + a last-4 label (services/salesNav/accountKey.ts, the allocation route's scheme). A
 * write maps the key back over THIS company's own accounts (unknown -> 404 NOT_OWNED); a raw memberId, or no / a malformed
 * key, is 400 ACCOUNT_KEY_REQUIRED, nothing read or written.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../security/TenantGuard';
import { requireAdminRateLimit } from '../../services/requestAccessService';
import { resolveAllowanceActor, type AllowanceActorDeps } from '../../services/salesNav/allowanceActor';
import {
  attestSeat, DEFAULT_SEAT_ATTESTATION_DAYS, listSeatEligibility, MAX_SEAT_EVIDENCE_DAYS, readMemberSubscriptionEligibility,
  revokeSeatEvidence, SALESNAV_TPIG_PROVIDER, type DecideAgreement,
} from '../../services/salesNav/allowancePolicy';
import { isAccountKey, memberForAccountKey, storedAccountRef } from '../../services/salesNav/accountKey';
import { seatAttestationText } from '../../services/salesNav/seatAttestationText';
import { seatEvidenceSubscriptionPort } from '../../services/salesNav/seatEvidence';
import type { MemberSubscriptionEligibilityPort } from '../../services/salesNav/accountEligibilityGate';
import type { AgreementCatalogue } from '../../services/tpig/agreementCatalogue';
import type { SalesNavStoreDeps } from '../../services/salesNav/store';

export interface SeatAttestationDeps extends AllowanceActorDeps {
  readonly store?: SalesNavStoreDeps;
  /** The tenant gate (default TenantGuard.requireTenantAccess). Answers the response itself when it returns null. */
  readonly requireTenant?: (req: NextApiRequest, res: NextApiResponse, companyId: string) => Promise<{ userId: string } | null>;
  readonly decideAgreement?: DecideAgreement;
  readonly rateLimit?: (req: NextApiRequest, res: NextApiResponse) => Promise<boolean>;
  /** §3: the agreement catalogue the attestation wording comes from (default: the repository's). Tests only. */
  readonly catalogue?: AgreementCatalogue;
  /** G F1: the seat-evidence port asked for each verified seat's currency (default: seatEvidence's, over this store). */
  readonly subscription?: MemberSubscriptionEligibilityPort;
}
export type SeatCurrency = 'current' | 'agreement_lapsed' | 'wording_changed' | 'unreadable';
function currencyOf(a: unknown): SeatCurrency {
  const e = (a && typeof a === 'object' ? a : {}) as { state?: unknown; reason?: unknown };
  if (e.state === 'verified') return 'current';
  if (e.reason === 'attestation_agreement_lapsed') return 'agreement_lapsed';
  if (e.reason === 'attestation_wording_changed') return 'wording_changed';
  return 'unreadable';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS: Record<string, number> = { FORBIDDEN: 403, INVALID: 400, CONSENT_TEXT_MISMATCH: 400, NOT_OWNED: 404, NO_RECORD: 409,
  AGREEMENT_NOT_ACCEPTED: 409, ATTESTATION_TEXT_UNAVAILABLE: 409, EVIDENCE_NOT_RECORDED: 503, SUPER_ADMIN_REVOKED: 409, EVIDENCE_HISTORY_FULL: 409, NEW_EVIDENCE_REQUIRED: 422,
  UNREADABLE: 503, WRITE_FAILED: 503 };
const defaultDecide: DecideAgreement = async (req) => (await import('../../services/tpig/governanceService')).decideIntegrationAgreement(req);
const defaultTenant = async (req: NextApiRequest, res: NextApiResponse, companyId: string) => {
  const g = await requireTenantAccess(req, res, companyId);
  return g ? { userId: g.userId } : null;
};

export async function seatAttestationHandler(req: NextApiRequest, res: NextApiResponse, deps: SeatAttestationDeps = {}) {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'METHOD_NOT_ALLOWED' });
  const limited = deps.rateLimit ?? ((q: NextApiRequest, r: NextApiResponse) => requireAdminRateLimit(q, r, 'rl:salesnav:seat-attestation', 30, 60));
  if (!(await limited(req, res))) return;
  const companyId = String(req.query?.companyId ?? '').trim();
  if (!UUID.test(companyId)) return res.status(400).json({ error: 'COMPANY_REQUIRED' });

  const tenant = await (deps.requireTenant ?? defaultTenant)(req, res, companyId);
  if (!tenant) return;                                                  // 401 / 403 already answered
  const actor = await resolveAllowanceActor(req, res, { organizationId: companyId }, deps);
  if (!actor) return;                                                   // 401 / 403 / 503 already answered
  if (actor.role !== 'company_admin') return res.status(403).json({ error: 'COMPANY_ADMIN_REQUIRED' });
  const store = deps.store ?? {};
  const decideAgreement = deps.decideAgreement ?? defaultDecide;

  if (req.method === 'GET') {
    const listed = await listSeatEligibility(companyId, store);
    if (listed === 'unreadable') return res.status(503).json({ error: 'UNREADABLE' });
    // G F1 on §3: a verified seat says whether it still COUNTS - the run gate's own adapter, asked now - so a lapsed
    // attestation shows "Lapsed, renew" and never a plain "Attested"
    const port = deps.subscription ?? seatEvidenceSubscriptionPort(store, undefined, decideAgreement, deps.catalogue);
    const members = [];
    for (const { memberId, ...m } of listed) {
      // walk gap 4: the account by key + label - the member id stays here
      const row = { ...storedAccountRef(companyId, memberId), ...m };                // G F8: the canonical key
      if (m.state !== 'verified') { members.push(row); continue; }
      let a: unknown;
      try { a = await port.readMemberSubscriptionEligibility(companyId, memberId); } catch { a = null; }
      members.push({ ...row, currency: currencyOf(a) });
    }
    let agreement: { accepted: boolean; state: string; agreementVersion: string | null };
    try {
      const d = await decideAgreement({ organizationId: companyId, providerKey: SALESNAV_TPIG_PROVIDER });
      agreement = { accepted: d.allowed === true && typeof d.consentRecordId === 'string', state: String(d.state), agreementVersion: d.agreementVersion ?? null };
    } catch { agreement = { accepted: false, state: 'unreadable', agreementVersion: null }; }
    // §3: the wording IS the approved SN agreement's seat_attestation section - or nothing (never a draft / placeholder)
    const wording = seatAttestationText(deps.catalogue);
    return res.status(200).json({
      members, agreement,
      attestationText: wording.status === 'ok' ? { version: wording.version, text: wording.text, sha256: wording.sha256 } : null,
      ...(wording.status === 'ok' ? {} : { attestationTextUnavailable: wording.reason }),
      defaults: { termDays: DEFAULT_SEAT_ATTESTATION_DAYS, maxTermDays: MAX_SEAT_EVIDENCE_DAYS },
    });
  }

  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  // walk gap 4: the account by its opaque key, mapped back over THIS company's own accounts; never a raw member id
  if (body.memberId !== undefined || !isAccountKey(body.accountKey)) return res.status(400).json({ error: 'ACCOUNT_KEY_REQUIRED' });
  let owned;
  try { owned = await listSeatEligibility(companyId, store); } catch { owned = 'unreadable' as const; }
  if (owned === 'unreadable') return res.status(503).json({ error: 'UNREADABLE' });
  const memberId = memberForAccountKey(companyId, body.accountKey, owned.map((m) => m.memberId));
  if (!memberId) return res.status(404).json({ error: 'NOT_OWNED' });
  let r;
  if (body.action === 'attest' || body.action === 'renew') {
    r = await attestSeat(actor, {
      organizationId: companyId, memberId, evidenceRef: body.evidenceRef as string,
      consentTextVersion: body.consentTextVersion as string, consentTextHash: body.consentTextHash as string,
      termDays: body.termDays === undefined ? undefined : body.termDays as number, mustExist: body.action === 'renew',
      // CT D-B: REQUIRED - the seat's paid-through date (the attestation never outlasts it)
      paidThrough: body.paidThrough as string,
    }, { ...store, decideAgreement, ...(deps.catalogue !== undefined ? { catalogue: deps.catalogue } : {}) });
  } else if (body.action === 'revoke') {
    r = await revokeSeatEvidence(actor, { organizationId: companyId, memberId }, store);
  } else {
    return res.status(400).json({ error: 'INVALID_ACTION' });
  }
  if (r.ok !== true) return res.status(STATUS[r.error] ?? 500).json({ error: r.error });
  // CT D-B: report which limit decided the expiry (term or the seat's paid-through date) - an attest / renew only
  const attestation = 'bindingLimit' in r ? { expiresAt: r.expiresAt, bindingLimit: r.bindingLimit, paidThrough: r.paidThrough } : undefined;
  return res.status(200).json({ ok: true, ...(attestation ? { attestation } : {}), eligibility: await readMemberSubscriptionEligibility(companyId, memberId, store) });
}
