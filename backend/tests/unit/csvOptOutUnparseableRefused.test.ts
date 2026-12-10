/**
 * G/CT (2026-12-06) - for a MAPPED opt-out field, a value parseOptOutValue cannot read as yes/no must REFUSE the row,
 * never import it as contactable.
 *
 * VERIFIED, no fix needed: manualAdapter.parseOptOutValue throws ManualInputError for any value outside the strict
 * token sets (manualAdapter.ts:188-200); validateManualInput calls it for all four fields (manualAdapter.ts:348), the
 * CSV adapter's translate reaches it through toNormalizedManualRecord (csvAdapter.ts:126 -> manualAdapter.ts:383),
 * and the orchestrator turns a translate throw into a `normalization_failed` row outcome (orchestrator.ts:1057-1061;
 * end to end for `optOut` in g2ImportOptOutPreservation.test.ts:213).
 *
 * This suite pins it for EVERY one of the four fields on the CSV adapter, with controls (the accepted true/false
 * tokens and a blank cell parse). Pure: the adapter does no I/O.
 */
import { csvAdapter } from '../../services/leadIngestion/adapters/csvAdapter';
import { ManualInputError } from '../../services/leadIngestion/adapters/manualAdapter';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const FIELDS = ['optOut', 'emailOptOut', 'phoneOptOut', 'consentWithdrawn'] as const;
const row = (extra: Record<string, unknown>) =>
  ({ referenceId: 'R-1', fullName: 'Dana Example', email: 'dana@example.com', phone: '+15550100001', ...extra });

describe.each(FIELDS)('CSV mapped opt-out field %s', (field) => {
  it.each(['maybe', 'unknown', 'N/A', '2', 'TRUEISH', 'opt out?', -1, 0.5, ['yes'], { v: true }])(
    'unparseable value %p -> the row is REFUSED (ManualInputError naming the field), never contactable',
    (value) => {
      let thrown: unknown = null;
      try {
        csvAdapter.translate(row({ [field]: value }), ORG);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(ManualInputError);
      expect(String((thrown as Error).message)).toBe(`'${field}' is not a yes/no value`);
    },
  );

  it.each(['yes', 'TRUE', ' Opted  Out ', 1, true])('CONTROL: accepted true token %p -> recorded as a restriction', (value) => {
    const { normalized } = csvAdapter.translate(row({ [field]: value }), ORG);
    expect(normalized.contactPreferences).toEqual({ [field]: true });
  });

  it.each(['no', 'false', '0', 0, false, '', '   ', null])('CONTROL: accepted false / blank %p -> no restriction, row admitted', (value) => {
    const { normalized } = csvAdapter.translate(row({ [field]: value }), ORG);
    expect(normalized.contactPreferences ?? null).toBeNull();
  });
});
