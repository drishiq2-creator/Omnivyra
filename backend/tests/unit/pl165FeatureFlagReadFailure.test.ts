/**
 * PL-165 - a feature-flag READ FAILURE must never be reported as an ABSENT flag on the import AVAILABILITY STATUS.
 *
 * `evaluateFeatureFlag` destructures only `data` and drops `error`, so a database outage answers
 * `{ enabled: false, reason: 'no_flag_row' }`. CT (2026-12-06): that reader is NOT changed - every gate that consumes it
 * already fails closed, and changing it would change every consumer, billing included. Instead a STRICT reader
 * (`evaluateFeatureFlagStrict`) throws on a read error, and ONLY the availability status
 * (`resolveProspectImportAvailability`, GET /api/lead-ingestion/csv) uses it.
 *
 * REAL: both readers, resolveLeadIngestionGate, resolveProspectImportGate, resolveProspectImportAvailability.
 * DOUBLED: the database (ownedDbTable) only - its answer is the scenario. Every failure case has a control.
 */
type DbAnswer = { data: unknown; error: { message: string; code?: string } | null };
let dbAnswer: DbAnswer = { data: null, error: null };
/** Per-read answers, consumed in order before falling back to dbAnswer. */
const queued: DbAnswer[] = [];
const reads: Array<{ table: string }> = [];

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    reads.push({ table });
    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: () => chain,
      maybeSingle: async () => (queued.length ? queued.shift() : dbAnswer),
    };
    return chain;
  },
}));

import { evaluateFeatureFlag, evaluateFeatureFlagStrict } from '../../services/featureFlagService';
import {
  resolveProspectImportGate,
  resolveProspectImportAvailability,
  prospectImportClosedMessage,
  isProspectImportGateEvaluationFailure,
} from '../../services/leadIngestion/prospectImportGate';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const READ_ERROR: DbAnswer = { data: null, error: { message: 'connection terminated', code: '08006' } };
const ABSENT: DbAnswer = { data: null, error: null };
const ENABLED_ROW: DbAnswer = {
  data: { id: 'f-1', organization_id: ORG, flag_key: 'k', enabled: true, rollout_cohort: null, rollout_percent: null },
  error: null,
};
const args = { organizationId: ORG, flagKey: 'prospect_import', cohortKey: null };

const saved = { ingestion: process.env.ENABLE_LEAD_INGESTION, schema: process.env.PI_LDB_SCHEMA_READY };
beforeEach(() => {
  reads.length = 0;
  queued.length = 0;
  dbAnswer = ABSENT;
  process.env.ENABLE_LEAD_INGESTION = 'true';
  process.env.PI_LDB_SCHEMA_READY = 'true';
});
afterAll(() => {
  if (saved.ingestion === undefined) delete process.env.ENABLE_LEAD_INGESTION; else process.env.ENABLE_LEAD_INGESTION = saved.ingestion;
  if (saved.schema === undefined) delete process.env.PI_LDB_SCHEMA_READY; else process.env.PI_LDB_SCHEMA_READY = saved.schema;
});

describe('evaluateFeatureFlagStrict - a read error is not an absent row', () => {
  it('read error -> THROWS feature_flag_read_failed', async () => {
    dbAnswer = READ_ERROR;
    await expect(evaluateFeatureFlagStrict(args)).rejects.toThrow(/^feature_flag_read_failed:connection terminated$/);
    expect(reads).toEqual([{ table: 'feature_flags' }]); // scenario: the read was actually attempted
  });
  it('no row -> no_flag_row (not allowed)', async () => {
    await expect(evaluateFeatureFlagStrict(args)).resolves.toEqual({ enabled: false, reason: 'no_flag_row' });
  });
  it('enabled row -> enabled', async () => {
    dbAnswer = ENABLED_ROW;
    await expect(evaluateFeatureFlagStrict(args)).resolves.toEqual({ enabled: true, reason: 'flag_enabled_full_rollout' });
  });
});

describe('CONTROL: evaluateFeatureFlag behaviour is UNCHANGED (CT: every consumer depends on it)', () => {
  it('read error -> still resolves no_flag_row, never throws', async () => {
    dbAnswer = READ_ERROR;
    await expect(evaluateFeatureFlag(args)).resolves.toEqual({ enabled: false, reason: 'no_flag_row' });
  });
  it('enabled row -> enabled, the same answer as the strict reader', async () => {
    dbAnswer = ENABLED_ROW;
    await expect(evaluateFeatureFlag(args)).resolves.toEqual({ enabled: true, reason: 'flag_enabled_full_rollout' });
  });
  it('the write-route gate (resolveProspectImportGate) on a read error is unchanged: closed, ingestion:tenant_flag:no_flag_row', async () => {
    dbAnswer = READ_ERROR;
    expect(await resolveProspectImportGate(ORG)).toEqual({ allowed: false, reason: 'ingestion:tenant_flag:no_flag_row' });
  });
});

describe('resolveProspectImportAvailability - unknown is reported as unknown', () => {
  it('lead_ingestion read fails -> ingestion:flag_evaluation_failed, "temporarily unavailable"', async () => {
    dbAnswer = READ_ERROR;
    const s = await resolveProspectImportAvailability(ORG);
    expect(s.allowed).toBe(false);
    expect(s.reason).toBe('ingestion:flag_evaluation_failed:feature_flag_read_failed:connection terminated');
    expect(isProspectImportGateEvaluationFailure(s.reason)).toBe(true);
    expect(prospectImportClosedMessage(s.reason)).toMatch(/temporarily unavailable/);
    expect(prospectImportClosedMessage(s.reason)).not.toMatch(/not enabled/);
  });

  it('prospect_import read fails (lead_ingestion on) -> flag_evaluation_failed', async () => {
    queued.push(ENABLED_ROW, READ_ERROR);
    const s = await resolveProspectImportAvailability(ORG);
    expect(reads).toHaveLength(2); // scenario: both reads happened, the second is the one that failed
    expect(s).toEqual({ allowed: false, reason: 'flag_evaluation_failed:feature_flag_read_failed:connection terminated' });
    expect(isProspectImportGateEvaluationFailure(s.reason)).toBe(true);
  });

  it('no rows -> not allowed, "not enabled", and NOT an evaluation failure', async () => {
    const s = await resolveProspectImportAvailability(ORG);
    expect(s).toEqual({ allowed: false, reason: 'ingestion:tenant_flag:no_flag_row' });
    expect(isProspectImportGateEvaluationFailure(s.reason)).toBe(false);
    expect(prospectImportClosedMessage(s.reason)).toBe('Prospect import is not enabled.');
  });

  it('both flags enabled + schema ready -> allowed', async () => {
    dbAnswer = ENABLED_ROW;
    expect(await resolveProspectImportAvailability(ORG)).toEqual({ allowed: true, reason: 'tenant_flag:flag_enabled_full_rollout' });
  });

  it('schema not ready -> schema_not_ready, before the prospect_import flag is read (same order as the write gate)', async () => {
    process.env.PI_LDB_SCHEMA_READY = 'false';
    dbAnswer = ENABLED_ROW;
    const s = await resolveProspectImportAvailability(ORG);
    expect(s).toEqual({ allowed: false, reason: 'schema_not_ready' });
    expect(reads).toHaveLength(1);
  });
});
