/**
 * OWNER phone feature (2026-12-06): "phone country code separate from the
 * number; combine when dialling" + "DON'T GUESS" (no inference from Country).
 * The shared pure module both the wizard and the server adapter use.
 */

import {
  asSuppliedPhone,
  combinePhone,
  parseCallingCode,
} from '../../../lib/leadIngestion/phoneNumber';

const phoneOf = (n: string, cc?: string) => {
  const r = combinePhone(n, cc === undefined ? {} : { callingCode: cc });
  return r && 'phone' in r ? r.phone : r;
};

describe('the explicit code combine', () => {
  it.each([
    ['07700 900123', '44', '+447700900123'],          // UK national + 44: one trunk 0 dropped
    ['07700 900123', '+44', '+447700900123'],
    ['07700 900123', '0044', '+447700900123'],
    ['7700 900123', '44', '+447700900123'],           // typed without the trunk 0
    ['06 6982 1234', '39', '+390669821234'],          // Italy keeps its 0
    ['0549 123456', '378', '+3780549123456'],         // San Marino keeps its 0
    ['(415) 555-0100', '1', '+14155550100'],          // US 10-digit + 1
    ['1 415 555 0100', '+1', '+14155550100'],         // NANP 11-digit with trunk 1
    ['633 1234', '+1-684', '+16846331234'],           // NANP sub-code: 7-digit local gets the area
    ['684 633 1234', '1684', '+16846331234'],         // 10-digit already has the area
    ['8 912 345 67 89', '7', '+79123456789'],         // +7 trunk 8
    ['030 1234567', '49', '+49301234567'],            // DE trunk 0
  ])('%s with code %s -> %s', (n, cc, out) => {
    expect(combinePhone(n, { callingCode: cc })).toEqual({ kind: 'combined', phone: out });
  });

  it('a number with its own + or 00 keeps it; an agreeing code is not added twice', () => {
    expect(combinePhone('+44 7700 900123', { callingCode: '44' })).toEqual({ kind: 'own_code', phone: '+447700900123' });
    expect(combinePhone('0044 7700 900123', { callingCode: '+44' })).toEqual({ kind: 'own_code', phone: '+447700900123' });
    expect(combinePhone('+1 415 555 0100', {})).toEqual({ kind: 'own_code', phone: '+14155550100' });
    expect(combinePhone('+1 684 633 1234', { callingCode: '+1-684' })).toEqual({ kind: 'own_code', phone: '+16846331234' });
  });

  it('a code that CONTRADICTS the number is refused, never guessed', () => {
    expect(combinePhone('+33 1 23 45 67 89', { callingCode: '44' })).toMatchObject({ kind: 'refused', why: 'conflict' });
    expect(combinePhone('0033 1 23 45 67 89', { callingCode: '+44' })).toMatchObject({ kind: 'refused', why: 'conflict' });
    expect(combinePhone('212 555 0100', { callingCode: '+1-684' })).toMatchObject({ kind: 'refused', why: 'conflict' });
  });

  it('a national number that already begins with the code is ambiguous and refused', () => {
    expect(combinePhone('447700900123', { callingCode: '44' })).toMatchObject({ kind: 'refused', why: 'ambiguous' });
    // control: a short local number starting with the code digits is fine
    expect(combinePhone('4412345', { callingCode: '44' })).toEqual({ kind: 'combined', phone: '+444412345' });
  });
});

describe('DON\'T GUESS - no code in the file means no change', () => {
  it.each(['07700 900123', '(415) 555-0100', '415.555.0100'])('%s with no code is kept exactly as today', (n) => {
    expect(combinePhone(n, {})).toEqual({ kind: 'unchanged', phone: asSuppliedPhone(n), why: 'no_code' });
  });

  it('the API has no country input: an ISO country is not a calling code', () => {
    expect(combinePhone('07700 900123', { callingCode: 'GB' })).toEqual({ kind: 'unchanged', phone: '07700900123', why: 'bad_code' });
    expect(combinePhone('(415) 555-0100', { callingCode: 'US' })).toEqual({ kind: 'unchanged', phone: '4155550100', why: 'bad_code' });
  });

  it('a result outside 8-15 digits is kept as today', () => {
    expect(combinePhone('123', { callingCode: '44' })).toMatchObject({ kind: 'unchanged', why: 'invalid_result' });
    expect(combinePhone('555 0100', { callingCode: '1' })).toMatchObject({ kind: 'unchanged', why: 'invalid_result' });
  });

  it('empty numbers are null', () => {
    expect(combinePhone('', { callingCode: '44' })).toBeNull();
    expect(combinePhone('  ', {})).toBeNull();
  });
});

describe('parseCallingCode / asSuppliedPhone', () => {
  it.each([['+44', '44'], ['44', '44'], ['0044', '44'], ['+1-684', '1684'], [' 1 684 ', '1684'], ['+353', '353']])('%s -> %s', (i, o) =>
    expect(parseCallingCode(i)).toBe(o));
  it.each(['GB', 'UK', '', '+', '0', '12345', 'abc'])('%s is not a calling code', (i) => expect(parseCallingCode(i)).toBeNull());
  it('asSuppliedPhone is exactly normalizePhone', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { normalizePhone } = require('../../services/identityResolutionService');
    for (const n of ['07700 900123', '+44 (0) 7700-900123', '00 44 7700', '(415) 555-0100']) {
      expect(asSuppliedPhone(n)).toBe(normalizePhone(n));
    }
  });
});

void phoneOf;
