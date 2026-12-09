/**
 * OWNER phone feature + CT/G (2026-12-06): the server path. Combine with an
 * EXPLICIT code only ("DON'T GUESS"), refuse a conflict, keep the external-id
 * key on the as-supplied digits, and let identity find an existing person under
 * EITHER exact form of the same input - never by fuzzy / trailing digits.
 * The DB mock is the one piR2IdentityConflictGuard.test.ts uses.
 */

type Row = Record<string, unknown>;

const people: Row[] = [];
let seq = 0;
const inserts: Row[] = [];
const updates: Array<{ payload: Row; filters: Array<[string, unknown]> }> = [];
let nextInsertError: { code?: string; message?: string; details?: string } | null = null;
let appearsAfterConflict: Row[] = [];

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const filters: Array<[string, unknown]> = [];
    const contains: Array<[string, unknown]> = [];
    const b: Record<string, unknown> = {};
    const c = () => b;
    const matches = (r: Row) =>
      filters.every(([k, v]) => (v === null ? r[k] == null : r[k] === v)) &&
      contains.every(([k, v]) => {
        const have = (r[k] ?? {}) as Record<string, unknown>;
        return Object.entries(v as Record<string, unknown>)
          .every(([pk, pv]) => JSON.stringify(have[pk]) === JSON.stringify(pv));
      });
    const visible = () => (table === 'unified_persons' ? people : []);

    b.select = () => c();
    b.order = () => c();
    b.limit = () => c();
    b.eq = (k: string, v: unknown) => { filters.push([k, v]); return c(); };
    b.is = (k: string, v: unknown) => { filters.push([k, v]); return c(); };
    b.in = () => c();
    b.contains = (k: string, v: unknown) => { contains.push([k, v]); return c(); };
    b.maybeSingle = async () => ({ data: visible().filter(matches)[0] ?? null, error: null });
    (b as { then?: unknown }).then = (res: (v: unknown) => void) => res({ data: visible().filter(matches), error: null });

    b.insert = (row: Row) => {
      inserts.push(row);
      const done = async () => {
        if (nextInsertError) {
          const err = nextInsertError;
          nextInsertError = null;
          people.push(...appearsAfterConflict);
          appearsAfterConflict = [];
          return { data: null, error: err };
        }
        const created: Row = { id: `person-${++seq}`, external_keys: {}, ...row };
        people.push(created);
        return { data: { id: created.id }, error: null };
      };
      return { select: () => ({ single: done, maybeSingle: done }), single: done };
    };

    b.update = (payload: Row) => {
      const rec = { payload, filters: [] as Array<[string, unknown]> };
      updates.push(rec);
      const u: Record<string, unknown> = {};
      u.eq = (k: string, v: unknown) => { rec.filters.push([k, v]); return u; };
      u.select = async () => ({ data: [], error: null });
      (u as { then?: unknown }).then = (res: (v: unknown) => void) => res({ data: [], error: null });
      return u;
    };
    return b;
  },
}));

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}), { virtual: true });

import { resolveUnifiedPerson } from '../../services/identityResolutionService';
import { toNormalizedManualRecord, manualExternalId } from '../../services/leadIngestion/adapters/manualAdapter';
import { csvExternalId, toNormalizedCsvRecord } from '../../services/leadIngestion/adapters/csvAdapter';

const ORG = 'org-phone';

beforeEach(() => {
  people.length = 0;
  inserts.length = 0;
  updates.length = 0;
  seq = 0;
  nextInsertError = null;
  appearsAfterConflict = [];
});

describe('identity finds a person under EITHER exact phone form', () => {
  it('a person stored with the old typed digits is found by the new E.164 phone + its alternate', async () => {
    people.push({ id: 'p1', company_id: ORG, primary_email: null, primary_phone: '07700900123', external_keys: {} });
    const r = await resolveUnifiedPerson({ companyId: ORG, phone: '+447700900123', phoneAlternates: ['07700 900123'] });
    expect(r).toMatchObject({ unifiedPersonId: 'p1', matchedBy: 'phone', created: false });
    expect(inserts).toHaveLength(0);
  });

  it('control: without the alternate the same person is NOT found (a duplicate would be created)', async () => {
    people.push({ id: 'p1', company_id: ORG, primary_email: null, primary_phone: '07700900123', external_keys: {} });
    const r = await resolveUnifiedPerson({ companyId: ORG, phone: '+447700900123' });
    expect(r.created).toBe(true);
  });

  it('NO fuzzy matching: a stored number that only shares trailing digits is not matched', async () => {
    people.push({ id: 'p1', company_id: ORG, primary_email: null, primary_phone: '7700900123', external_keys: {} });
    const r = await resolveUnifiedPerson({ companyId: ORG, phone: '+447700900123', phoneAlternates: ['07700900123'] });
    expect(r.created).toBe(true);
    expect(r.unifiedPersonId).not.toBe('p1');
  });

  it('the conflict guard treats the two forms of the SAME input as the same phone', async () => {
    people.push({ id: 'p1', company_id: ORG, primary_email: null, primary_phone: '07700900123', external_keys: { csv: { external_id: 'R-1' } }, full_name: null });
    const ok = await resolveUnifiedPerson({
      companyId: ORG, phone: '+447700900123', phoneAlternates: ['07700900123'],
      externalKeys: { csv: { external_id: 'R-1' } }, conflictGuard: { fullName: null },
    });
    expect(ok.unifiedPersonId).toBe('p1');
  });

  it('control: an external-key match with a genuinely different phone is still refused', async () => {
    people.push({ id: 'p1', company_id: ORG, primary_email: null, primary_phone: '07700900999', external_keys: { csv: { external_id: 'R-1' } }, full_name: null });
    await expect(resolveUnifiedPerson({
      companyId: ORG, phone: '+447700900123', phoneAlternates: ['07700900123'],
      externalKeys: { csv: { external_id: 'R-1' } }, conflictGuard: { fullName: null },
    })).rejects.toMatchObject({ name: 'IdentityConflictError' });
  });
});

describe('adapter: combine with an EXPLICIT code only; external id from the as-supplied digits', () => {
  const base = { organizationId: ORG, phone: '07700 900123' };

  it('a national number + phoneCountryCode is stored as E.164, with the typed form as the alternate', () => {
    const rec = toNormalizedManualRecord({ ...base, phoneCountryCode: '+44' });
    expect(rec.person?.phone).toBe('+447700900123');
    expect(rec.person?.phoneAlternates).toEqual(['07700900123']);
    expect(JSON.stringify(rec)).not.toMatch(/phoneCountryCode/);
  });

  it.each([['GB'], ['US']])('DON\'T GUESS: a national number + Country=%s and no code is stored exactly as before', (country) => {
    const rec = toNormalizedManualRecord({ ...base, countryCode: country });
    expect(rec.person?.phone).toBe('07700 900123');
    expect(rec.person?.phoneAlternates ?? []).toEqual([]);
  });

  it('a number with its own + and an agreeing code: no double prefix', () => {
    const rec = toNormalizedManualRecord({ organizationId: ORG, phone: '+44 7700 900123', phoneCountryCode: '44' });
    expect(rec.person?.phone).toBe('+447700900123');
  });

  it('a CONFLICTING code refuses the row with a reason', () => {
    expect(() => toNormalizedManualRecord({ organizationId: ORG, phone: '+33 1 23 45 67 89', phoneCountryCode: '44' }))
      .toThrow(/contradicts the phone country code \+44/);
  });

  it('a national number that may already contain the code is refused, not doubled', () => {
    expect(() => toNormalizedManualRecord({ organizationId: ORG, phone: '447700900123', phoneCountryCode: '44' }))
      .toThrow(/may already include it/);
  });

  it('a code that is not a calling code keeps today\'s behaviour', () => {
    const rec = toNormalizedManualRecord({ ...base, phoneCountryCode: 'UK' });
    expect(rec.person?.phone).toBe('07700 900123');
  });

  it('the external id is computed from the as-supplied digits, with or without the code (manual and CSV)', () => {
    expect(manualExternalId({ ...base, phoneCountryCode: '44' })).toBe(manualExternalId(base));
    expect(csvExternalId({ ...base, phoneCountryCode: '44' })).toBe(csvExternalId(base));
    expect(toNormalizedCsvRecord({ ...base, phoneCountryCode: '44' }).externalId).toBe(toNormalizedCsvRecord(base).externalId);
    expect(toNormalizedCsvRecord({ ...base, phoneCountryCode: '44' }).person?.phone).toBe('+447700900123');
  });

  it('END TO END (adapter -> resolver): national import, then the same row WITH a code -> ONE person, ONE external id', async () => {
    const first = toNormalizedCsvRecord(base);
    const p1 = await resolveUnifiedPerson({ companyId: ORG, phone: first.person?.phone, phoneAlternates: first.person?.phoneAlternates });
    const second = toNormalizedCsvRecord({ ...base, phoneCountryCode: '44' });
    const p2 = await resolveUnifiedPerson({ companyId: ORG, phone: second.person?.phone, phoneAlternates: second.person?.phoneAlternates });
    expect(p2.unifiedPersonId).toBe(p1.unifiedPersonId);
    expect(p2.created).toBe(false);
    expect(second.externalId).toBe(first.externalId);   // the prospect key: one prospect
    expect(people).toHaveLength(1);
  });

  it('phoneCountryCode is a known input field (not reported as an ignored column)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { unmappedManualFields } = require('../../services/leadIngestion/adapters/manualAdapter');
    expect(unmappedManualFields({ phone: '1', phoneCountryCode: '44' })).toEqual([]);
  });
});
