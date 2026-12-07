/**
 * 060 (owner D-3 changed 2026-12-04; design round32/SN-COMPANY-ADMIN-SEAT-ATTESTATION-DESIGN.md, accepted): the
 * COMPANY ADMIN seat-attestation route. Company admins only, for their OWN company:
 *
 *   GET  /api/salesnav/seat-attestation?companyId=<uuid>
 *        -> { members: [{ memberId, state, mechanism, verifiedAt, expiresAt, evidenceRef, dailyAllocation, suspended }],
 *             agreement: { accepted, state, agreementVersion },          (TPIG's decision for Sales Navigator, now)
 *             attestationText: { version, text, sha256 },                (the wording the server will check)
 *             defaults: { termDays: 365, maxTermDays: 400 } }
 *   POST /api/salesnav/seat-attestation?companyId=<uuid>
 *        { memberId, action: 'attest' | 'renew', evidenceRef, consentTextVersion, consentTextHash, termDays? }
 *        { memberId, action: 'revoke' }
 *        -> { ok: true, eligibility }  |  { error }  (403 FORBIDDEN, 400 INVALID / CONSENT_TEXT_MISMATCH, 404 NOT_OWNED,
 *           409 NO_RECORD / AGREEMENT_NOT_ACCEPTED / SUPER_ADMIN_REVOKED / EVIDENCE_HISTORY_FULL,
 *           422 NEW_EVIDENCE_REQUIRED, 503 UNREADABLE / WRITE_FAILED)
 *
 * Two server-side checks, both from the session, before anything is read or written:
 *   1. requireTenant (TenantGuard.requireTenantAccess): the caller belongs to companyId;
 *   2. resolveAllowanceActor (G-2): the caller's role IN THAT COMPANY is COMPANY_ADMIN (a member, a Super Admin, a
 *      synthetic principal -> 403). A role anywhere in the request is ignored.
 * A Super Admin records evidence on its own route (/api/super-admin/salesnav-seat-evidence), never here.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireTenantAccess } from '../../security/TenantGuard';
import { requireAdminRateLimit } from '../../services/requestAccessService';
import { resolveAllowanceActor, type AllowanceActorDeps } from '../../services/salesNav/allowanceActor';
import {
  attestSeat, DEFAULT_SEAT_ATTESTATION_DAYS, listSeatEligibility, MAX_SEAT_EVIDENCE_DAYS, readMemberSubscriptionEligibility,
  revokeSeatEvidence, SALESNAV_TPIG_PROVIDER, type DecideAgreement,
} from '../../services/salesNav/allowancePolicy';
import { canonicalMemberId } from '../../services/salesNav/contract';
import {
  SALESNAV_SEAT_ATTESTATION_TEXT, SALESNAV_SEAT_ATTESTATION_TEXT_VERSION, seatAttestationTextSha256,
} from '../../services/salesNav/seatAttestationText';
import type { SalesNavStoreDeps } from '../../services/salesNav/store';

export interface SeatAttestationDeps extends AllowanceActorDeps {
  readonly store?: SalesNavStoreDeps;
  /** The tenant gate (default TenantGuard.requireTenantAccess). Answers the response itself when it returns null. */
  readonly requireTenant?: (req: NextApiRequest, res: NextApiResponse, companyId: string) => Promise<{ userId: string } | null>;
  readonly decideAgreement?: DecideAgreement;
  readonly rateLimit?: (req: NextApiRequest, res: NextApiResponse) => Promise<boolean>;
  /** SN B1: the attestation wording status (default: seatAttestationText.SALESNAV_SEAT_ATTESTATION_TEXT_STATUS). Tests only. */
  readonly attestationTextStatus?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS: Record<string, number> = { FORBIDDEN: 403, INVALID: 400, CONSENT_TEXT_MISMATCH: 400, NOT_OWNED: 404, NO_RECORD: 409,
  AGREEMENT_NOT_ACCEPTED: 409, ATTESTATION_TEXT_NOT_APPROVED: 409, SUPER_ADMIN_REVOKED: 409, EVIDENCE_HISTORY_FULL: 409, NEW_EVIDENCE_REQUIRED: 422,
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
    const members = await listSeatEligibility(companyId, store);
    if (members === 'unreadable') return res.status(503).json({ error: 'UNREADABLE' });
    let agreement: { accepted: boolean; state: string; agreementVersion: string | null };
    try {
      const d = await decideAgreement({ organizationId: companyId, providerKey: SALESNAV_TPIG_PROVIDER });
      agreement = { accepted: d.allowed === true && typeof d.consentRecordId === 'string', state: String(d.state), agreementVersion: d.agreementVersion ?? null };
    } catch { agreement = { accepted: false, state: 'unreadable', agreementVersion: null }; }
    return res.status(200).json({
      members, agreement,
      attestationText: { version: SALESNAV_SEAT_ATTESTATION_TEXT_VERSION, text: SALESNAV_SEAT_ATTESTATION_TEXT, sha256: seatAttestationTextSha256() },
      defaults: { termDays: DEFAULT_SEAT_ATTESTATION_DAYS, maxTermDays: MAX_SEAT_EVIDENCE_DAYS },
    });
  }

  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const memberId = canonicalMemberId(body.memberId);
  if (!memberId) return res.status(400).json({ error: 'INVALID_MEMBER' });
  let r;
  if (body.action === 'attest' || body.action === 'renew') {
    r = await attestSeat(actor, {
      organizationId: companyId, memberId, evidenceRef: body.evidenceRef as string,
      consentTextVersion: body.consentTextVersion as string, consentTextHash: body.consentTextHash as string,
      termDays: body.termDays === undefined ? undefined : body.termDays as number, mustExist: body.action === 'renew',
    }, { ...store, decideAgreement, ...(deps.attestationTextStatus !== undefined ? { attestationTextStatus: deps.attestationTextStatus } : {}) });
  } else if (body.action === 'revoke') {
    r = await revokeSeatEvidence(actor, { organizationId: companyId, memberId }, store);
  } else {
    return res.status(400).json({ error: 'INVALID_ACTION' });
  }
  if (r.ok !== true) return res.status(STATUS[r.error] ?? 500).json({ error: r.error });
  return res.status(200).json({ ok: true, eligibility: await readMemberSubscriptionEligibility(companyId, memberId, store) });
}
