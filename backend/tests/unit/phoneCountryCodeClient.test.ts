/**
 * OWNER phone feature (2026-12-06): the client half, and the CONTRACT that the
 * browser preview and the server store the same number (one shared module).
 */

import { parseDelimitedText } from '../../../lib/leadIngestion/csvParser';
import { applyMapping, describeRowIssue, type ResolvedColumn } from '../../../lib/prospects/import/applyMapping';
import { contactPreferenceBlocks } from '../../../lib/prospects/import/contactPreferenceGuard';
import { toNormalizedCsvRecord } from '../../services/leadIngestion/adapters/csvAdapter';
import { normalizePhone } from '../../services/identityResolutionService';
import { proposeFieldMappings } from '../../services/leadMapping/mappingEngine';

const csv = (...lines: string[]) => parseDelimitedText(lines.join('\n'));
const col = (sourceField: string, target: string | null, transformation = 'trim', dataType: string | null = 'text'): ResolvedColumn =>
  ({ sourceField, target, transformation, dataType } as ResolvedColumn);
const PHONE = col('Phone', 'phone', 'digits_only_phone', 'phone');
const CODE = col('Dial code', 'phoneCountryCode');
const EMAIL = col('Email', 'email', 'lowercase_email', 'email');

describe('the wizard preview and per-row notes', () => {
  it('a national number + a code column: sent as typed with the code; preview and note show the combined number', () => {
    const out = applyMapping(csv('Email,Phone,Dial code', 'a@x.com,07700 900123,+44'), { columns: [EMAIL, PHONE, CODE] });
    expect(out.records).toEqual([{ email: 'a@x.com', phone: '07700900123', phoneCountryCode: '+44' }]);
    expect(out.phonePreview).toEqual(['+447700900123']);
    expect(out.rowIssues.map(describeRowIssue)).toEqual(['Row 2: phone 07700 900123 → +447700900123']);
  });

  it('DON\'T GUESS: no code column, even with Country = GB, is saved as entered with a note', () => {
    const out = applyMapping(csv('Email,Phone,Country', 'a@x.com,07700 900123,GB'), {
      columns: [EMAIL, PHONE, col('Country', 'countryCode')],
    });
    expect(out.records[0].phone).toBe('07700900123');
    expect(out.phonePreview).toEqual(['07700900123']);
    expect(out.rowIssues.map(describeRowIssue)).toEqual(['Row 2: phone has no country code; saved as entered']);
  });

  it('a number with its own + gets no note and no double prefix', () => {
    const out = applyMapping(csv('Email,Phone,Dial code', 'a@x.com,+44 7700 900123,44'), { columns: [EMAIL, PHONE, CODE] });
    expect(out.phonePreview).toEqual(['+447700900123']);
    expect(out.rowIssues).toEqual([]);
  });

  it('a conflicting code is forecast as rejected, and the row is still sent so the server refuses it', () => {
    const out = applyMapping(csv('Email,Phone,Dial code', 'a@x.com,+33 1 23 45 67 89,44'), { columns: [EMAIL, PHONE, CODE] });
    expect(out.records).toHaveLength(1);
    expect(describeRowIssue(out.rowIssues[0])).toMatch(/^Row 2 will be rejected: phone '\+33 1 23 45 67 89': .*contradicts the phone country code \+44/);
  });

  it('the phone is validated AFTER combining (the server does the same)', () => {
    const withCode = applyMapping(csv('Phone,Dial code', '7700900,44'), { columns: [PHONE, CODE] });
    expect(withCode.records).toEqual([{ phone: '7700900', phoneCountryCode: '44' }]);
    const without = applyMapping(csv('Email,Phone', 'a@x.com,7700900'), { columns: [EMAIL, PHONE] });
    expect(without.records).toEqual([{ email: 'a@x.com' }]);
  });

  it('a code with no phone is not sent on its own', () => {
    const out = applyMapping(csv('Email,Phone,Dial code', 'a@x.com,,44'), { columns: [EMAIL, PHONE, CODE] });
    expect(out.records).toEqual([{ email: 'a@x.com' }]);
  });
});

describe('CONTRACT - the client preview equals what the server stores', () => {
  const rows = [
    ['a@x.com', '07700 900123', '+44'],
    ['b@x.com', '07700 900123', ''],
    ['c@x.com', '+44 7700 900123', '44'],
    ['d@x.com', '06 6982 1234', '39'],
    ['e@x.com', '(415) 555-0100', '1'],
    ['f@x.com', '633 1234', '+1-684'],
    ['g@x.com', '0044 7700 900123', ''],
    ['h@x.com', '07700 900123', 'UK'],
    ['i@x.com', '+33 1 23 45 67 89', '44'],
    ['j@x.com', '447700900123', '44'],
    ['k@x.com', '8 912 345 67 89', '7'],
  ];
  const out = applyMapping(csv('Email,Phone,Dial code', ...rows.map((r) => r.join(','))), { columns: [EMAIL, PHONE, CODE] });

  it.each(out.records.map((r, i) => [rows[i][1], rows[i][2], i] as const))('%s / code "%s"', (_p, _c, i) => {
    const record = out.records[i];
    const refused = out.rowIssues.some((x) => x.row === out.rowNumbers[i] && x.kind === 'phone_refused');
    const server = () => toNormalizedCsvRecord({ ...(record as object), organizationId: 'org' } as never);
    if (refused) {
      expect(server).toThrow();
    } else {
      expect(normalizePhone(server().person?.phone ?? null)).toBe(out.phonePreview[i]);
    }
  });

  it('the corpus exercises combined, unchanged, own-code and refused rows', () => {
    const kinds = new Set(out.rowIssues.map((x) => x.kind));
    expect([...kinds].sort()).toEqual(['phone_bad_code', 'phone_combined', 'phone_no_code', 'phone_refused']);
    expect(out.records).toHaveLength(rows.length);
  });
});

describe('the mapping engine reads "Country code" by its values, and always asks', () => {
  const propose = (headers: Record<string, string[]>) =>
    proposeFieldMappings({ organizationId: 'org', source: 'csv', headers: Object.keys(headers), samples: headers } as never);

  it.each([
    ['Country code', ['+44', '+1', '33'], 'phoneCountryCode'],
    ['Country code', ['GB', 'US', 'FR'], 'countryCode'],
    ['Country', ['44', '1', '353'], 'phoneCountryCode'],
    ['Country', ['United Kingdom', 'France'], 'countryCode'],
  ])('%s %j -> suggests %s, review required', async (h, v, key) => {
    const p = (await propose({ [h]: v })).proposals[0];
    expect(p.candidate?.target).toBe(key);
    expect(p.status).toBe('review_required');
  });

  it('a "Dial code" heading proposes phoneCountryCode and still needs confirming', async () => {
    const p = (await propose({ 'Dial code': ['+44', '+1'] })).proposals[0];
    expect(p.candidate?.target).toBe('phoneCountryCode');
    expect(p.status).toBe('review_required');
  });
});

describe('the opt-out yes/no detector and a calling-code column', () => {
  it('an all-"1" code column mapped to phoneCountryCode is not mistaken for yes/no', () => {
    const p = csv('Email,Dial code', 'a@x.com,1', 'b@x.com,1', 'c@x.com,+1');
    expect(contactPreferenceBlocks(p, { Email: 'email', 'Dial code': 'phoneCountryCode' })).toEqual([]);
  });

  it('control: unmapped, or a 0/1 column, is still flagged', () => {
    const ones = csv('Email,Dial code', 'a@x.com,1', 'b@x.com,1');
    expect(contactPreferenceBlocks(ones, { Email: 'email', 'Dial code': null }).map((b) => b.reason)).toEqual(['values']);
    const zeroOne = csv('Email,Flag', 'a@x.com,1', 'b@x.com,0');
    expect(contactPreferenceBlocks(zeroOne, { Email: 'email', Flag: 'phoneCountryCode' }).map((b) => b.reason)).toEqual(['values']);
  });
});
