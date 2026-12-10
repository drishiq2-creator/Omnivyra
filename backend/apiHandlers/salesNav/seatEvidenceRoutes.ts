/**
 * G-4: the minimal Super Admin SEAT-EVIDENCE tool (owner decision 2026-12-04: Super Admin seat evidence is the
 * Sales Navigator subscription mechanism). Nothing else writes eligibility, so without this no account can read.
 *
 *   GET  /api/super-admin/salesnav-seat-evidence?companyId=<uuid>
 *        -> { members: [{ memberId, state, verifiedAt, expiresAt, evidenceRef, dailyAllocation, suspended }],
 *             entitlement: { state: entitled | not_entitled | unreadable, entitlementDaily, suspended } }
 *   POST /api/super-admin/salesnav-seat-evidence
 *        { companyId, memberId, action: 'record' | 'renew' | 'revoke', evidenceRef?, expiresAt? }
 *        -> { ok: true, eligibility: { state, mechanism, verifiedAt, expiresAt } }
 *        { companyId, action: 'set_entitlement', entitlementDaily } | { companyId, action: 'revoke_entitlement' }
 *        -> { ok: true, entitlement }   (owner 2026-12-04: no entitlement = the company reads nothing, fail closed)
 *        { companyId, action: 'set_policy', defaultDaily, maxDaily }
 *        -> { ok: true, policy }   (integration 2026-12-04: the GLOBAL central policy for eligible Sales Navigator
 *           accounts - a NEW effective-dated row through C's setCentralPolicy; 0 <= default <= max <= 200; the
 *           database audits it. companyId only resolves the Super Admin actor; the policy applies to every company.)
 *   GET also returns policy: { state: set | default, defaultDaily, maxDaily, effectiveFrom } (default = no row: the
 *   database applies 200 / 200, 20270316000050).
 *
 * Super Admin ONLY, resolved on the SERVER from the session (G-2, allowanceActor.resolveAllowanceActor over the
 * existing role lookup); a role anywhere in the request is ignored. memberId is the opaque canonical LinkedIn id (no
 * names: this is a trusted Omnivyra surface, but no person data is needed). Every write is audited by the database.
 * Acceptance of seat evidence is NOT provider authorisation: the legal stops and TPIG still decide first.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { requireAdminRateLimit } from '../../services/requestAccessService';
import { resolveAllowanceActor, type AllowanceActorDeps } from '../../services/salesNav/allowanceActor';
import {
  listSeatEligibility, readCentralPolicy, readCompanyEntitlement, readMemberSubscriptionEligibility, recordSeatEvidence,
  revokeCompanyEntitlement, revokeSeatEvidence, setCentralPolicy, setCompanyAllowance,
} from '../../services/salesNav/allowancePolicy';
import { canonicalMemberId } from '../../services/salesNav/contract';
import type { SalesNavStoreDeps } from '../../services/salesNav/store';

export interface SeatEvidenceDeps extends AllowanceActorDeps {
  readonly store?: SalesNavStoreDeps;
  readonly rateLimit?: (req: NextApiRequest, res: NextApiResponse) => Promise<boolean>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// G-SNDA-D1 D-3: NEW_EVIDENCE_REQUIRED (a revoked record re-recorded with the same reference or expiry) is 422
// G-SNDA-D3 Q2: EVIDENCE_HISTORY_FULL (the 100-reference cap; a DBA must archive the history) is 409
const STATUS: Record<string, number> = { FORBIDDEN: 403, INVALID: 400, OUT_OF_BOUNDS: 400, NOT_OWNED: 404, NO_RECORD: 409,
  EVIDENCE_HISTORY_FULL: 409, NEW_EVIDENCE_REQUIRED: 422, UNREADABLE: 503, WRITE_FAILED: 503 };

export async function seatEvidenceHandler(req: NextApiRequest, res: NextApiResponse, deps: SeatEvidenceDeps = {}) {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'METHOD_NOT_ALLOWED' });
  const limited = deps.rateLimit ?? ((q: NextApiRequest, r: NextApiResponse) => requireAdminRateLimit(q, r, 'rl:super-admin:salesnav-seat-evidence', 30, 60));
  if (!(await limited(req, res))) return;
  const store = deps.store ?? {};
  const body = (req.method === 'POST' && req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const companyId = String((req.method === 'GET' ? req.query?.companyId : body.companyId) ?? '').trim();
  if (!UUID.test(companyId)) return res.status(400).json({ error: 'COMPANY_REQUIRED' });

  const actor = await resolveAllowanceActor(req, res, { organizationId: companyId }, deps);
  if (!actor) return;                                                   // 401 / 403 / 503 already answered
  if (actor.role !== 'super_admin') return res.status(403).json({ error: 'SUPER_ADMIN_REQUIRED' });

  if (req.method === 'GET') {
    const members = await listSeatEligibility(companyId, store);
    if (members === 'unreadable') return res.status(503).json({ error: 'UNREADABLE' });
    const entitlement = await readCompanyEntitlement(companyId, store);
    if (entitlement.state === 'unreadable') return res.status(503).json({ error: 'UNREADABLE' });
    const policy = await readCentralPolicy(store);
    if (policy === 'unreadable') return res.status(503).json({ error: 'UNREADABLE' });
    return res.status(200).json({ members, entitlement, policy });
  }

  // the GLOBAL central policy (eligible Sales Navigator accounts): C's writer, the same resolved Super Admin, audited
  if (body.action === 'set_policy') {
    const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
    if (!isInt(body.defaultDaily) || !isInt(body.maxDaily)) return res.status(400).json({ error: 'OUT_OF_BOUNDS' });
    const p = await setCentralPolicy(actor, { category: 'sales_navigator', defaultDaily: body.defaultDaily, maxDaily: body.maxDaily }, store);
    if (p.ok !== true) return res.status(STATUS[p.error] ?? 500).json({ error: p.error });
    const policy = await readCentralPolicy(store);
    return res.status(200).json({ ok: true, policy: policy === 'unreadable' ? null : policy });
  }

  // the COMPANY entitlement (no member): set / update, or revoke - the same resolved Super Admin, audited by the database
  if (body.action === 'set_entitlement' || body.action === 'revoke_entitlement') {
    const e = body.action === 'set_entitlement'
      ? (typeof body.entitlementDaily === 'number'
        ? await setCompanyAllowance(actor, { organizationId: companyId, entitlementDaily: body.entitlementDaily }, store)
        : { ok: false as const, error: 'OUT_OF_BOUNDS' as const })
      : await revokeCompanyEntitlement(actor, { organizationId: companyId }, store);
    if (e.ok !== true) return res.status(STATUS[e.error] ?? 500).json({ error: e.error });
    return res.status(200).json({ ok: true, entitlement: await readCompanyEntitlement(companyId, store) });
  }

  const memberId = canonicalMemberId(body.memberId);
  if (!memberId) return res.status(400).json({ error: 'INVALID_MEMBER' });
  const action = body.action;
  let r;
  if (action === 'record' || action === 'renew') {
    r = await recordSeatEvidence(actor, {
      organizationId: companyId, memberId, evidenceRef: body.evidenceRef as string, expiresAt: body.expiresAt as string,
      mustExist: action === 'renew',
    }, store);
  } else if (action === 'revoke') {
    r = await revokeSeatEvidence(actor, { organizationId: companyId, memberId }, store);
  } else {
    return res.status(400).json({ error: 'INVALID_ACTION' });
  }
  if (r.ok !== true) return res.status(STATUS[r.error] ?? 500).json({ error: r.error });
  return res.status(200).json({ ok: true, eligibility: await readMemberSubscriptionEligibility(companyId, memberId, store) });
}
