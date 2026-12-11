/**
 * SN B1 (owner brief 2026-12-08 §4 "do not accept draft or unapproved agreement text"; gap analysis §2(c)):
 *   (a) recordSalesNavAck refuses while the LinkedIn notice's wording status is not final (today 'placeholder'):
 *       code notice_not_final, nothing written; POST /api/salesnav/ack answers 409 NOTICE_NOT_FINAL.
 *   (b) attestSeat refuses while the seat-attestation wording is not approved (seatAttestationText status, today
 *       'proposed'): ATTESTATION_TEXT_NOT_APPROVED, nothing written; the route answers 409.
 * This DELIBERATELY blocks Company Admin seat attestation until counsel approves the wording. The Super Admin
 * seat-evidence path (recordSeatEvidence, /api/super-admin/salesnav-seat-evidence) does not use that wording and is
 * unaffected (control below).
 * Each refusal first asserts its scenario exists (the repository status really is non-final) and has an accepted control.
 */
import { createHash } from 'crypto';
import {
  noticeIsFinal, recordSalesNavAck, SALESNAV_RESTRICTION_ACK, SalesNavAckRefused,
} from '../../services/salesNav/restrictionAck';
import { ackHandler, type SalesNavUiDeps } from '../../apiHandlers/salesNav/uiRoutes';
import { attestSeat, recordSeatEvidence } from '../../services/salesNav/allowancePolicy';
import { resolveAllowanceActor, type ResolvedAllowanceActor } from '../../services/salesNav/allowanceActor';
import * as attestationText from '../../services/salesNav/seatAttestationText';
import { seatAttestationHandler, type SeatAttestationDeps } from '../../apiHandlers/salesNav/seatAttestationRoutes';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const M1 = 'ACoAAAapprovalTest01';
const SUPER_ID = '00000000-0000-4000-8000-00000000aaaa';
const ADMIN_ID = '00000000-0000-4000-8000-00000000bbbb';
const NOW = new Date('2026-12-08T12:00:00Z');
const CONSENT = '11111111-1111-4111-8111-111111111111';
const TEXT_HASH = createHash('sha256').update(attestationText.SALESNAV_SEAT_ATTESTATION_TEXT, 'utf8').digest('hex');
const ctx = { organizationId: ORG, initiatedBy: ADMIN_ID };
const shown = { transport: 'extension' as const, shownVersion: SALESNAV_RESTRICTION_ACK.version, shownTextSha256: SALESNAV_RESTRICTION_ACK.textSha256 };

function resFor() { const r: any = { _status: 0, _json: undefined }; r.status = (c: number) => { r._status = c; return r; }; r.json = (b: unknown) => { r._json = b; return r; }; r.setHeader = () => {}; return r; }
const reqFor = (body: unknown = {}, method = 'POST') => ({ method, query: { companyId: ORG }, body, headers: {} } as any);

describe('(a) the LinkedIn notice must be FINAL to be acknowledged', () => {
  it('the repository notice is a placeholder -> recordSalesNavAck refuses notice_not_final, NOTHING written', async () => {
    // the scenario EXISTS: the notice in force is not final
    expect(SALESNAV_RESTRICTION_ACK.status).toBe('placeholder');
    expect(noticeIsFinal(SALESNAV_RESTRICTION_ACK.status)).toBe(false);
    const record = jest.fn(async () => ({}) as never);
    await expect(recordSalesNavAck(ctx, shown, { record })).rejects.toEqual(new SalesNavAckRefused('notice_not_final'));
    expect(record).not.toHaveBeenCalled();
  });

  it.each(['draft', 'counsel_review', 'FINAL', ' final', ''])('status %p is not final -> refused', async (status) => {
    const record = jest.fn(async () => ({}) as never);
    await expect(recordSalesNavAck(ctx, shown, { record, notice: { ...SALESNAV_RESTRICTION_ACK, status } }))
      .rejects.toEqual(new SalesNavAckRefused('notice_not_final'));
    expect(record).not.toHaveBeenCalled();
  });

  it.each(['final', 'approved'])('CONTROL: status %p -> recorded with that status', async (status) => {
    const record = jest.fn(async () => ({}) as never);
    expect(await recordSalesNavAck(ctx, shown, { record, notice: { ...SALESNAV_RESTRICTION_ACK, status } }))
      .toEqual({ acceptedVersion: SALESNAV_RESTRICTION_ACK.version });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ metadata: { text_sha256: SALESNAV_RESTRICTION_ACK.textSha256, wording_status: status } }));
  });

  // SN switch-on P2 commit 2 (CT D1) - NAMED CONTRACT CHANGE: POST /ack is retired. Was 409 NOTICE_NOT_FINAL (the route
  // reached the real recorder, which refused the placeholder); now the route answers 410 before any recorder.
  it('POST /ack: a Company Admin acknowledging the placeholder notice -> 410 ACK_REPLACED_BY_AGREEMENT, nothing written', async () => {
    const deps: SalesNavUiDeps = {
      requireTenant: (async () => ({ userId: ADMIN_ID })) as never,
      userCompanyRole: async () => ({ role: 'COMPANY_ADMIN' as never, userId: ADMIN_ID }),
      legalCleared: () => true,
    };
    const res = resFor();
    await ackHandler(reqFor(shown), res, deps);
    expect([res._status, res._json]).toEqual([410, { error: 'ACK_REPLACED_BY_AGREEMENT' }]);
  });
});

describe('(b) the seat-attestation wording must be APPROVED to attest', () => {
  const decision = async () => ({
    allowed: true, state: 'current', providerKey: 'salesnav:linkedin_sales_navigator', agreementId: 'a', agreementVersion: 'v1',
    acceptedVersion: 'v1', consentRecordId: CONSENT, acceptedAt: NOW.toISOString(), graceEndsAt: null, missingScopes: [],
  }) as any;
  async function actor(role: 'SUPER_ADMIN' | 'COMPANY_ADMIN') {
    return resolveAllowanceActor(reqFor(), resFor(), { organizationId: ORG },
      { userCompanyRole: async () => ({ role, userId: role === 'SUPER_ADMIN' ? SUPER_ID : ADMIN_ID }) }) as Promise<ResolvedAllowanceActor>;
  }
  async function env() {
    const db = fakeDb();
    const store = { table: db.table, now: () => NOW };
    await bindSalesNavMember({ organizationId: ORG, initiatedBy: 'u' }, 'extension', M1, store);
    return { db, store };
  }
  const ATTEST = { organizationId: ORG, memberId: M1, evidenceRef: 'CA-SEAT-1', consentTextVersion: attestationText.SALESNAV_SEAT_ATTESTATION_TEXT_VERSION, consentTextHash: TEXT_HASH };

  it('the wording has an exported status, today "proposed" (PROPOSED wording, pending counsel)', () => {
    expect((attestationText as Record<string, unknown>).SALESNAV_SEAT_ATTESTATION_TEXT_STATUS).toBe('proposed');
    expect(attestationText.SALESNAV_SEAT_ATTESTATION_TEXT).toMatch(/PROPOSED/);
  });

  it('a Company Admin attesting under the proposed wording -> ATTESTATION_TEXT_NOT_APPROVED, NOTHING written', async () => {
    const e = await env();
    const a = await actor('COMPANY_ADMIN');
    // the scenario EXISTS: a real Company Admin actor, an owned account, a current agreement, the server's own text
    expect(a.role).toBe('company_admin');
    expect(await attestSeat(a, ATTEST, { ...e.store, decideAgreement: decision })).toEqual({ ok: false, error: 'ATTESTATION_TEXT_NOT_APPROVED' });
    expect(e.db.t.salesnav_account_eligibility ?? []).toHaveLength(0);
  });

  it('CONTROL: the same attestation with the wording approved -> recorded', async () => {
    const e = await env();
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST, { ...e.store, decideAgreement: decision, attestationTextStatus: 'approved' } as never)).toEqual({ ok: true });
    expect(e.db.t.salesnav_account_eligibility).toHaveLength(1);
  });

  it('the route answers 409 ATTESTATION_TEXT_NOT_APPROVED (default status), nothing written', async () => {
    const e = await env();
    const deps: SeatAttestationDeps = {
      store: e.store, requireTenant: async () => ({ userId: ADMIN_ID }), decideAgreement: decision, rateLimit: async () => true,
      userCompanyRole: async () => ({ role: 'COMPANY_ADMIN' as never, userId: ADMIN_ID }),
    };
    const res = resFor();
    await seatAttestationHandler(reqFor({ memberId: M1, action: 'attest', evidenceRef: 'CA-SEAT-1',
      consentTextVersion: attestationText.SALESNAV_SEAT_ATTESTATION_TEXT_VERSION, consentTextHash: TEXT_HASH }), res, deps);
    expect([res._status, res._json]).toEqual([409, { error: 'ATTESTATION_TEXT_NOT_APPROVED' }]);
    expect(e.db.t.salesnav_account_eligibility ?? []).toHaveLength(0);
  });

  it('CONTROL: the Super Admin seat-evidence path is NOT affected by the wording status', async () => {
    const e = await env();
    expect(await recordSeatEvidence(await actor('SUPER_ADMIN'), { organizationId: ORG, memberId: M1, evidenceRef: 'SA-1', expiresAt: new Date(NOW.getTime() + 30 * 86400_000).toISOString() }, e.store))
      .toEqual({ ok: true });
    expect(e.db.t.salesnav_account_eligibility).toHaveLength(1);
  });
});
