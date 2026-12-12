/**
 * Owner decision 2026-12-04 (D-3 changed): "Company admin attests seats". Design accepted
 * (round32/SN-COMPANY-ADMIN-SEAT-ATTESTATION-DESIGN.md) with the owner's answers: (a) the Company Admin of the OWNING
 * company only - no member self-attestation; (b) a Super Admin revoke is STICKY; (c) a 365-day default, the 400-day
 * cap, and a lapse when the Sales Navigator agreement acceptance is withdrawn or its version changes.
 *
 * Node side here: the service (attestSeat / revokeSeatEvidence by a Company Admin), the read (both mechanisms), the
 * adapter (seatEvidence.ts: both mechanisms; the attestation counts only on an ACTIVE, CURRENT TPIG acceptance ->
 * otherwise attestation_agreement_lapsed), the company-admin route, and the 060 migration pins. The database side
 * (060 CHECKs, trigger, limits) is the PG17 replay C:/omnivyra-archive/tools/snda/snca-replay.sh.
 */
import { createHash } from 'crypto';
import { readFileSync, readdirSync, existsSync } from 'fs';
import { join } from 'path';
import {
  attestSeat, readMemberSubscriptionEligibility, recordSeatEvidence, revokeSeatEvidence,
} from '../../services/salesNav/allowancePolicy';
import { resolveAllowanceActor, type ResolvedAllowanceActor } from '../../services/salesNav/allowanceActor';
import { AUTHORISED_SUBSCRIPTION_MECHANISMS } from '../../services/salesNav/accountEligibility';
import { normaliseSeatEvidence, seatEvidenceSubscriptionPort } from '../../services/salesNav/seatEvidence';
import * as contract from '../../services/salesNav/contract';
import { seatAttestationText } from '../../services/salesNav/seatAttestationText';
import catalogueJson from '../../../config/integration-agreements/catalogue.json';
import { loadAgreementCatalogue } from '../../services/tpig/agreementCatalogue';
import { seatAttestationHandler, type SeatAttestationDeps } from '../../apiHandlers/salesNav/seatAttestationRoutes';
import { accountKeyFor } from '../../apiHandlers/salesNav/allocationRoutes';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { fakeDb } from '../helpers/salesNavFakeDb';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const ORG_B = '00000000-0000-4000-8000-0000000000b2';
const M1 = 'ACoAAAattestTest0001';
const MB = 'ACoAAAattestTest0099';                                  // owned by ORG_B
const SUPER_ID = '00000000-0000-4000-8000-00000000aaaa';
const ADMIN_ID = '00000000-0000-4000-8000-00000000bbbb';
const ADMIN_B_ID = '00000000-0000-4000-8000-00000000cccc';
const MEMBER_ID = '00000000-0000-4000-8000-00000000dddd';
const NOW = new Date('2026-12-04T12:00:00Z');
const CONSENT = '11111111-1111-4111-8111-111111111111';
const inDays = (d: number) => new Date(NOW.getTime() + d * 86400_000).toISOString();
// SN §3 (NAMED): the wording is the APPROVED SN agreement's seat_attestation section. The repository's SN agreement is a
// draft, so these cases inject an approved TEST catalogue (version 'v1', the decision double's version).
const ATT_CAT = loadAgreementCatalogue(catalogueJson as never, [
  { agreementId: 'tpig-general', kind: 'general', providerKey: null, version: 'g-1', status: 'approved', publishedAt: '2026-12-01T00:00:00.000Z',
    material: true, title: 'General', sections: [{ heading: 'S', body: 'General terms.' }], scopes: [] },
  { agreementId: 'provider-salesnav-linkedin_sales_navigator', kind: 'provider', providerKey: 'salesnav:linkedin_sales_navigator', version: 'v1',
    status: 'approved', publishedAt: '2026-12-01T00:00:00.000Z', material: true, title: 'Sales Navigator (TEST)', scopes: ['page_transfer'],
    sections: [{ heading: 'Transfer', body: 'Pages are transferred.' },
      { heading: 'Seat attestation', body: 'I confirm the named account holds a paid Sales Navigator seat our company may use.', role: 'seat_attestation' }] },
] as never);
const WORDING = seatAttestationText(ATT_CAT) as { status: 'ok'; text: string; sha256: string; version: string };
// G F2 on §3 (NAMED contract change): the hash input is "<role>\n" + the text shown (the role is attested too)
const TEXT_HASH = createHash('sha256').update(`seat_attestation\n${WORDING.text}`, 'utf8').digest('hex');
const TEXT_VERSION = WORDING.version;
/** CT D-B: paidThrough is REQUIRED; far beyond every term used here, so the TERM binds (expiries unchanged). */
const PAID_THROUGH = '2028-12-31';

/** A TPIG decision double (governanceService.decideIntegrationAgreement's shape). */
const decision = (over: Record<string, unknown> = {}) => ({
  allowed: true, state: 'current', providerKey: 'salesnav:linkedin_sales_navigator', agreementId: 'provider-salesnav-linkedin_sales_navigator',
  agreementVersion: 'v1', acceptedVersion: 'v1', consentRecordId: CONSENT, acceptedAt: inDays(-1), graceEndsAt: null, missingScopes: [], ...over,
});
function reqFor() { return { method: 'POST', query: {}, body: {}, headers: {} } as any; }
function resFor() { const r: any = { _status: 0, _json: undefined }; r.status = (c: number) => { r._status = c; return r; }; r.json = (b: unknown) => { r._json = b; return r; }; r.setHeader = () => {}; return r; }
async function actor(role: 'SUPER_ADMIN' | 'COMPANY_ADMIN' | 'CONTENT_CREATOR', org = ORG, userId = role === 'SUPER_ADMIN' ? SUPER_ID : org === ORG ? ADMIN_ID : ADMIN_B_ID) {
  return resolveAllowanceActor(reqFor(), resFor(), { organizationId: org }, { userCompanyRole: async () => ({ role, userId }) }) as Promise<ResolvedAllowanceActor>;
}
async function env(decide = async () => decision()) {
  const db = fakeDb();
  const store = { table: db.table, now: () => NOW };
  await bindSalesNavMember({ organizationId: ORG, initiatedBy: 'u' }, 'extension', M1, store);
  await bindSalesNavMember({ organizationId: ORG_B, initiatedBy: 'u2' }, 'extension', MB, store);
  // SN §3: the wording comes from the injected approved TEST catalogue (the refusal without one: snSeatAttestationSection)
  return { db, deps: { ...store, decideAgreement: decide, catalogue: ATT_CAT } as any };
}
const ATTEST = (over: Record<string, unknown> = {}) => ({
  organizationId: ORG, memberId: M1, evidenceRef: 'CA-SEAT-1', consentTextVersion: TEXT_VERSION, consentTextHash: TEXT_HASH, paidThrough: PAID_THROUGH, ...over,
});

describe('the mechanism, the text, the refusal word', () => {
  it('both mechanisms are authorised; the attestation counts only through the adapter', () => {
    expect([...AUTHORISED_SUBSCRIPTION_MECHANISMS].sort()).toEqual(['company_admin_seat_attestation', 'super_admin_seat_evidence']);
    expect((contract as any).SALESNAV_COMPANY_ADMIN_ATTESTATION_MECHANISM).toBe('company_admin_seat_attestation');
    expect(contract.SALESNAV_ALLOWANCE_REFUSALS).toContain('attestation_agreement_lapsed');
  });
  // SN §3 (NAMED): was "PROPOSED wording, sn-seat-attest-v<n>" - now the approved agreement section, hashed by the server
  // G F2 on §3 (NAMED): the version is the section hash alone - sn-att.<12 hex> (no agreement version)
  it('the attestation text is the agreement section, versioned sn-att.<12 hex> and hashed by the server', () => {
    expect(WORDING.status).toBe('ok');
    expect(TEXT_VERSION).toMatch(/^sn-att\.[0-9a-f]{12}$/);
    expect(WORDING.sha256).toBe(TEXT_HASH);
    expect(WORDING.text).toBe('Seat attestation\n\nI confirm the named account holds a paid Sales Navigator seat our company may use.');
  });
});

describe('attestSeat: the Company Admin of the OWNING company only (owner (a))', () => {
  it('records the attestation: mechanism, the resolved admin, the TPIG acceptance, the text version + hash, 365 days by default', async () => {
    const e = await env();
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST(), e.deps)).toMatchObject({ ok: true });
    expect(e.db.t.salesnav_account_eligibility[0]).toMatchObject({
      organization_id: ORG, member_id: M1, mechanism: 'company_admin_seat_attestation', verified_by: ADMIN_ID, updated_by: ADMIN_ID,
      actor_role: 'company_admin', evidence_ref: 'CA-SEAT-1', expires_at: inDays(365), tpig_consent_record_id: CONSENT,
      agreement_version: 'v1', consent_text_version: TEXT_VERSION, consent_text_hash: TEXT_HASH, revoked_by: null,
    });
  });
  it('a Company Admin of ANOTHER company cannot attest (FORBIDDEN), nor a member it does not own (NOT_OWNED)', async () => {
    const e = await env();
    expect(await attestSeat(await actor('COMPANY_ADMIN', ORG_B), ATTEST(), e.deps)).toEqual({ ok: false, error: 'FORBIDDEN' });
    expect(await attestSeat(await actor('COMPANY_ADMIN', ORG_B), ATTEST({ organizationId: ORG_B }), e.deps)).toEqual({ ok: false, error: 'NOT_OWNED' });
    expect(e.db.t.salesnav_account_eligibility).toHaveLength(0);
  });
  it('a MEMBER cannot attest themselves: no actor is resolved for them (403), and nothing is written', async () => {
    const res = resFor();
    expect(await resolveAllowanceActor(reqFor(), res, { organizationId: ORG }, { userCompanyRole: async () => ({ role: 'CONTENT_CREATOR', userId: MEMBER_ID }) })).toBeNull();
    expect(res._status).toBe(403);
  });
  it('a Super Admin does not attest (that is Super Admin EVIDENCE); a FORGED company_admin actor is refused', async () => {
    const e = await env();
    expect(await attestSeat(await actor('SUPER_ADMIN'), ATTEST(), e.deps)).toEqual({ ok: false, error: 'FORBIDDEN' });
    const forged = { userId: ADMIN_ID, role: 'company_admin', organizationId: ORG } as unknown as ResolvedAllowanceActor;
    expect(await attestSeat(forged, ATTEST(), e.deps)).toEqual({ ok: false, error: 'FORBIDDEN' });
    expect(e.db.t.salesnav_account_eligibility).toHaveLength(0);
  });
  it.each([
    ['no acceptance', { allowed: false, state: 'required', consentRecordId: null, acceptedVersion: null }],
    ['a withdrawn acceptance', { allowed: false, state: 'withdrawn' }],
    ['a superseded acceptance (version change)', { allowed: false, state: 'superseded', acceptedVersion: 'v0' }],
    ['a draft agreement', { allowed: false, state: 'draft_agreement' }],
  ])('without an ACTIVE, CURRENT TPIG acceptance (%s) -> AGREEMENT_NOT_ACCEPTED, nothing written', async (_l, over) => {
    const e = await env(async () => decision(over));
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST(), e.deps)).toEqual({ ok: false, error: 'AGREEMENT_NOT_ACCEPTED' });
    expect(e.db.t.salesnav_account_eligibility).toHaveLength(0);
  });
  it('an unreadable TPIG decision -> UNREADABLE (never accepted); control: an immaterial update stays current', async () => {
    const e = await env(async () => decision({ allowed: false, state: 'unreadable' }));
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST(), e.deps)).toEqual({ ok: false, error: 'UNREADABLE' });
    const ok = await env(async () => decision({ state: 'current_immaterial_update', agreementVersion: 'v2', acceptedVersion: 'v1' }));
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST(), ok.deps)).toMatchObject({ ok: true });
    expect(ok.db.t.salesnav_account_eligibility[0].agreement_version).toBe('v1');
  });
  it('the text the admin saw must be the server\'s (version AND hash) -> else CONSENT_TEXT_MISMATCH', async () => {
    const e = await env();
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ consentTextVersion: 'sn-seat-attest-v0' }), e.deps)).toEqual({ ok: false, error: 'CONSENT_TEXT_MISMATCH' });
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ consentTextHash: 'f'.repeat(64) }), e.deps)).toEqual({ ok: false, error: 'CONSENT_TEXT_MISMATCH' });
    expect(e.db.t.salesnav_account_eligibility).toHaveLength(0);
  });
  it('owner (c): the term defaults to 365 days and is capped at 400', async () => {
    const e = await env();
    const A = await actor('COMPANY_ADMIN');
    expect(await attestSeat(A, ATTEST({ termDays: 401 }), e.deps)).toEqual({ ok: false, error: 'INVALID' });
    expect(await attestSeat(A, ATTEST({ termDays: 0 }), e.deps)).toEqual({ ok: false, error: 'INVALID' });
    expect(await attestSeat(A, ATTEST({ termDays: 1.5 }), e.deps)).toEqual({ ok: false, error: 'INVALID' });
    expect(await attestSeat(A, ATTEST({ termDays: 400 }), e.deps)).toMatchObject({ ok: true });                       // control: the cap itself
    expect(e.db.t.salesnav_account_eligibility[0].expires_at).toBe(inDays(400));
  });
  it('the evidence reference follows the 050 rules (no spaces, no @)', async () => {
    const e = await env();
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ evidenceRef: 'jane@example.com' }), e.deps)).toEqual({ ok: false, error: 'INVALID' });
  });
});

describe('owner (b): a Super Admin revoke is STICKY; a Company Admin revoke is not', () => {
  it('a Super Admin revoke cannot be undone by a Company Admin (SUPER_ADMIN_REVOKED); a Super Admin can', async () => {
    const e = await env();
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST(), e.deps)).toMatchObject({ ok: true });
    expect(await revokeSeatEvidence(await actor('SUPER_ADMIN'), { organizationId: ORG, memberId: M1 }, e.deps)).toEqual({ ok: true });
    expect(e.db.t.salesnav_account_eligibility[0].revoked_role).toBe('super_admin');
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ evidenceRef: 'CA-SEAT-2' }), e.deps)).toEqual({ ok: false, error: 'SUPER_ADMIN_REVOKED' });
    expect(e.db.t.salesnav_account_eligibility[0].evidence_ref).toBe('CA-SEAT-1');
    expect(await recordSeatEvidence(await actor('SUPER_ADMIN'), { organizationId: ORG, memberId: M1, evidenceRef: 'SA-SEAT-3', expiresAt: inDays(90) }, e.deps)).toEqual({ ok: true });
  });
  it('control: a Company Admin revokes its own company\'s record, and re-attests it with a NEW reference', async () => {
    const e = await env();
    await attestSeat(await actor('COMPANY_ADMIN'), ATTEST(), e.deps);
    expect(await revokeSeatEvidence(await actor('COMPANY_ADMIN'), { organizationId: ORG, memberId: M1 }, e.deps)).toEqual({ ok: true });
    expect(e.db.t.salesnav_account_eligibility[0].revoked_role).toBe('company_admin');
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ evidenceRef: 'CA-SEAT-2' }), e.deps)).toMatchObject({ ok: true });
  });
  it('a revoke from BEFORE 060 (no revoked_role; only a Super Admin could revoke then) is sticky too', async () => {
    const e = await env();
    await recordSeatEvidence(await actor('SUPER_ADMIN'), { organizationId: ORG, memberId: M1, evidenceRef: 'SA-OLD', expiresAt: inDays(30) }, e.deps);
    Object.assign(e.db.t.salesnav_account_eligibility[0], { revoked_by: SUPER_ID, revoked_at: inDays(-1), revoked_role: null });
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ evidenceRef: 'CA-NEW' }), e.deps)).toEqual({ ok: false, error: 'SUPER_ADMIN_REVOKED' });
    // control: the same row revoked by a Company Admin is re-attestable
    Object.assign(e.db.t.salesnav_account_eligibility[0], { revoked_role: 'company_admin' });
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ evidenceRef: 'CA-NEW' }), e.deps)).toMatchObject({ ok: true });
  });
  it('G F-5: a Company Admin re-revoke of a Super-Admin-revoked record writes NOTHING (the revoker attribution is kept)', async () => {
    const e = await env();
    await attestSeat(await actor('COMPANY_ADMIN'), ATTEST(), e.deps);
    await revokeSeatEvidence(await actor('SUPER_ADMIN'), { organizationId: ORG, memberId: M1 }, e.deps);
    const before = { ...e.db.t.salesnav_account_eligibility[0] };
    expect(before).toMatchObject({ revoked_by: SUPER_ID, actor_role: 'super_admin', revoked_role: 'super_admin' });
    const updates = jest.fn();
    const spy = (n: string) => { const b = e.db.table(n); if (n === 'salesnav_account_eligibility') { const u = b.update.bind(b); b.update = (x: unknown) => { updates(x); return u(x); }; } return b; };
    expect(await revokeSeatEvidence(await actor('COMPANY_ADMIN'), { organizationId: ORG, memberId: M1 }, { ...e.deps, table: spy })).toEqual({ ok: true });
    expect(updates).not.toHaveBeenCalled();
    expect(e.db.t.salesnav_account_eligibility[0]).toEqual(before);
    // control: on an UNREVOKED record the same Company Admin revoke does write (and stamps itself)
    const c = await env();
    await attestSeat(await actor('COMPANY_ADMIN'), ATTEST(), c.deps);
    expect(await revokeSeatEvidence(await actor('COMPANY_ADMIN'), { organizationId: ORG, memberId: M1 }, c.deps)).toEqual({ ok: true });
    expect(c.db.t.salesnav_account_eligibility[0]).toMatchObject({ revoked_by: ADMIN_ID, revoked_role: 'company_admin' });
  });
  it('G60-1: CA revokes -> a Super Admin revokes the SAME revoked record -> now STICKY: the CA re-attest with CA-2 is SUPER_ADMIN_REVOKED, nothing written', async () => {
    const e = await env();
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ evidenceRef: 'CA-1' }), e.deps)).toMatchObject({ ok: true });
    expect(await revokeSeatEvidence(await actor('COMPANY_ADMIN'), { organizationId: ORG, memberId: M1 }, e.deps)).toEqual({ ok: true });
    expect(e.db.t.salesnav_account_eligibility[0]).toMatchObject({ revoked_by: ADMIN_ID, revoked_role: 'company_admin' });
    // the Super Admin's revoke of an already-revoked record is WRITTEN (never short-circuited) and becomes a Super Admin revoke
    expect(await revokeSeatEvidence(await actor('SUPER_ADMIN'), { organizationId: ORG, memberId: M1 }, e.deps)).toEqual({ ok: true });
    expect(e.db.t.salesnav_account_eligibility[0]).toMatchObject({ revoked_by: SUPER_ID, revoked_role: 'super_admin' });
    const before = { ...e.db.t.salesnav_account_eligibility[0] };
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ evidenceRef: 'CA-2' }), e.deps)).toEqual({ ok: false, error: 'SUPER_ADMIN_REVOKED' });
    expect(e.db.t.salesnav_account_eligibility[0]).toEqual(before);
    // control: WITHOUT the Super Admin re-revoke, the Company Admin's own revoke is lifted by a CA re-attest with CA-2
    const c = await env();
    await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ evidenceRef: 'CA-1' }), c.deps);
    await revokeSeatEvidence(await actor('COMPANY_ADMIN'), { organizationId: ORG, memberId: M1 }, c.deps);
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ evidenceRef: 'CA-2' }), c.deps)).toMatchObject({ ok: true });
  });
  it('G60D2-2: the SAME user revokes as Company Admin, then re-revokes as Super Admin -> escalated (sticky): a CA re-attest is SUPER_ADMIN_REVOKED', async () => {
    const e = await env();
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ evidenceRef: 'CA-1' }), e.deps)).toMatchObject({ ok: true });
    expect(await revokeSeatEvidence(await actor('COMPANY_ADMIN'), { organizationId: ORG, memberId: M1 }, e.deps)).toEqual({ ok: true });
    // the same user id, now acting as a Super Admin: revoked_by does not change, the role must still escalate
    expect(await revokeSeatEvidence(await actor('SUPER_ADMIN', ORG, ADMIN_ID), { organizationId: ORG, memberId: M1 }, e.deps)).toEqual({ ok: true });
    expect(e.db.t.salesnav_account_eligibility[0]).toMatchObject({ revoked_by: ADMIN_ID, revoked_role: 'super_admin' });
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ evidenceRef: 'CA-2' }), e.deps)).toEqual({ ok: false, error: 'SUPER_ADMIN_REVOKED' });
  });
  it('G60-3: a Company Admin revoke racing a Super Admin revoke (read unrevoked, the Super Admin commits first) writes NOTHING', async () => {
    const e = await env();
    await attestSeat(await actor('COMPANY_ADMIN'), ATTEST(), e.deps);
    const row = e.db.t.salesnav_account_eligibility[0];
    let raced = false;
    const spy = (n: string) => {
      const b = e.db.table(n);
      if (n === 'salesnav_account_eligibility') {
        const u = b.update.bind(b);
        b.update = (x: unknown) => {                       // the Super Admin's revoke commits between the read and the write
          if (!raced) { raced = true; Object.assign(row, { revoked_by: SUPER_ID, revoked_at: NOW.toISOString(), revoked_role: 'super_admin', actor_role: 'super_admin', updated_by: SUPER_ID }); }
          return u(x);
        };
      }
      return b;
    };
    expect(await revokeSeatEvidence(await actor('COMPANY_ADMIN'), { organizationId: ORG, memberId: M1 }, { ...e.deps, table: spy })).toEqual({ ok: true });
    expect(raced).toBe(true);
    // the Super Admin's revoke stands as written: the Company Admin's conditional update matched nothing
    expect(row).toMatchObject({ revoked_by: SUPER_ID, revoked_role: 'super_admin', actor_role: 'super_admin', updated_by: SUPER_ID });
    // control: with no race the same Company Admin revoke is written
    const c = await env();
    await attestSeat(await actor('COMPANY_ADMIN'), ATTEST(), c.deps);
    expect(await revokeSeatEvidence(await actor('COMPANY_ADMIN'), { organizationId: ORG, memberId: M1 }, c.deps)).toEqual({ ok: true });
    expect(c.db.t.salesnav_account_eligibility[0]).toMatchObject({ revoked_by: ADMIN_ID, actor_role: 'company_admin' });
  });
  it('a Company Admin of another company cannot revoke', async () => {
    const e = await env();
    await attestSeat(await actor('COMPANY_ADMIN'), ATTEST(), e.deps);
    expect(await revokeSeatEvidence(await actor('COMPANY_ADMIN', ORG_B), { organizationId: ORG, memberId: M1 }, e.deps)).toEqual({ ok: false, error: 'FORBIDDEN' });
  });
  it('the database\'s sticky refusal (a race) maps to SUPER_ADMIN_REVOKED by its HINT, never WRITE_FAILED', async () => {
    const e = await env();
    await attestSeat(await actor('COMPANY_ADMIN'), ATTEST(), e.deps);
    const failing = (n: string) => {
      const b = e.db.table(n);
      if (n !== 'salesnav_account_eligibility') return b;
      const f: any = { eq: () => f, then: (res: (v: unknown) => void) => res({ data: null, error: { code: '23514', hint: 'snda_super_admin_revoked', message: '...' }, status: 400 }) };
      b.update = () => f; b.insert = () => f;
      return b;
    };
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ evidenceRef: 'CA-SEAT-9' }), { ...e.deps, table: failing })).toEqual({ ok: false, error: 'SUPER_ADMIN_REVOKED' });
  });
});

describe('a reference used under EITHER mechanism is never reused (prior_refs is shared)', () => {
  it('super SA-1 -> company CA-1 -> super SA-1 refused; -> company SA-1 refused; same-ref un-revoke refused', async () => {
    const e = await env();
    expect(await recordSeatEvidence(await actor('SUPER_ADMIN'), { organizationId: ORG, memberId: M1, evidenceRef: 'SA-1', expiresAt: inDays(30) }, e.deps)).toEqual({ ok: true });
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ evidenceRef: 'CA-1' }), e.deps)).toMatchObject({ ok: true });
    expect(await recordSeatEvidence(await actor('SUPER_ADMIN'), { organizationId: ORG, memberId: M1, evidenceRef: 'SA-1', expiresAt: inDays(60) }, e.deps)).toEqual({ ok: false, error: 'NEW_EVIDENCE_REQUIRED' });
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ evidenceRef: 'SA-1' }), e.deps)).toEqual({ ok: false, error: 'NEW_EVIDENCE_REQUIRED' });
    await revokeSeatEvidence(await actor('COMPANY_ADMIN'), { organizationId: ORG, memberId: M1 }, e.deps);
    expect(await attestSeat(await actor('COMPANY_ADMIN'), ATTEST({ evidenceRef: 'CA-1' }), e.deps)).toEqual({ ok: false, error: 'NEW_EVIDENCE_REQUIRED' });
  });
});

describe('the read and the adapter: an attestation counts only on an ACTIVE, CURRENT acceptance (owner (c))', () => {
  async function attested(decide = async () => decision()) {
    const e = await env(decide);
    await attestSeat(await actor('COMPANY_ADMIN'), ATTEST(), { ...e.deps, decideAgreement: async () => decision() });
    return e;
  }
  it('the read returns the attestation\'s mechanism, acceptance and version (Super Admin rows keep their exact shape)', async () => {
    const e = await attested();
    expect(await readMemberSubscriptionEligibility(ORG, M1, e.deps)).toEqual({
      state: 'verified', mechanism: 'company_admin_seat_attestation', verifiedAt: NOW.toISOString(), expiresAt: inDays(365),
      evidenceRef: 'CA-SEAT-1', tpigConsentRecordId: CONSENT, agreementVersion: 'v1',
      consentTextVersion: TEXT_VERSION,          // SN §3 (NAMED): the attestation also carries the WORDING version it was made under
    });
  });
  it('adapter: the acceptance it relies on is the current one -> verified', async () => {
    const e = await attested();
    const port = seatEvidenceSubscriptionPort(e.deps, undefined, async () => decision() as any, ATT_CAT);
    expect(await port.readMemberSubscriptionEligibility(ORG, M1)).toMatchObject({ state: 'verified', mechanism: 'company_admin_seat_attestation', evidenceRef: 'CA-SEAT-1' });
  });
  it.each([
    ['the acceptance WITHDRAWN', { allowed: false, state: 'withdrawn' }],
    ['a VERSION change (superseded)', { allowed: false, state: 'superseded', acceptedVersion: 'v1', agreementVersion: 'v2' }],
    ['a newer acceptance (another consent record)', { consentRecordId: '22222222-2222-4222-8222-222222222222' }],
    ['the accepted version differs from the attested one', { acceptedVersion: 'v3' }],
  ])('adapter: %s -> unverified, reason attestation_agreement_lapsed (never verified)', async (_l, over) => {
    const e = await attested();
    const port = seatEvidenceSubscriptionPort(e.deps, undefined, async () => decision(over) as any, ATT_CAT);
    const a = await port.readMemberSubscriptionEligibility(ORG, M1);
    expect(a).toMatchObject({ state: 'unverified', mechanism: 'company_admin_seat_attestation', reason: 'attestation_agreement_lapsed' });
    expect(normaliseSeatEvidence(a as any, NOW).state).toBe('unverified');
  });
  it('adapter: an unreadable TPIG decision -> unreadable (never verified)', async () => {
    const e = await attested();
    const port = seatEvidenceSubscriptionPort(e.deps, undefined, async () => decision({ allowed: false, state: 'unreadable' }) as any, ATT_CAT);
    expect((await port.readMemberSubscriptionEligibility(ORG, M1)).state).toBe('unreadable');
    const thrown = seatEvidenceSubscriptionPort(e.deps, undefined, async () => { throw new Error('ledger down'); }, ATT_CAT);
    expect((await thrown.readMemberSubscriptionEligibility(ORG, M1)).state).toBe('unreadable');
  });
  it('adapter control: Super Admin evidence never consults TPIG', async () => {
    const e = await env();
    await recordSeatEvidence(await actor('SUPER_ADMIN'), { organizationId: ORG, memberId: M1, evidenceRef: 'SA-1', expiresAt: inDays(30) }, e.deps);
    const decide = jest.fn(async () => decision({ allowed: false, state: 'withdrawn' }) as any);
    const port = seatEvidenceSubscriptionPort(e.deps, undefined, decide, ATT_CAT);
    expect(await port.readMemberSubscriptionEligibility(ORG, M1)).toMatchObject({ state: 'verified', mechanism: 'super_admin_seat_evidence' });
    expect(decide).not.toHaveBeenCalled();
  });
  it('provenance: a hand-built verified attestation answer (not minted by the adapter) is demoted', () => {
    expect(normaliseSeatEvidence({ state: 'verified', mechanism: 'company_admin_seat_attestation', verifiedAt: inDays(-1), expiresAt: inDays(30) }, NOW).state).toBe('unverified');
  });
});

// -- the company-admin route ---------------------------------------------------------------------------------------
function call(method: string, body: unknown = {}, query: Record<string, string> = { companyId: ORG }) {
  const res = resFor();
  return { req: { method, query, body, headers: {} } as any, res };
}
async function routeEnv(role: 'SUPER_ADMIN' | 'COMPANY_ADMIN' | 'CONTENT_CREATOR' | null, decide = async () => decision(), org = ORG) {
  const e = await env(decide);
  const deps: SeatAttestationDeps = {
    store: { table: e.db.table, now: () => NOW },
    requireTenant: async () => ({ userId: role === 'SUPER_ADMIN' ? SUPER_ID : ADMIN_ID }),
    userCompanyRole: async () => ({ role: role as never, userId: role ? (role === 'SUPER_ADMIN' ? SUPER_ID : org === ORG ? ADMIN_ID : ADMIN_B_ID) : null }),
    decideAgreement: decide as never,
    rateLimit: async () => true,
    catalogue: ATT_CAT,                                               // SN §3: the approved TEST catalogue (see env above)
  };
  return { ...e, deps };
}
const post = async (deps: SeatAttestationDeps, body: Record<string, unknown>, query?: Record<string, string>) => {
  // walk gap 4 (NAMED): the account by its opaque key - the member id never crosses this Company Admin route
  const c = call('POST', { accountKey: accountKeyFor(ORG, M1), ...body }, query); await seatAttestationHandler(c.req, c.res, deps); return c.res;
};
const attestBody = (over: Record<string, unknown> = {}) => ({ action: 'attest', evidenceRef: 'CA-SEAT-1', consentTextVersion: TEXT_VERSION, consentTextHash: TEXT_HASH, paidThrough: PAID_THROUGH, ...over });

describe('POST/GET /api/salesnav/seat-attestation (company admins only)', () => {
  it('a Company Admin attests -> 200 verified (the role in the body is ignored)', async () => {
    const e = await routeEnv('COMPANY_ADMIN');
    const r = await post(e.deps, attestBody({ role: 'super_admin' }));
    expect(r._status).toBe(200);
    expect(r._json).toMatchObject({ ok: true, eligibility: { state: 'verified', mechanism: 'company_admin_seat_attestation' } });
    expect(e.db.t.salesnav_account_eligibility[0]).toMatchObject({ verified_by: ADMIN_ID, actor_role: 'company_admin' });
  });
  it('GET: a Super Admin -> 403 too (this is the Company Admin surface; control: the Company Admin reads 200)', async () => {
    for (const [role, status] of [['SUPER_ADMIN', 403], ['COMPANY_ADMIN', 200]] as const) {
      const e = await routeEnv(role);
      const c = call('GET');
      await seatAttestationHandler(c.req, c.res, e.deps);
      expect([role, c.res._status]).toEqual([role, status]);
    }
  });
  it('a member -> 403, a Super Admin -> 403 (company admins only), nothing written', async () => {
    for (const role of ['CONTENT_CREATOR', 'SUPER_ADMIN'] as const) {
      const e = await routeEnv(role);
      const r = await post(e.deps, attestBody({ role: 'company_admin' }));
      expect(r._status).toBe(403);
      expect(e.db.t.salesnav_account_eligibility).toHaveLength(0);
    }
  });
  it('a Company Admin of ANOTHER company cannot attest for this one (the tenant guard refuses first)', async () => {
    const e = await routeEnv('COMPANY_ADMIN');
    const denied = { ...e.deps, requireTenant: async (_q: unknown, res: any) => { res.status(403).json({ error: 'COMPANY_ACCESS_DENIED' }); return null; } };
    expect((await post(denied, attestBody()))._status).toBe(403);
    expect(e.db.t.salesnav_account_eligibility).toHaveLength(0);
  });
  it.each([
    ['AGREEMENT_NOT_ACCEPTED', 409, async () => decision({ allowed: false, state: 'withdrawn' }), {}],
    ['CONSENT_TEXT_MISMATCH', 400, async () => decision(), { consentTextHash: 'e'.repeat(64) }],
    ['INVALID', 400, async () => decision(), { termDays: 401 }],
    ['NOT_OWNED', 404, async () => decision(), { accountKey: accountKeyFor(ORG, MB) }],
  ])('%s -> %s', async (code, status, decide, over) => {
    const e = await routeEnv('COMPANY_ADMIN', decide as never);
    const r = await post(e.deps, attestBody(over));
    expect([r._status, r._json]).toEqual([status, { error: code }]);
  });
  it('a Super Admin revoke -> 409 SUPER_ADMIN_REVOKED; renew needs a record; revoke works; reuse -> 422', async () => {
    const e = await routeEnv('COMPANY_ADMIN');
    expect((await post(e.deps, attestBody({ action: 'renew' })))._status).toBe(409);                            // NO_RECORD
    expect((await post(e.deps, attestBody()))._status).toBe(200);
    expect((await post(e.deps, { action: 'revoke' }))._json).toMatchObject({ ok: true, eligibility: { state: 'unverified' } });
    expect((await post(e.deps, attestBody()))._status).toBe(422);                                                // same ref, revoked
    expect((await post(e.deps, attestBody({ evidenceRef: 'CA-SEAT-2' })))._status).toBe(200);
    await revokeSeatEvidence(await actor('SUPER_ADMIN'), { organizationId: ORG, memberId: M1 }, { table: e.db.table, now: () => NOW });
    const sticky = await post(e.deps, attestBody({ evidenceRef: 'CA-SEAT-3' }));
    expect([sticky._status, sticky._json]).toEqual([409, { error: 'SUPER_ADMIN_REVOKED' }]);
  });
  it('GET: the members with state and mechanism, the agreement state, and the attestation text the server will check', async () => {
    const e = await routeEnv('COMPANY_ADMIN');
    await post(e.deps, attestBody());
    const c = call('GET');
    await seatAttestationHandler(c.req, c.res, e.deps);
    expect(c.res._status).toBe(200);
    expect(c.res._json.members.find((m: any) => m.accountKey === accountKeyFor(ORG, M1))).toMatchObject({ state: 'verified', mechanism: 'company_admin_seat_attestation', evidenceRef: 'CA-SEAT-1' });
    expect(c.res._json.agreement).toEqual({ accepted: true, state: 'current', agreementVersion: 'v1' });
    expect(c.res._json.attestationText).toEqual({ version: TEXT_VERSION, text: WORDING.text, sha256: TEXT_HASH });
    expect(c.res._json.defaults).toEqual({ termDays: 365, maxTermDays: 400 });
  });
  // G F1 on §3: GET says, per attested seat, whether the attestation still COUNTS (the run gate's own adapter, asked now)
  it.each([
    ['current (control)', async () => decision(), undefined, 'current'],
    ['the agreement acceptance lapsed', async () => decision({ allowed: false, state: 'withdrawn' }), undefined, 'agreement_lapsed'],
    ['the wording changed (agreement still current)', async () => decision(), 'edited', 'wording_changed'],
    ['the decision cannot be read', async () => { throw new Error('down'); }, undefined, 'unreadable'],
  ])('GET currency: %s -> %s', async (_l, laterDecide, catalogue, currency) => {
    const e = await routeEnv('COMPANY_ADMIN');
    expect((await post(e.deps, attestBody()))._status).toBe(200);
    const edited = loadAgreementCatalogue(catalogueJson as never, [
      { agreementId: 'tpig-general', kind: 'general', providerKey: null, version: 'g-1', status: 'approved', publishedAt: '2026-12-01T00:00:00.000Z',
        material: true, title: 'General', sections: [{ heading: 'S', body: 'General terms.' }], scopes: [] },
      { agreementId: 'provider-salesnav-linkedin_sales_navigator', kind: 'provider', providerKey: 'salesnav:linkedin_sales_navigator', version: 'v1',
        status: 'approved', publishedAt: '2026-12-01T00:00:00.000Z', material: true, title: 'Sales Navigator (TEST)', scopes: ['page_transfer'],
        sections: [{ heading: 'Transfer', body: 'Pages are transferred.' },
          { heading: 'Seat attestation', body: 'I confirm the named account holds a paid Sales Navigator seat (revised).', role: 'seat_attestation' }] },
    ] as never);
    const c = call('GET');
    await seatAttestationHandler(c.req, c.res, { ...e.deps, decideAgreement: laterDecide as never, ...(catalogue ? { catalogue: edited } : {}) });
    expect(c.res._status).toBe(200);
    expect(c.res._json.members.find((m: any) => m.accountKey === accountKeyFor(ORG, M1))).toMatchObject({ state: 'verified', currency });
  });
  // walk gap 4 (CT 2026-12-12): THE LINKEDIN MEMBER ID NEVER LEAVES THE SERVER on this Company Admin surface
  it('walk gap 4: GET names each account by accountKey + label only - no memberId field, and the id appears nowhere in the body', async () => {
    const e = await routeEnv('COMPANY_ADMIN');
    expect((await post(e.deps, attestBody()))._status).toBe(200);
    const c = call('GET');
    await seatAttestationHandler(c.req, c.res, e.deps);
    expect(c.res._status).toBe(200);
    expect(c.res._json.members.length).toBeGreaterThan(0);                                               // not vacuous
    for (const m of c.res._json.members) {
      expect(m).not.toHaveProperty('memberId');
      expect(m.accountKey).toMatch(/^acct_[0-9a-f]{24}$/);
    }
    expect(c.res._json.members.find((m: any) => m.accountKey === accountKeyFor(ORG, M1)).label).toBe(`LinkedIn account ending ${M1.slice(-4)}`);
    expect(JSON.stringify(c.res._json)).not.toContain(M1);
  });
  it('walk gap 4: POST answers carry no member id (attest, revoke)', async () => {
    const e = await routeEnv('COMPANY_ADMIN');
    const a = await post(e.deps, attestBody());
    expect(a._status).toBe(200);
    expect(JSON.stringify(a._json)).not.toContain(M1);
    const r = await post(e.deps, { action: 'revoke' });
    expect(r._status).toBe(200);
    expect(JSON.stringify(r._json)).not.toContain(M1);
  });
  it.each([
    ['a raw memberId (even an owned one)', { accountKey: undefined, memberId: M1 }],
    ['a raw memberId beside a valid key', { memberId: M1 }],
    ['no key', { accountKey: undefined }],
    ['a malformed key', { accountKey: 'acct_xyz' }],
    ['a member id sent AS the key', { accountKey: M1 }],
  ])('walk gap 4: POST with %s -> 400 ACCOUNT_KEY_REQUIRED, nothing written', async (_n, over) => {
    const e = await routeEnv('COMPANY_ADMIN');
    const r = await post(e.deps, attestBody(over));
    expect([r._status, r._json]).toEqual([400, { error: 'ACCOUNT_KEY_REQUIRED' }]);
    expect(e.db.t.salesnav_account_eligibility).toHaveLength(0);
  });
  it('G F6: M1 is ORG\'s; accountKeyFor(ORG_B, M1) against ORG -> 404 NOT_OWNED, nothing written (CONTROL: accountKeyFor(ORG, M1) -> 200)', async () => {
    const e = await routeEnv('COMPANY_ADMIN');
    expect(e.db.t.salesnav_member_owner.some((o: any) => o.member_id === M1 && o.organization_id === ORG)).toBe(true);
    const foreign = await post(e.deps, attestBody({ accountKey: accountKeyFor(ORG_B, M1) }));
    expect([foreign._status, foreign._json]).toEqual([404, { error: 'NOT_OWNED' }]);
    expect(e.db.t.salesnav_account_eligibility).toHaveLength(0);
    expect((await post(e.deps, attestBody({ accountKey: accountKeyFor(ORG, M1) })))._status).toBe(200);
  });
  it('G F8: a non-canonical STORED id is keyed by its canonical id on GET (the key POST maps)', async () => {
    const e = await routeEnv('COMPANY_ADMIN');
    const RAW = 'ACoAAAattestTest0042';
    await e.db.table('salesnav_member_owner').insert({ member_id: `urn:li:fsd_profile:${RAW}`, organization_id: ORG });
    const c = call('GET');
    await seatAttestationHandler(c.req, c.res, e.deps);
    expect(c.res._status).toBe(200);
    const keys = c.res._json.members.map((m: any) => m.accountKey);
    expect(keys).toContain(accountKeyFor(ORG, RAW));
    expect(keys).not.toContain(accountKeyFor(ORG, `urn:li:fsd_profile:${RAW}`));
    expect(JSON.stringify(c.res._json)).not.toContain(RAW);
  });
  it('walk gap 4 CONTROL: the same body with the account key attests (200)', async () => {
    const e = await routeEnv('COMPANY_ADMIN');
    expect((await post(e.deps, attestBody()))._status).toBe(200);
    expect(e.db.t.salesnav_account_eligibility).toHaveLength(1);
  });
  it('walk gap 4: the owned-accounts read failing on POST -> 503 UNREADABLE, nothing written', async () => {
    const e = await routeEnv('COMPANY_ADMIN');
    const broken = (name: string) => (name === 'salesnav_member_owner'
      ? { select: () => ({ eq: async () => ({ data: null, error: { code: 'XX000' }, status: 500 }) }) }
      : e.db.table(name));
    const r = await post({ ...e.deps, store: { ...e.deps.store, table: broken as never } }, attestBody());
    expect([r._status, r._json]).toEqual([503, { error: 'UNREADABLE' }]);
    expect(e.db.t.salesnav_account_eligibility).toHaveLength(0);
  });
  it('an unknown action -> 400; another method -> 405; a missing companyId -> 400', async () => {
    const e = await routeEnv('COMPANY_ADMIN');
    expect((await post(e.deps, { action: 'approve' }))._status).toBe(400);
    const d = call('DELETE'); await seatAttestationHandler(d.req, d.res, e.deps); expect(d.res._status).toBe(405);
    const n = call('GET', {}, {}); await seatAttestationHandler(n.req, n.res, e.deps); expect(n.res._status).toBe(400);
  });
});

describe('the Super Admin panel shows WHICH mechanism made each record', () => {
  it('a Mechanism column rendered from the listing (control: the listing carries it)', async () => {
    const src = readFileSync(join(__dirname, '..', '..', '..', 'pages', 'super-admin', 'salesnav-seat-evidence.tsx'), 'utf8');
    expect(src).toMatch(/<th>Mechanism<\/th>/);
    expect(src).toMatch(/\{mechanismLabel\(m\.mechanism\)\}/);
    const e = await env();
    await attestSeat(await actor('COMPANY_ADMIN'), ATTEST(), e.deps);
    const { listSeatEligibility } = await import('../../services/salesNav/allowancePolicy');
    const list = await listSeatEligibility(ORG, e.deps);
    expect(list === 'unreadable' ? list : list.map((m) => [m.memberId, m.mechanism])).toEqual([[M1, 'company_admin_seat_attestation']]);
  });
});

// -- the migration, its rollback, its reservation -------------------------------------------------------------------
describe('20270316000060 salesnav_company_admin_seat_attestation: file, rollback, reservation; 050 untouched', () => {
  const root = join(__dirname, '..', '..', '..');
  const migDir = join(root, 'supabase', 'migrations');
  const file = join(migDir, '20270316000060_salesnav_company_admin_seat_attestation.sql');
  const rbFile = join(migDir, 'rollbacks', 'salesnav_company_admin_seat_attestation_rollback.sql');
  const sql = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const rb = existsSync(rbFile) ? readFileSync(rbFile, 'utf8') : '';
  it('050 is byte-identical to the APPLIED file (bf14a14d)', () => {
    const f50 = readFileSync(join(migDir, '20270316000050_salesnav_daily_allowance.sql'));
    expect(createHash('sha256').update(f50).digest('hex')).toBe('bf14a14d0ca68562e00d3017ded1130d0b9e66f34c0813c323859949542014ab');
  });
  it('is the only file at its version, and reserved in the same change, in version order', () => {
    expect(readdirSync(migDir).filter((f) => f.startsWith('20270316000060'))).toEqual(['20270316000060_salesnav_company_admin_seat_attestation.sql']);
    const rs = JSON.parse(readFileSync(join(root, 'scripts', 'migrations', 'version-reservations.json'), 'utf8')).reservations as Array<Record<string, string>>;
    const i = rs.findIndex((r) => r.version === '20270316000060');
    // APPLIED in production 2026-12-05 (owner, runner v10): recorded like the applied 050 entry
    expect(rs[i]).toMatchObject({ slug: 'salesnav_company_admin_seat_attestation', status: 'reserved', owner: 'virality-82', evidence: 'PRODUCTION_CATALOG_VERIFIED' });
    expect(rs[i].note).toMatch(/^APPLIED IN PRODUCTION 2026-12-05T17:42:42Z by the owner .*file sha256 683e5e9f.*Applied without ledger/);
    expect(rs[i - 1].version).toBe('20270316000050');
  });
  it('EXPAND only: no new table, no new function, no DROP of a 050 object; the two re-created functions are CREATE OR REPLACE', () => {
    expect(sql).not.toMatch(/CREATE TABLE/i);
    expect(sql.match(/CREATE (OR REPLACE )?FUNCTION/g)).toEqual(['CREATE OR REPLACE FUNCTION', 'CREATE OR REPLACE FUNCTION']);
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.salesnav_eligibility_stamp_trg\(\)/);
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.salesnav_allowance_limits\(/);
    expect(sql).not.toMatch(/DROP (TABLE|FUNCTION|TRIGGER|POLICY)/i);
    expect(sql).not.toMatch(/(GRANT|REVOKE) /);
  });
  it('the CHECKs are widened under their 050 names, the new columns are NULLABLE, the new CHECKs bind only the new mechanism', () => {
    expect(sql).toMatch(/ADD CONSTRAINT salesnav_account_eligibility_mechanism\s+CHECK \(mechanism IN \('super_admin_seat_evidence', 'company_admin_seat_attestation'\)\) NOT VALID/);
    expect(sql).toMatch(/ADD CONSTRAINT salesnav_account_eligibility_actor\s+CHECK \(actor_role IN \('super_admin', 'company_admin'\)\) NOT VALID/);
    expect((sql.match(/ADD COLUMN IF NOT EXISTS [a-z_]+\s+(uuid|text) NULL/g) ?? []).length).toBe(5);
    expect(sql).toMatch(/mechanism <> 'company_admin_seat_attestation'\s+OR \(tpig_consent_record_id IS NOT NULL/);
  });
  it('the re-created trigger keeps EVERY line of 050\'s (prior_refs, rule 4, Q1, the hints) - only lines are ADDED', () => {
    const f50 = readFileSync(join(migDir, '20270316000050_salesnav_daily_allowance.sql'), 'utf8');
    const body = (s: string) => { const a = s.indexOf('FUNCTION public.salesnav_eligibility_stamp_trg()'); return s.slice(s.indexOf('BEGIN', a), s.indexOf('$fn$;', a)); };
    const lines60 = body(sql).split('\n');
    let at = 0;
    for (const line of body(f50).split('\n')) {                            // every 050 line, in order, is still there
      const k = lines60.indexOf(line, at);
      expect([line, k >= 0]).toEqual([line, true]);
      at = k + 1;
    }
  });
  it('the re-created limits keeps EVERY line of 050\'s except the two lines it widens (super_admin path unchanged)', () => {
    const f50 = readFileSync(join(migDir, '20270316000050_salesnav_daily_allowance.sql'), 'utf8');
    const body = (s: string) => { const a = s.indexOf('FUNCTION public.salesnav_allowance_limits('); return s.slice(s.indexOf('AS $fn$', a), s.indexOf('$fn$;', a + 10)); };
    const lines60 = body(sql).split('\n');
    const missing = body(f50).split('\n').filter((l) => !lines60.includes(l));
    expect(missing.map((l) => l.trim())).toEqual([
      "AND e.mechanism = 'super_admin_seat_evidence' AND e.revoked_at IS NULL AND e.expires_at > now()",
      "v_cat := CASE WHEN v_elig.mechanism IS DISTINCT FROM 'super_admin_seat_evidence' OR v_elig.revoked_at IS NOT NULL THEN 'unverified'",
    ]);
  });
  it('G60-1 / G60D2-2 / V-3: the trigger escalates a Super Admin re-revoke (a new revoker OR a not-yet-Super-Admin revoke) and keeps a Super Admin revoker', () => {
    const a = sql.indexOf('FUNCTION public.salesnav_eligibility_stamp_trg()');
    const trg = sql.slice(a, sql.indexOf('$fn$;', a));
    expect(trg).toContain("WHEN NEW.actor_role = 'super_admin' AND (NEW.revoked_by IS DISTINCT FROM OLD.revoked_by OR OLD.revoked_role IS DISTINCT FROM 'super_admin') THEN 'super_admin'");
    // V-3 binds only a same-reference write on a record a SUPER ADMIN revoked (pre-060 NULL counts as one), by another role
    expect(trg).toMatch(/coalesce\(OLD\.revoked_role, 'super_admin'\) = 'super_admin' AND NEW\.actor_role IS DISTINCT FROM 'super_admin' THEN\s+NEW\.revoked_by := OLD\.revoked_by;/);
  });
  it('G60D2-3: the 060 postcondition pins md5(prosrc) of BOTH 060 function bodies (every line, incl. Q1, sticky, V-3, the revoker arms)', () => {
    const verify = sql.slice(sql.indexOf('DO $verify$'));
    for (const fn of ['salesnav_eligibility_stamp_trg()', 'salesnav_allowance_limits(']) {
      const a = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${fn}`);
      const prosrc = sql.slice(sql.indexOf('AS $fn$', a) + 'AS $fn$'.length, sql.indexOf('$fn$;', a));
      const md5 = createHash('md5').update(prosrc, 'utf8').digest('hex');
      expect([fn, verify.includes(`md5(v_src) IS DISTINCT FROM '${md5}'`)]).toEqual([fn, true]);
    }
  });
  it('G F-1: the rollback never touches a pure-050 Super Admin row, and REFUSES (ack or not) while a 060 row holds reference history', () => {
    const guard = rb.slice(rb.indexOf('DO $guard$'), rb.indexOf('$guard$;'));
    // ONE definition of "carries 060 data" (pure Super Admin rows - incl. revoked_role = super_admin - excluded)
    const P = "(e.mechanism = 'company_admin_seat_attestation' OR e.actor_role = 'company_admin' OR e.revoked_role = 'company_admin'";
    expect(guard.split(P).length - 1).toBe(3);                                       // the count, the history count, the DELETE
    expect(guard).not.toMatch(/OR e\.revoked_role IS NOT NULL/);
    // the history refusal comes BEFORE the ack is read, so the ack cannot override it
    const hist = guard.indexOf('e.revoked_by IS NOT NULL OR cardinality(e.prior_refs) > 0');
    expect(hist).toBeGreaterThan(0);
    expect(hist).toBeLessThan(guard.indexOf("current_setting('omnivyra.snca_rollback_ack', true)"));
    expect(guard).toMatch(/SNCA rollback REFUSED: % record\(s\) carrying 060 data hold reference history/);
  });
  it('G F-2: the rollback postcondition pins md5(prosrc) of BOTH restored functions to the APPLIED 050 bodies', () => {
    const f50 = readFileSync(join(migDir, '20270316000050_salesnav_daily_allowance.sql'), 'utf8');
    const verify = rb.slice(rb.indexOf('DO $verify$'));
    for (const fn of ['salesnav_eligibility_stamp_trg()', 'salesnav_allowance_limits(']) {
      const a = f50.indexOf(`CREATE FUNCTION public.${fn}`);
      const prosrc = f50.slice(f50.indexOf('AS $fn$', a) + 'AS $fn$'.length, f50.indexOf('$fn$;', a));
      const md5 = createHash('md5').update(prosrc, 'utf8').digest('hex');
      expect([fn, verify.includes(`md5(v_src) <> '${md5}'`)]).toEqual([fn, true]);
    }
  });
  it('the rollback: LOCK first, an EXACT session ack, and 050\'s bodies restored verbatim', () => {
    const guard = rb.slice(rb.indexOf('DO $guard$'), rb.indexOf('$guard$;'));
    expect(guard.indexOf('LOCK TABLE')).toBeGreaterThan(0);
    expect(guard.indexOf('LOCK TABLE')).toBeLessThan(guard.indexOf("current_setting('omnivyra.snca_rollback_ack', true)"));
    expect(guard).toMatch(/= 'discard-sn-seat-attestations'/);
    const f50 = readFileSync(join(migDir, '20270316000050_salesnav_daily_allowance.sql'), 'utf8');
    for (const fn of ['salesnav_eligibility_stamp_trg()', 'salesnav_allowance_limits(']) {
      const a = f50.indexOf(`CREATE FUNCTION public.${fn}`);
      const body50 = f50.slice(f50.indexOf('AS $fn$', a), f50.indexOf('$fn$;', a) + 5);
      expect(rb).toContain(body50);
    }
  });
});
