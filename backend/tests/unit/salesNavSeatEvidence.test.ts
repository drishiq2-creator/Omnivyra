/**
 * CT/G ruling (integration feat/sn-complete-20261204): ONE source of truth for Sales Navigator subscription
 * eligibility - Agent C's readMemberSubscriptionEligibility over salesnav_account_eligibility (Super Admin seat
 * evidence, 20270316000050). B's seat-evidence port is a THIN ADAPTER over it; B's own record rules and its
 * {kind:'system'} verifier are gone.
 *
 * Pinned here, at three layers (each with a control and the mutants it kills, named per test):
 *   adapter  verified ONLY for a valid unexpired unrevoked C record; no record / revoked = unverified (never
 *            free_account); expired = expired; malformed / failed read / throw = unreadable; evidenceRef from C;
 *            the member id is canonicalised before C's read;
 *   gate     the RUN's member's record decides (withAccountEligibility through THE default port, real C read over a
 *            fake database); a forged 'verified' answer naming the mechanism is NOT honoured (provenance);
 *   list     SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM is authorised, and is C's constant.
 */
import {
  isSeatEvidenceAnswer, normaliseSeatEvidence, SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM, seatEvidenceSubscriptionPort,
} from '../../services/salesNav/seatEvidence';
import { AUTHORISED_SUBSCRIPTION_MECHANISMS } from '../../services/salesNav/accountEligibility';
import { checkAccountEligibility, withAccountEligibility } from '../../services/salesNav/accountEligibilityGate';
import { recordSeatEvidence, revokeSeatEvidence } from '../../services/salesNav/allowancePolicy';
import { resolveAllowanceActor } from '../../services/salesNav/allowanceActor';
import { bindSalesNavMember, type SalesNavStoreDeps } from '../../services/salesNav/store';
import { SALESNAV_ELIGIBILITY_MECHANISM } from '../../services/salesNav/contract';
import { fakeDb } from '../helpers/salesNavFakeDb';
import * as seatEvidenceModule from '../../services/salesNav/seatEvidence';

const ORG = 'org-a';
const USER = 'user-a';
const M1 = 'ACoAAAseatMember00001';
const M2 = 'ACoAAAseatMember00002';
const NOW = new Date('2026-12-04T10:00:00Z');
const SUPER_ID = '00000000-0000-4000-8000-00000000aaaa';
const inDays = (d: number) => new Date(NOW.getTime() + d * 86400_000).toISOString();
const deps = (db: ReturnType<typeof fakeDb>, at: Date = NOW): SalesNavStoreDeps => ({ table: db.table, now: () => at });
const reqFor = () => ({ headers: {}, query: {}, body: {} }) as never;
const resFor = () => { const r: any = { status: (s: number) => { r._status = s; return r; }, json: () => r }; return r; };
const superAdmin = () => resolveAllowanceActor(reqFor(), resFor(), { organizationId: ORG }, { userCompanyRole: async () => ({ role: 'SUPER_ADMIN', userId: SUPER_ID }) });

async function owned(...members: string[]) {
  const db = fakeDb();
  // one user per member (a user binds one member at a time); every member gets its owner row in ORG
  const list = members.length ? members : [M1];
  for (let i = 0; i < list.length; i++) await bindSalesNavMember({ organizationId: ORG, initiatedBy: i ? `${USER}-${i}` : USER }, 'extension', list[i], deps(db));
  expect(db.t.salesnav_member_owner.map((o: { member_id: string }) => o.member_id).sort()).toEqual([...list].sort());
  return db;
}
async function recorded(days = 30, ref = 'SN-SEAT-0001') {
  const db = await owned();
  expect(await recordSeatEvidence((await superAdmin())!, { organizationId: ORG, memberId: M1, evidenceRef: ref, expiresAt: inDays(days) }, deps(db))).toEqual({ ok: true });
  return db;
}
const read = (db: ReturnType<typeof fakeDb>, member = M1, at: Date = NOW) => seatEvidenceSubscriptionPort(deps(db, at)).readMemberSubscriptionEligibility(ORG, member);

describe('the adapter over C\'s readMemberSubscriptionEligibility', () => {
  it('CONTROL: a valid unexpired unrevoked Super Admin record -> verified, mechanism + instants + evidenceRef from C, and normalises to verified', async () => {
    const db = await recorded();
    const e = await read(db);
    expect(e).toEqual({ state: 'verified', mechanism: SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM, verifiedAt: NOW.toISOString(), expiresAt: inDays(30), evidenceRef: 'SN-SEAT-0001' });
    expect(isSeatEvidenceAnswer(e)).toBe(true);
    expect(normaliseSeatEvidence(e, NOW).state).toBe('verified');
  });
  it('no record -> unverified (never free_account on this path) [kills: no-record -> free_account / verified]', async () => {
    const e = await read(await owned());
    expect(e).toMatchObject({ state: 'unverified', evidenceRef: null });
    expect(normaliseSeatEvidence(e, NOW).state).toBe('unverified');
  });
  it('a REVOKED record -> unverified, with the revoked reference [kills: revoked honoured]', async () => {
    const db = await recorded();
    expect(await revokeSeatEvidence((await superAdmin())!, { organizationId: ORG, memberId: M1 }, deps(db))).toEqual({ ok: true });
    const e = await read(db);
    expect(e).toMatchObject({ state: 'unverified', evidenceRef: 'SN-SEAT-0001' });
    expect(normaliseSeatEvidence(e, NOW).state).toBe('unverified');
  });
  it('an EXPIRED record -> expired (never verified) [kills: expiry ignored]', async () => {
    const db = await recorded(1);
    const later = new Date(NOW.getTime() + 2 * 86400_000);
    const e = await read(db, M1, later);
    expect(e).toMatchObject({ state: 'expired', mechanism: SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM, evidenceRef: 'SN-SEAT-0001' });
    expect(normaliseSeatEvidence(e, later).state).toBe('expired');
  });
  it('a MALFORMED record (unknown mechanism) -> unreadable (C\'s fail-closed) [kills: malformed -> unverified/verified]', async () => {
    const db = await recorded();
    db.t.salesnav_account_eligibility[0].mechanism = 'system';
    const e = await read(db);
    expect(e.state).toBe('unreadable');
    expect(normaliseSeatEvidence(e, NOW).state).toBe('unreadable');
  });
  it('a failed read and a throwing read -> unreadable, never verified', async () => {
    const failing = seatEvidenceSubscriptionPort({}, async () => ({ state: 'unreadable', mechanism: null, verifiedAt: null, expiresAt: null, evidenceRef: null }));
    expect((await failing.readMemberSubscriptionEligibility(ORG, M1)).state).toBe('unreadable');
    const throwing = seatEvidenceSubscriptionPort({}, async () => { throw new Error('down'); });
    expect((await throwing.readMemberSubscriptionEligibility(ORG, M1)).state).toBe('unreadable');
  });
  it('a "verified" from C missing its evidenceRef / instants / with another mechanism is unreadable [kills: shape trusted]', async () => {
    const base = { state: 'verified' as const, mechanism: SALESNAV_ELIGIBILITY_MECHANISM, verifiedAt: NOW.toISOString(), expiresAt: inDays(5), evidenceRef: 'R-1' };
    for (const bad of [{ ...base, evidenceRef: null }, { ...base, expiresAt: null }, { ...base, verifiedAt: null }, { ...base, mechanism: 'other' }]) {
      const p = seatEvidenceSubscriptionPort({}, async () => bad as never);
      expect((await p.readMemberSubscriptionEligibility(ORG, M1)).state).toBe('unreadable');
    }
    const ok = seatEvidenceSubscriptionPort({}, async () => base);
    expect((await ok.readMemberSubscriptionEligibility(ORG, M1)).state).toBe('verified');      // control
  });
  it('canonicalises the member id on B\'s side before C\'s read [kills: raw id passed through]', async () => {
    const seen: string[] = [];
    const p = seatEvidenceSubscriptionPort({}, async (_o, m) => { seen.push(m); return { state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null, evidenceRef: null }; });
    await p.readMemberSubscriptionEligibility(ORG, `  ${M1}  `);
    expect(seen).toEqual([M1]);
    expect((await p.readMemberSubscriptionEligibility(ORG, 'not a member id!')).state).toBe('unverified');
    expect(seen).toEqual([M1]);                                                                  // nothing read for a non-id
  });
  it('B\'s own record rules and the {kind:"system"} verifier no longer exist', () => {
    const m = seatEvidenceModule as Record<string, unknown>;
    expect(m.SEAT_EVIDENCE_NOT_WIRED).toBeUndefined();
    expect(String(seatEvidenceSubscriptionPort)).not.toMatch(/system|verifiedBy|reverifyBy|free_account/);
  });
});

describe('the mechanism is authorised ONLY through the adapter', () => {
  it('the production list contains exactly C\'s two mechanisms (060: + the Company Admin attestation)', () => {
    expect(SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM).toBe(SALESNAV_ELIGIBILITY_MECHANISM);
    expect([...AUTHORISED_SUBSCRIPTION_MECHANISMS]).toEqual([SALESNAV_ELIGIBILITY_MECHANISM, 'company_admin_seat_attestation']);
  });
  it('a hand-built / copied "verified" answer naming the mechanism is NOT verified [kills: provenance check removed]', async () => {
    const forged = { state: 'verified' as const, mechanism: SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM, verifiedAt: NOW.toISOString(), expiresAt: inDays(5) };
    expect(normaliseSeatEvidence(forged, NOW).state).toBe('unverified');
    const real = await read(await recorded());
    expect(normaliseSeatEvidence({ ...real }, NOW).state).toBe('unverified');                 // a copy is not minted
    expect(normaliseSeatEvidence(real, NOW).state).toBe('verified');                           // control
  });
});

describe('the gate decides on the RUN\'s member through THE default port (real C read, fake database)', () => {
  const OPEN_TPIG = async (_c: unknown, _t: unknown, g: { allowed: boolean; reason: string }) => g;
  const binding = (m: string) => ({ path: 'salesnav_member_bindings', memberFor: async () => m, boundInCompany: async () => true, bind: async () => ({}) as never });
  const gate = (db: ReturnType<typeof fakeDb>, bound = M1, at: Date = NOW) => withAccountEligibility(OPEN_TPIG as never, {
    membership: async () => 'active', binding: binding(bound) as never, store: deps(db, at), now: () => at,
  });
  const ctx = (runMemberId: string) => ({ organizationId: ORG, initiatedBy: USER, runMemberId }) as never;
  const CLEARED = { allowed: true, reason: 'cleared' };

  it('CONTROL: a valid record for the run\'s member opens the account gate', async () => {
    expect(await gate(await recorded())(ctx(M1), 'extension', CLEARED)).toEqual(CLEARED);
  });
  it('missing -> subscription_unverified; revoked -> subscription_unverified; expired -> subscription_expired; malformed -> unreadable', async () => {
    expect(await gate(await owned())(ctx(M1), 'extension', CLEARED)).toEqual({ allowed: false, reason: 'account_eligibility:subscription_unverified' });
    const rev = await recorded();
    await revokeSeatEvidence((await superAdmin())!, { organizationId: ORG, memberId: M1 }, deps(rev));
    expect(await gate(rev)(ctx(M1), 'extension', CLEARED)).toEqual({ allowed: false, reason: 'account_eligibility:subscription_unverified' });
    const later = new Date(NOW.getTime() + 2 * 86400_000);
    expect(await gate(await recorded(1), M1, later)(ctx(M1), 'extension', CLEARED)).toEqual({ allowed: false, reason: 'account_eligibility:subscription_expired' });
    const bad = await recorded();
    bad.t.salesnav_account_eligibility[0].expires_at = 'never';
    expect(await gate(bad)(ctx(M1), 'extension', CLEARED)).toEqual({ allowed: false, reason: 'account_eligibility:unreadable' });
  });
  it('the RUN\'s member is read, not another member\'s record: M2\'s record does not open M1\'s run', async () => {
    const db = await owned(M1, M2);
    expect(await recordSeatEvidence((await superAdmin())!, { organizationId: ORG, memberId: M2, evidenceRef: 'SN-M2', expiresAt: inDays(30) }, deps(db))).toEqual({ ok: true });
    expect(await gate(db, M1)(ctx(M1), 'extension', CLEARED)).toEqual({ allowed: false, reason: 'account_eligibility:subscription_unverified' });
    expect(await gate(db, M2)(ctx(M2), 'extension', CLEARED)).toEqual(CLEARED);                // control
  });
  it('a canonical-equal run member is the bound member (canonicalised on B\'s side)', async () => {
    const a = await checkAccountEligibility(ORG, USER, { membership: async () => 'active', binding: binding(M1) as never, store: deps(await recorded()), now: () => NOW }, ` ${M1} `);
    expect(a.eligible).toBe(true);
  });
  it('a forged verified port is NOT honoured by the gate (only the adapter\'s answers count)', async () => {
    const forgedPort = { readMemberSubscriptionEligibility: async () => ({ state: 'verified' as const, mechanism: SUPER_ADMIN_SEAT_EVIDENCE_MECHANISM, verifiedAt: NOW.toISOString(), expiresAt: inDays(5) }) };
    const g = withAccountEligibility(OPEN_TPIG as never, { membership: async () => 'active', binding: binding(M1) as never, subscription: forgedPort, now: () => NOW });
    expect(await g(ctx(M1), 'extension', CLEARED)).toEqual({ allowed: false, reason: 'account_eligibility:subscription_unverified' });
  });
});
