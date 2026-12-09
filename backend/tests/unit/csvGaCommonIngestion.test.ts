/**
 * CSV GA §13 — CSV is ONE acquisition source into the common, tenant-scoped Prospect Intelligence ingestion.
 *
 * Verification (not a rebuild). REAL here: ingestLeadBatch, the adapter registry and the csv / crm / manual
 * adapters, the orchestrator, WS-1 prospect resolution and the provenance contribution writer (against an in-memory
 * table that enforces the two database rules that matter: one prospect per (tenant, source key) and ONE originating
 * contribution per prospect). DOUBLED: the person resolver, as an in-memory (tenant, email) -> person store, so the
 * test observes WHAT the orchestrator asks it — the identity question must not depend on the source — and the
 * operator-asserted conflict guard it must send for CSV rows. Suppression/consent through the same path is proven
 * per source in g2ImportOptOutPreservation.test.ts (csv, manual, crm) and is not duplicated here.
 */
export {};

type Row = Record<string, unknown>;
const db = { tables: {} as Record<string, Row[]>, nextId: 1 };

const UNIQUE: Record<string, string[][]> = {
  canonical_leads: [['company_id', 'external_lead_key']],
  canonical_users: [['company_id', 'external_user_key']],
  prospect_source_contributions: [['organization_id', 'canonical_lead_id', 'external_ref']],
};

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const filters: Array<[string, unknown]> = [];
    let op: 'select' | 'insert' | 'update' = 'select';
    let payload: Row = {};
    const rows = (): Row[] => (db.tables[table] ??= []);
    const exec = async (): Promise<{ data: unknown; error: unknown }> => {
      await Promise.resolve();
      if (op === 'insert') {
        for (const cols of UNIQUE[table] ?? []) {
          if (rows().some((r) => cols.every((c) => r[c] === payload[c]))) {
            return { data: null, error: { code: '23505', message: `duplicate key ${table}`, details: 'uq_psc_org_lead_external_ref' } };
          }
        }
        if (table === 'prospect_source_contributions' && payload.contribution_role === 'originating'
          && rows().some((r) => r.canonical_lead_id === payload.canonical_lead_id && r.contribution_role === 'originating')) {
          return { data: null, error: { code: '23505', message: 'uq_psc_one_originating_per_lead', details: '' } };
        }
        const created = { id: `${table}-${db.nextId++}`, ...payload };
        rows().push(created);
        return { data: created, error: null };
      }
      const hits = rows().filter((r) => filters.every(([c, v]) => r[c] === v));
      if (op === 'update') { hits.forEach((h) => Object.assign(h, payload)); return { data: hits, error: null }; }
      return { data: hits, error: null };
    };
    const api: Record<string, unknown> = {
      select: () => api,
      insert: (p: Row) => { op = 'insert'; payload = p; return api; },
      update: (p: Row) => { op = 'update'; payload = p; return api; },
      upsert: (p: Row) => { op = 'insert'; payload = p; return api; },
      eq: (c: string, v: unknown) => { filters.push([c, v]); return api; },
      is: (c: string, v: unknown) => { filters.push([c, v]); return api; },
      in: () => api, order: () => api, limit: () => api,
      maybeSingle: () => exec().then((r) => ({ data: Array.isArray(r.data) ? ((r.data as Row[])[0] ?? null) : r.data, error: r.error })),
      single: () => exec().then((r) => ({ data: Array.isArray(r.data) ? ((r.data as Row[])[0] ?? null) : r.data, error: r.error })),
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => exec().then(res, rej),
    };
    return api;
  },
  ownedDbRpc: async () => ({ data: null, error: null }),
}));

jest.mock('../../services/featureFlagService', () => ({ evaluateFeatureFlag: jest.fn(async () => ({ enabled: true, reason: 'test' })) }));

// The person resolver, doubled as a (tenant, email) store. Records every question it is asked.
const persons = new Map<string, { id: string; fullName: string | null }>();
const identityCalls: Array<Record<string, unknown>> = [];
class IdentityConflictDouble extends Error {
  readonly reason = 'phone_match_email_mismatch';
  readonly matchedBy = 'email';
  constructor(readonly conflictingPersonId: string) { super('identity conflict'); this.name = 'IdentityConflictError'; }
}
jest.mock('../../services/identityResolutionService', () => ({
  ...(jest.requireActual('../../services/identityResolutionService') as object),
  resolveUnifiedPerson: jest.fn(async (input: Record<string, unknown>) => {
    identityCalls.push(input);
    const email = String(input.email ?? '').toLowerCase();
    const k = `${input.companyId}|${email}`;
    const existing = persons.get(k);
    if (existing) {
      return { unifiedPersonId: existing.id, matchedBy: 'email', created: false };
    }
    const id = `person-${persons.size + 1}`;
    persons.set(k, { id, fullName: (input.conflictGuard as { fullName?: string } | undefined)?.fullName ?? null });
    return { unifiedPersonId: id, matchedBy: 'created', created: true };
  }),
}));
jest.mock('../../services/prospectIdentity/accountResolution', () => ({
  resolveOrCreateAccount: jest.fn(async () => ({ accountId: null, outcome: 'insufficient_evidence' })),
  attachPersonToAccount: jest.fn(async () => ({ attached: false, reason: 'n/a' })),
}));
jest.mock('../../services/prospectIdentity/ingestionBoundary', () => ({
  ingestSourceRecord: jest.fn(async () => ({ sourceRecordId: `sr-${db.nextId++}`, outcome: 'created', canonicalApplied: [], canonicalWithheld: [] })),
}));
const detectAndParkDuplicates = jest.fn(async () => ({ detected: [], parked: 0, alreadyOpen: 0 }));
jest.mock('../../services/prospectIdentity/personDuplicates', () => ({ detectAndParkDuplicates: (...a: unknown[]) => detectAndParkDuplicates(...(a as [])) }));
jest.mock('../../services/leadIntelligence/durableLeadIntelligenceSink', () => ({
  durableLeadIntelligenceSink: { emit: jest.fn(async () => ({ status: 'persisted', leadId: 'li-1', reason: null, warnings: [], error: null })) },
}));
jest.mock('../../services/prospectProvenance/identityReconciliation', () => ({
  ...(jest.requireActual('../../services/prospectProvenance/identityReconciliation') as object),
  reconcileVerifiedPersonIdentities: jest.fn(async () => []),
}));
jest.mock('../../services/execution/suppressionService', () => ({
  ...(jest.requireActual('../../services/execution/suppressionService') as object),
  isSuppressed: jest.fn(async () => ({ suppressed: false })),
  addSuppression: jest.fn(async () => ({ complete: true })),
}));

import { registerBuiltInLeadSources } from '../../services/leadIngestion';
import { ingestLeadBatch } from '../../services/leadIngestion/orchestrator';

const ORG_A = '00000000-0000-4000-8000-0000000000aa';
const ORG_B = '00000000-0000-4000-8000-0000000000bb';
const EMAIL = 'dana@example.com';

const leads = () => db.tables.canonical_leads ?? [];
const contributions = () => db.tables.prospect_source_contributions ?? [];

beforeAll(() => registerBuiltInLeadSources());
beforeEach(() => {
  db.tables = {}; db.nextId = 1; persons.clear(); identityCalls.length = 0;
  detectAndParkDuplicates.mockClear();
  process.env.ENABLE_LEAD_INGESTION = 'true';
});
afterEach(() => { delete process.env.ENABLE_LEAD_INGESTION; });

describe('CSV GA §13 — CSV feeds the common tenant-scoped PI ingestion', () => {
  it('a CSV row becomes a canonical Prospect anchored to the resolved person, with a csv ORIGINATING contribution', async () => {
    const r = await ingestLeadBatch({ organizationId: ORG_A, source: 'csv', records: [{ email: EMAIL, fullName: 'Dana Example' }], ingestionRunId: 'run-1' });
    expect(r.outcomes[0]).toMatchObject({ ok: true, prospectOutcome: 'created', personId: 'person-1' });
    expect(leads()).toHaveLength(1);
    expect(leads()[0]).toMatchObject({ company_id: ORG_A, unified_person_id: 'person-1', source: 'csv' });
    expect(contributions()).toHaveLength(1);
    expect(contributions()[0]).toMatchObject({ organization_id: ORG_A, source_category: 'csv', contribution_role: 'originating', ingestion_run_id: 'run-1' });
  });

  it('the SAME person arriving through CRM and manual entry is the SAME person (identity is asked by email, not by source)', async () => {
    await ingestLeadBatch({ organizationId: ORG_A, source: 'csv', records: [{ email: EMAIL, fullName: 'Dana Example' }] });
    const crm = await ingestLeadBatch({ organizationId: ORG_A, source: 'crm', records: [{ externalId: 'CRM-9', email: EMAIL, fullName: 'Dana Example' }] });
    const manual = await ingestLeadBatch({ organizationId: ORG_A, source: 'manual', records: [{ email: EMAIL, fullName: 'Dana Example' }] });
    expect(crm.outcomes[0].personId).toBe('person-1');
    expect(manual.outcomes[0].personId).toBe('person-1');
    expect(persons.size).toBe(1);
    // Every source asked the identity question with the same tenant + email; none passed its source as a key.
    for (const call of identityCalls) {
      expect(call).toMatchObject({ companyId: ORG_A, email: EMAIL });
      expect(call).not.toHaveProperty('source');
    }
    // Each source keeps its OWN prospect record (attribution per source), all anchored to the one person.
    expect(new Set(leads().map((l) => l.unified_person_id))).toEqual(new Set(['person-1']));
    expect(leads().map((l) => String(l.external_lead_key).split(':')[0]).sort()).toEqual(['crm', 'csv', 'manual']);
  });

  it('re-importing the same CSV row creates no second Prospect and no second originating attribution', async () => {
    await ingestLeadBatch({ organizationId: ORG_A, source: 'csv', records: [{ email: EMAIL }], ingestionRunId: 'run-1' });
    const again = await ingestLeadBatch({ organizationId: ORG_A, source: 'csv', records: [{ email: EMAIL }], ingestionRunId: 'run-2' });
    expect(again.outcomes[0].prospectOutcome).toBe('matched');
    expect(leads()).toHaveLength(1);
    expect(contributions().filter((c) => c.contribution_role === 'originating')).toHaveLength(1);
    // The original batch attribution is the one that stays.
    expect(contributions()[0].ingestion_run_id).toBe('run-1');
  });

  it('a CSV row is OPERATOR-ASSERTED: the orchestrator sends the identity conflict guard (no silent merge on uncertain identity)', async () => {
    await ingestLeadBatch({ organizationId: ORG_A, source: 'csv', records: [{ email: EMAIL, fullName: 'Dana Example' }] });
    expect(identityCalls[0].conflictGuard).toEqual(expect.objectContaining({ fullName: 'Dana Example' }));
  });

  it('the guard carries THIS row name, so a different human at the same address is refused rather than attached', async () => {
    await ingestLeadBatch({ organizationId: ORG_A, source: 'csv', records: [{ email: EMAIL, fullName: 'Other Person' }] });
    expect(identityCalls[0].conflictGuard).toEqual(expect.objectContaining({ fullName: 'Other Person' }));
  });

  it('a refused identity (conflict) fails the record and writes NO prospect: never an unsafe merge', async () => {
    const { resolveUnifiedPerson } = jest.requireMock('../../services/identityResolutionService') as { resolveUnifiedPerson: jest.Mock };
    resolveUnifiedPerson.mockImplementationOnce(async () => { throw new IdentityConflictDouble('person-9'); });
    const r = await ingestLeadBatch({ organizationId: ORG_A, source: 'csv', records: [{ email: EMAIL, fullName: 'Someone Else' }] });
    expect(r.outcomes[0]).toMatchObject({ ok: false, rejection: 'identity_conflict', identityConflict: { conflictingPersonId: 'person-9' } });
    expect(leads()).toHaveLength(0);
    expect(contributions()).toHaveLength(0);
  });

  it('the same email in ANOTHER tenant is a different person and a different prospect (no cross-tenant dedup)', async () => {
    await ingestLeadBatch({ organizationId: ORG_A, source: 'csv', records: [{ email: EMAIL }] });
    const b = await ingestLeadBatch({ organizationId: ORG_B, source: 'csv', records: [{ email: EMAIL }] });
    expect(b.outcomes[0].personId).toBe('person-2');
    expect(leads().map((l) => l.company_id).sort()).toEqual([ORG_A, ORG_B].sort());
    // The csv identity key itself is tenant-scoped (csvExternalId hashes the tenant in), so even the key differs.
    expect(new Set(leads().map((l) => l.external_lead_key)).size).toBe(2);
  });

  it('duplicate detection runs for CSV within the tenant (surfaced for review, never auto-merged)', async () => {
    await ingestLeadBatch({ organizationId: ORG_A, source: 'csv', records: [{ email: EMAIL }] });
    expect(detectAndParkDuplicates).toHaveBeenCalled();
    const firstArg = (detectAndParkDuplicates.mock.calls[0] as unknown[])[0];
    expect(JSON.stringify(firstArg)).toContain(ORG_A);
  });
});
