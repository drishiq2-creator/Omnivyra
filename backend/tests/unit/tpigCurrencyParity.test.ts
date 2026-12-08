/**
 * 20270316000100 / owner option (a): Node and SQL decide "does this Company Admin seat attestation count" from the SAME
 * fixture (backend/tests/fixtures/tpigCurrencyParity.json). This suite is the NODE side: the real seat-evidence adapter
 * (seatEvidence.ts) asking the real governance rule (governanceService.decideFromRows -> findCurrentAcceptance) over the
 * fixture's rows. The SQL side reads the same JSON: backend/tests/realschema/tpig_currency_parity.test.ts and the
 * package replay (salesnav_allowance_limits after 100, and at its 060 pre-image).
 *
 * FORWARD FLOW (the one divergence, by design): A accepted, attestation stamped with A, B accepted (text changed under
 * the same version), A still live. SQL alone counts it under (a) (it cannot see the catalogue's current text); the Node
 * gate lapses it, and the Node gate runs before every reservation (population + order pinned in
 * salesNavAllowanceCallerPopulation.test.ts), so the END-TO-END answer is refused / 0.
 */
import fixture from '../fixtures/tpigCurrencyParity.json';
import { decideFromRows } from '../../services/tpig/governanceService';
import { type TpigLedgerRow } from '../../services/tpig/integrationAgreementLedger';
import { seatEvidenceSubscriptionPort } from '../../services/salesNav/seatEvidence';
import { withAccountEligibility } from '../../services/salesNav/accountEligibilityGate';
import { evaluateExecutionGovernance } from '../../services/automationControlPlane/executionGovernance';

type Case = (typeof fixture.cases)[number];
const NOW = new Date('2027-03-15T12:00:00.000Z');
const USER = 'a0000000-0000-4000-8000-000000000001';
const textOf = (k: string) => (fixture.texts as Record<string, string>)[k];
const idOf = (k: string) => (fixture.rowIds as Record<string, string>)[k];

/** The fixture's rows as the ledger read returns them: newest first. */
function rowsOf(c: Case): TpigLedgerRow[] {
  return [...c.rows].sort((x, y) => Date.parse(y.grantedAt) - Date.parse(x.grantedAt)).map((r) => ({
    id: idOf(r.id), consent_version: fixture.version, granted_by: USER, granted_at: r.grantedAt,
    revoked_at: r.revoked ? '2027-03-12T00:00:00Z' : null, scope_snapshot: [],
    metadata: { text_sha256: textOf(r.text), agreement_status: 'approved', agreement_id: fixture.agreementId },
  }));
}
/** The catalogue's CURRENT agreement for the case (version + text hash only matter to the rule). */
const agreementOf = (c: Case) => ({
  agreementId: fixture.agreementId, kind: 'provider', providerKey: 'salesnav:linkedin_sales_navigator', version: fixture.version,
  status: 'approved', placeholder: false, material: true, textSha256: textOf(c.catalogue), text: 'x', scopes: [],
}) as never;
const decideFor = (c: Case) => async () => decideFromRows({ agreement: agreementOf(c), providerKey: 'salesnav:linkedin_sales_navigator', rows: rowsOf(c), now: NOW });
const readFor = (c: Case) => async () => (c.stamped
  ? { state: 'verified', mechanism: 'company_admin_seat_attestation', verifiedAt: '2027-03-03T00:00:00Z', expiresAt: '2028-03-03T00:00:00Z',
      evidenceRef: 'ATT-PARITY-1', tpigConsentRecordId: idOf(c.stamped), agreementVersion: fixture.version }
  : { state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null, evidenceRef: null }) as never;
const nodeCounts = async (c: Case) => {
  const a = await seatEvidenceSubscriptionPort({}, readFor(c), decideFor(c) as never).readMemberSubscriptionEligibility(fixture.organizationId, fixture.memberId);
  return a.state === 'verified';
};

describe('TPIG currency parity: the Node side of the shared fixture', () => {
  it('the fixture covers the five required cases + the forward flow + a control', () => {
    expect(fixture.cases.map((c) => c.name)).toEqual(expect.arrayContaining([
      'revert_loop_live_A_live_B_catalogue_A', 'withdrawn_newest_B_with_A_live', 'non_current_text_live_only',
      'withdrawn_row_matching_the_pair', 'no_rows', 'forward_flow_A_stamped_then_B_accepted_A_live', 'control_single_live_A',
    ]));
  });

  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s: Node answer = fixture.node; parity with fixture.sql exactly where parity=true', async (_n, c) => {
    const n = await nodeCounts(c);
    expect(n).toBe(c.node);
    if (c.parity) expect(n).toBe(c.sql);
    else expect([n, c.sql]).toEqual([false, true]);   // the documented class: SQL counts, Node lapses (Node runs first)
  });

  it('exactly two cases are the documented divergence, both "the stamped text is no longer current"', () => {
    const div = fixture.cases.filter((c) => !c.parity);
    expect(div.map((c) => c.name).sort()).toEqual(['forward_flow_A_stamped_then_B_accepted_A_live', 'non_current_text_live_only']);
    for (const c of div) expect(c.stamped).not.toBe(c.catalogue);
  });
});

describe('FORWARD FLOW end to end: A stamped, B accepted (text changed), A still live -> refused before any reservation', () => {
  const ff = fixture.cases.find((c) => c.name === 'forward_flow_A_stamped_then_B_accepted_A_live')!;
  const govFor = (c: Case) => withAccountEligibility(async () => ({ allowed: true, reason: 'tpig:current' }), {
    membership: async () => 'active', binding: { memberFor: async () => fixture.memberId } as never,
    subscription: seatEvidenceSubscriptionPort({}, readFor(c), decideFor(c) as never), now: () => NOW,
  });
  const ctx = { organizationId: fixture.organizationId, initiatedBy: USER, runMemberId: fixture.memberId } as never;

  it('scenario exists: A live and stamped, B live and newer, catalogue at B', () => {
    const rows = rowsOf(ff);
    expect(rows.map((r) => [r.id, r.revoked_at])).toEqual([[idOf('B'), null], [idOf('A'), null]]);
    expect(ff.stamped).toBe('A');
    expect(ff.catalogue).toBe('B');
  });

  it('the execution governance (what decideNextPage asks before reserveSalesNavQuota) is CLOSED by the account gate', async () => {
    const d = await evaluateExecutionGovernance(ctx, 'extension', { gate: async () => ({ allowed: true, reason: 'open' }), governance: govFor(ff) } as never);
    expect(d.decision).toBe('closed');
    expect(d.reason).toMatch(/^account_eligibility:/);
  });

  it('CONTROL: the same rows with the catalogue still at A -> open (the attestation counts)', async () => {
    const atA = { ...ff, catalogue: 'A' } as Case;
    const d = await evaluateExecutionGovernance(ctx, 'extension', { gate: async () => ({ allowed: true, reason: 'open' }), governance: govFor(atA) } as never);
    expect(d.decision).toBe('open');
  });
});
