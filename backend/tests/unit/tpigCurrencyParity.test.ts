/**
 * TPIG currency: Node vs SQL over ONE shared fixture (backend/tests/fixtures/tpigCurrencyParity.json). This suite is the
 * NODE side: the real seat-evidence adapter (seatEvidence.ts) asking the real governance rule
 * (governanceService.decideFromRows -> findCurrentAcceptance) over each case's rows. The SQL side reads the same JSON:
 * backend/tests/realschema/tpig_currency_parity.test.ts and the package replay ask salesnav_allowance_limits AS APPLIED
 * (20270316000060; 20270316000100 does not change it - coordinator decision 2026-12-08).
 *
 * INVARIANT (coordinator, 2026-12-08): SQL is never LOOSER than Node - if Node refuses, SQL refuses too; a difference is
 * allowed only in the fail-closed direction (SQL stricter: the revert loop, where 060's "newest row" rule lapses an
 * attestation Node still honours; the §7 displays name it). The ONLY exceptions are fixture.knownSqlLooser, the
 * pre-existing 060 gap (G-SEATS060 F-3: the database cannot see the catalogue's current version / text), pinned by name
 * so any NEW looser case turns this suite red; the Node run gate and the §7 displays refuse / show 0 for them.
 *
 * KNOWN, DOCUMENTED (G F5 on §3, 2026-12-12 - documentation only, no migration change): the attestation WORDING
 * currency is Node-only too. 060's SQL (20270316000060 salesnav_allowance_limits v_sum, :245, and the per-account
 * status) never reads consent_text_version, so a seat attested under wording that has since changed (agreement still
 * current) is still COUNTED by the database. Node refuses it: the seat-evidence adapter answers 'unverified' /
 * 'attestation_wording_changed' (seatEvidence.ts), so the run gate closes the run before any reservation
 * (loop.ts:191-203, evaluateExecutionGovernance) and every §7 display shows 0 + that word (allowanceDisplay.ts; the
 * Company Admin eligible-allocation total excludes it, allocationRoutes.ts). It is NOT a case of this fixture: the
 * fixture holds the wording constant (see wordingCat), so knownSqlLooser stays exactly F-3. The database-side
 * consequence is display-only (the company sum may include a seat no run can use).
 */
import fixture from '../fixtures/tpigCurrencyParity.json';
import { decideFromRows } from '../../services/tpig/governanceService';
import { type TpigLedgerRow } from '../../services/tpig/integrationAgreementLedger';
import { seatEvidenceSubscriptionPort } from '../../services/salesNav/seatEvidence';
import { snAttestationCatalogue, snAttestationWording } from '../helpers/snAttestationCatalogue';
import { withAccountEligibility } from '../../services/salesNav/accountEligibilityGate';
import { evaluateExecutionGovernance } from '../../services/automationControlPlane/executionGovernance';

type Row = { id: string; text: string; grantedAt: string; revoked: boolean; version?: string };
type Case = { name: string; catalogue: string; catalogueVersion?: string; stamped: string | null; rows: Row[]; node: boolean; sql: boolean };
const CASES = fixture.cases as Case[];
const NOW = new Date('2027-03-15T12:00:00.000Z');
const USER = 'a0000000-0000-4000-8000-000000000001';
const textOf = (k: string) => (fixture.texts as Record<string, string>)[k];
const idOf = (k: string) => (fixture.rowIds as Record<string, string>)[k];
const versionOfRow = (c: Case, id: string | null) => c.rows.find((r) => r.id === id)?.version ?? fixture.version;

/** The fixture's rows as the ledger read returns them: newest first. */
function rowsOf(c: Case): TpigLedgerRow[] {
  return [...c.rows].sort((x, y) => Date.parse(y.grantedAt) - Date.parse(x.grantedAt)).map((r) => ({
    id: idOf(r.id), consent_version: r.version ?? fixture.version, granted_by: USER, granted_at: r.grantedAt,
    revoked_at: r.revoked ? '2027-03-12T00:00:00Z' : null, scope_snapshot: [],
    metadata: { text_sha256: textOf(r.text), agreement_status: 'approved', agreement_id: fixture.agreementId },
  }));
}
const agreementOf = (c: Case) => ({
  agreementId: fixture.agreementId, kind: 'provider', providerKey: 'salesnav:linkedin_sales_navigator', version: c.catalogueVersion ?? fixture.version,
  status: 'approved', placeholder: false, material: true, textSha256: textOf(c.catalogue), text: 'x', scopes: [],
}) as never;
const decideFor = (c: Case) => async () => decideFromRows({ agreement: agreementOf(c), providerKey: 'salesnav:linkedin_sales_navigator', rows: rowsOf(c), now: NOW });
const readFor = (c: Case) => async () => (c.stamped
  ? { state: 'verified', mechanism: 'company_admin_seat_attestation', verifiedAt: '2027-03-03T00:00:00Z', expiresAt: '2028-03-03T00:00:00Z',
      evidenceRef: 'ATT-PARITY-1', tpigConsentRecordId: idOf(c.stamped), agreementVersion: versionOfRow(c, c.stamped),
      // SN §3: the attestation WORDING it was made under (held constant across the fixture - see wordingCat)
      consentTextVersion: snAttestationWording(versionOfRow(c, c.stamped)).version }
  : { state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null, evidenceRef: null }) as never;
/** SN §3: the CURRENT attestation wording at the case's catalogue version (the wording text never changes in this fixture). */
const wordingCat = (c: Case) => snAttestationCatalogue((c as { catalogueVersion?: string }).catalogueVersion ?? (fixture as { version: string }).version);
const nodeCounts = async (c: Case) => {
  const a = await seatEvidenceSubscriptionPort({}, readFor(c), decideFor(c) as never, wordingCat(c)).readMemberSubscriptionEligibility(fixture.organizationId, fixture.memberId);
  return a.state === 'verified';
};

/** THE invariant check: the cases where SQL honours an attestation Node refuses (SQL LOOSER than Node). */
export function sqlLooserThanNode(cases: ReadonlyArray<{ name: string; node: boolean; sql: boolean }>): string[] {
  return cases.filter((c) => !c.node && c.sql).map((c) => c.name).sort();
}

describe('TPIG currency: the Node side of the shared fixture', () => {
  it('the fixture covers the required cases (incl. the version change, the revert loop and its recovery) + a control', () => {
    expect(CASES.map((c) => c.name)).toEqual(expect.arrayContaining([
      'control_single_live_A', 'revert_loop_live_A_live_B_catalogue_A', 'withdrawn_newest_B_with_A_live',
      'revert_loop_recovered_withdraw_A_reaccept_C_reattest', 'non_current_text_live_only', 'version_published_not_accepted',
      'withdrawn_row_matching_the_pair', 'no_rows', 'forward_flow_A_stamped_then_B_accepted_A_live', 'version_change_v1_stamped_v2_accepted',
    ]));
  });

  it.each(CASES.map((c) => [c.name, c] as const))('%s: the Node answer = fixture.node', async (_n, c) => {
    expect(await nodeCounts(c)).toBe(c.node);
  });

  it('INVARIANT: SQL is never looser than Node, except exactly the pinned pre-existing 060 cases (F-3)', () => {
    expect(sqlLooserThanNode(CASES)).toEqual([...fixture.knownSqlLooser].sort());
    // every OTHER difference is fail-closed (SQL stricter), and is named
    expect(CASES.filter((c) => c.node && !c.sql).map((c) => c.name).sort())
      .toEqual(['revert_loop_live_A_live_B_catalogue_A', 'withdrawn_newest_B_with_A_live']);
  });

  it('INVARIANT FAILING CONTROL: a case where SQL counts but Node refuses, outside the pinned list, turns it red', () => {
    const mutant = [...CASES, { name: 'forward_flow_if_sql_counted', node: false, sql: true }];
    expect(sqlLooserThanNode(mutant)).not.toEqual([...fixture.knownSqlLooser].sort());
    // and a mutant of the comparison itself (looser read as "node true, sql false") would miss the pinned cases
    const wrongWay = (cs: typeof CASES) => cs.filter((c) => c.node && !c.sql).map((c) => c.name).sort();
    expect(wrongWay(CASES)).not.toEqual([...fixture.knownSqlLooser].sort());
  });

  it('the known looser cases are exactly "the catalogue moved past the stamped acceptance and nothing newer was accepted"', () => {
    for (const name of fixture.knownSqlLooser) {
      const c = CASES.find((x) => x.name === name)!;
      const stamped = c.rows.find((r) => r.id === c.stamped)!;
      expect([stamped.text, stamped.version ?? fixture.version]).not.toEqual([c.catalogue, c.catalogueVersion ?? fixture.version]);
      expect(c.rows.filter((r) => Date.parse(r.grantedAt) > Date.parse(stamped.grantedAt))).toEqual([]);
    }
  });

  it('RECOVERY (revert loop): withdrawing the newer B does NOT restore it at 060 (a withdrawn row still counts as newer); withdrawing A, accepting again (C) and re-recording the attestation on C does - Node and SQL agree', async () => {
    const afterWithdrawB = CASES.find((c) => c.name === 'withdrawn_newest_B_with_A_live')!;
    expect([await nodeCounts(afterWithdrawB), afterWithdrawB.sql]).toEqual([true, false]);
    const recovered = CASES.find((c) => c.name === 'revert_loop_recovered_withdraw_A_reaccept_C_reattest')!;
    expect([await nodeCounts(recovered), recovered.sql]).toEqual([true, true]);
  });
});

describe.each([
  ['forward_flow_A_stamped_then_B_accepted_A_live'], ['version_change_v1_stamped_v2_accepted'],
])('%s end to end: Node and SQL both refuse; the run gate is closed', (caseName) => {
  const ff = CASES.find((c) => c.name === caseName)!;
  const govFor = (c: Case) => withAccountEligibility(async () => ({ allowed: true, reason: 'tpig:current' }), {
    membership: async () => 'active', binding: { memberFor: async () => fixture.memberId } as never,
    subscription: seatEvidenceSubscriptionPort({}, readFor(c), decideFor(c) as never, wordingCat(c)), now: () => NOW,
  });
  const ctx = { organizationId: fixture.organizationId, initiatedBy: USER, runMemberId: fixture.memberId } as never;
  it('scenario exists: the stamped acceptance A is live; a newer acceptance B is the current one', () => {
    expect(rowsOf(ff).map((r) => [r.id, r.revoked_at])).toEqual([[idOf('B'), null], [idOf('A'), null]]);
    expect([ff.stamped, ff.catalogue, ff.node, ff.sql]).toEqual(['A', 'B', false, false]);
  });
  it('the execution governance is CLOSED by the account gate', async () => {
    const d = await evaluateExecutionGovernance(ctx, 'extension', { gate: async () => ({ allowed: true, reason: 'open' }), governance: govFor(ff) } as never);
    expect([d.decision, d.reason.startsWith('account_eligibility:')]).toEqual(['closed', true]);
  });
  it('CONTROL: catalogue still at the stamped (version, text) -> open', async () => {
    const stamped = ff.rows.find((r) => r.id === 'A')!;
    const atA = { ...ff, catalogue: 'A', catalogueVersion: stamped.version ?? fixture.version } as Case;
    const d = await evaluateExecutionGovernance(ctx, 'extension', { gate: async () => ({ allowed: true, reason: 'open' }), governance: govFor(atA) } as never);
    expect(d.decision).toBe('open');
  });
});
