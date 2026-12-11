/**
 * Test helper: the REAL seat-evidence adapter (seatEvidence.ts) over ONE case of the shared TPIG currency fixture
 * (backend/tests/fixtures/tpigCurrencyParity.json) - the attestation read stamped as the case says, and the agreement
 * decision from the real governance rule (decideFromRows -> findCurrentAcceptance) over the case's rows. Used by the
 * display-path suites (owner brief §7) so they decide "lapsed / current" exactly as the run gate does.
 */
import fixture from '../fixtures/tpigCurrencyParity.json';
import { decideFromRows } from '../../services/tpig/governanceService';
import { type TpigLedgerRow } from '../../services/tpig/integrationAgreementLedger';
import { seatEvidenceSubscriptionPort } from '../../services/salesNav/seatEvidence';
import type { MemberSubscriptionEligibilityPort } from '../../services/salesNav/accountEligibilityGate';
import { snAttestationCatalogue, snAttestationWording } from './snAttestationCatalogue';

type Row = { id: string; text: string; grantedAt: string; revoked: boolean; version?: string };
type Case = { name: string; catalogue: string; catalogueVersion?: string; stamped: string | null; rows: Row[] };
const NOW = new Date('2027-03-15T12:00:00.000Z');
const texts = fixture.texts as Record<string, string>;
const ids = fixture.rowIds as Record<string, string>;

export function fixtureCase(name: string): Case {
  const c = (fixture.cases as Case[]).find((x) => x.name === name);
  if (!c) throw new Error(`no fixture case ${name}`);
  return c;
}

/** The seat-evidence port for `name`, optionally with the catalogue moved (e.g. back to the stamped text). */
export function fixturePort(name: string, over: Partial<Case> = {}): MemberSubscriptionEligibilityPort {
  const c = { ...fixtureCase(name), ...over };
  const rows: TpigLedgerRow[] = [...c.rows].sort((x, y) => Date.parse(y.grantedAt) - Date.parse(x.grantedAt)).map((r) => ({
    id: ids[r.id], consent_version: r.version ?? fixture.version, granted_by: null, granted_at: r.grantedAt,
    revoked_at: r.revoked ? '2027-03-12T00:00:00Z' : null, scope_snapshot: [],
    metadata: { text_sha256: texts[r.text], agreement_status: 'approved', agreement_id: fixture.agreementId },
  }));
  const agreement = {
    agreementId: fixture.agreementId, kind: 'provider', providerKey: 'salesnav:linkedin_sales_navigator',
    version: c.catalogueVersion ?? fixture.version, status: 'approved', placeholder: false, material: true,
    textSha256: texts[c.catalogue], text: 'x', scopes: [],
  } as never;
  const stampedVersion = c.rows.find((r) => r.id === c.stamped)?.version ?? fixture.version;
  return seatEvidenceSubscriptionPort({}, (async () => (c.stamped
    ? { state: 'verified', mechanism: 'company_admin_seat_attestation', verifiedAt: '2027-03-03T00:00:00Z', expiresAt: '2028-03-03T00:00:00Z',
        evidenceRef: 'ATT-FIXTURE-1', tpigConsentRecordId: ids[c.stamped], agreementVersion: stampedVersion,
        // SN §3: the attestation WORDING it was made under (the stamped agreement version's section)
        consentTextVersion: snAttestationWording(stampedVersion).version }
    : { state: 'unverified', mechanism: null, verifiedAt: null, expiresAt: null, evidenceRef: null })) as never,
  (async () => decideFromRows({ agreement, providerKey: 'salesnav:linkedin_sales_navigator', rows, now: NOW })) as never,
  // SN §3: the CURRENT attestation wording comes from the case's catalogue version (the wording itself never changes here)
  snAttestationCatalogue(c.catalogueVersion ?? fixture.version));
}
