/**
 * GAP-CSV-07 (2026-12-09): every tenant-facing refusal of the import gate says "Target import", matching the import
 * screens renamed by #512 (visible text only; identifiers, codes and reasons stay "prospect"). Covers all six texts,
 * including the four no route suite pins literally, so a single message left behind turns this red.
 */
import {
  PROSPECT_IMPORT_SCHEMA_NOT_READY_MESSAGE,
  PROSPECT_IMPORT_STATUS_UNREADABLE_MESSAGE,
  PROSPECT_IMPORT_PLATFORM_OFF_MESSAGE,
  PROSPECT_IMPORT_RESTRICTED_MESSAGE,
  PROSPECT_IMPORT_NOT_ENTITLED_MESSAGE,
  prospectImportClosedMessage,
} from '../../services/leadIngestion/prospectImportGate';

const REASONS = [
  'schema_not_ready',
  'flag_evaluation_failed:x',
  'ingestion:flag_evaluation_failed:x',
  'entitlement_unavailable:x',
  'platform:off',
  'tenant_restricted:x',
  'not_entitled:x',
  'tenant_flag:no_flag_row',
];

describe('import gate refusals use the "Target" wording', () => {
  it('each exported message starts "Target import" and never says "Prospect"', () => {
    for (const m of [
      PROSPECT_IMPORT_SCHEMA_NOT_READY_MESSAGE,
      PROSPECT_IMPORT_STATUS_UNREADABLE_MESSAGE,
      PROSPECT_IMPORT_PLATFORM_OFF_MESSAGE,
      PROSPECT_IMPORT_RESTRICTED_MESSAGE,
      PROSPECT_IMPORT_NOT_ENTITLED_MESSAGE,
    ]) {
      expect(m).toMatch(/^Target import /);
      expect(m).not.toMatch(/prospect/i);
    }
  });

  it('every closed-gate reason (including the fallback) maps to a "Target import" message', () => {
    const seen = new Set<string>();
    for (const r of REASONS) {
      const m = prospectImportClosedMessage(r);
      expect(m).toMatch(/^Target import /);
      expect(m).not.toMatch(/prospect/i);
      seen.add(m);
    }
    // the six distinct texts are all reached, so none can hide behind another branch
    expect(seen.size).toBe(6);
    expect(prospectImportClosedMessage('tenant_flag:no_flag_row')).toBe('Target import is not enabled.');
  });
});
