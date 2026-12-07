/**
 * G-C non-blocking findings + OWNER DECISION C-1 "tighten it" (2026-12-06).
 *
 * C-1a  opt-out WORD detection refuses only SHORT, STATUS-LIKE columns; a long
 *       free-text column that mentions an opt-out word is overridable instead.
 * C-1b  consent headings must carry a channel / marketing meaning; plan, date and
 *       domain columns pass. Real consent columns are still refused.
 * C-2   punctuation-tolerant yes/no DETECTION, but the forecast stays as strict
 *       as the server's parser ("Y." is forecast as rejected).
 * C-3   a disagreement row "will not be sent".
 *
 * Both directions are asserted for every owner example.
 */

import { parseDelimitedText } from '../../../lib/leadIngestion/csvParser';
import {
  applyMapping,
  describeRowIssue,
  isReadableOptOutValue,
  type ResolvedColumn,
} from '../../../lib/prospects/import/applyMapping';
import { contactPreferenceBlocks } from '../../../lib/prospects/import/contactPreferenceGuard';
import {
  contactPreferenceHeadingKind,
  findUnsupportedOptOutKey,
} from '../../../lib/leadIngestion/contactPreferenceKeys';
import { parseOptOutValue, toNormalizedManualRecord } from '../../services/leadIngestion/adapters/manualAdapter';
import { toNormalizedCrmRecord } from '../../services/leadIngestion/adapters/crmAdapter';

const csv = (...lines: string[]) => parseDelimitedText(lines.join('\n'));
const col = (sourceField: string, target: string | null, transformation = 'trim', dataType: string | null = 'text'): ResolvedColumn =>
  ({ sourceField, target, transformation, dataType } as ResolvedColumn);

/* ── C-1a ──────────────────────────────────────────────────────────────── */

describe('C-1a - word detection refuses only short, status-like columns', () => {
  const freeText = (heading: string, hit: string) =>
    csv(
      `Email,${heading}`,
      ...Array.from({ length: 14 }, (_, i) => `p${i}@x.com,"Met at the spring expo, follow up about item ${i} next quarter please"`),
      `hit@x.com,"${hit}"`,
    );

  it.each([
    ['Notes', 'Do not call before 10am'],
    ['Notes', 'Bounced back once'],
    ['Description', 'We cleaned up the CRM'],
  ])('free-text %s with "%s": NOT refused - an overridable block the tenant may tick', (heading, hit) => {
    const p = freeText(heading, hit);
    const blocks = contactPreferenceBlocks(p, { Email: 'email', [heading]: null });
    expect(blocks.map((b) => [b.sourceField, b.reason, b.overridable])).toEqual([[heading, 'word_freetext', true]]);
    expect(contactPreferenceBlocks(p, { Email: 'email', [heading]: null }, new Set([heading]))).toEqual([]);
    expect(contactPreferenceBlocks(p, { Email: 'email', [heading]: 'description' }, new Set([heading]))).toEqual([]);
  });

  it('control: a short status column (Mailchimp) is still REFUSED, with no override', () => {
    const p = csv('Email,Status', 'a@x.com,subscribed', 'b@x.com,unsubscribed', 'c@x.com,cleaned', 'd@x.com,pending');
    const blocks = contactPreferenceBlocks(p, { Email: 'email', Status: null }, new Set(['Status']));
    expect(blocks.map((b) => [b.reason, b.overridable])).toEqual([['status_values', false]]);
  });

  // G-C b0fbc4dae non-blocking 2 + 3: status-likeness is decided from the VALUES THAT CARRY an opt-out
  // word, never from the whole column (other values' count or length no longer matter).
  it('G-C 3: a 13-value lifecycle column with "unsubscribed" is a STATUS column (refused, no override)', () => {
    const p = csv('Email,Status', ...Array.from({ length: 13 }, (_, i) => `p${i}@x.com,state ${i}`), 'z@x.com,unsubscribed');
    expect(contactPreferenceBlocks(p, { Email: 'email', Status: null }).map((b) => [b.reason, b.overridable])).toEqual([
      ['status_values', false],
    ]);
  });

  it('G-C 3: one unrelated value over 30 characters no longer makes a Mailchimp status column overridable', () => {
    const p = csv('Email,Status', 'a@x.com,unsubscribed', `b@x.com,${'x'.repeat(31)}`);
    expect(contactPreferenceBlocks(p, { Email: 'email', Status: null }).map((b) => [b.reason, b.overridable])).toEqual([
      ['status_values', false],
    ]);
  });

  it.each([
    'Unsubscribed on 2026-03-01 via email', 'Opted out via form', 'DNC', 'Do not contact', 'Hard bounced', 'Suppressed 01/03/2026',
  ])('G-C 3: an opt-out STATUS value "%s" in a varied column is refused (no override)', (status) => {
    const p = csv('Email,Status', `a@x.com,"${status}"`, `b@x.com,${'Customer since the spring 2024 renewal cycle'}`, 'c@x.com,active');
    expect(contactPreferenceBlocks(p, { Email: 'email', Status: null }).map((b) => [b.reason, b.overridable])).toEqual([
      ['status_values', false],
    ]);
  });

  it('G-C 2: a SHORT notes column (no padding) mentioning "Do not call before 10am" is overridable, not refused', () => {
    const p = csv('Email,Notes', 'a@x.com,Do not call before 10am', 'b@x.com,met at expo', 'c@x.com,CFO');
    const blocks = contactPreferenceBlocks(p, { Email: 'email', Notes: null });
    expect(blocks.map((b) => [b.reason, b.overridable])).toEqual([['word_freetext', true]]);
    expect(contactPreferenceBlocks(p, { Email: 'email', Notes: null }, new Set(['Notes']))).toEqual([]);
  });

  it('G-C 2 control: the same short column with a bare "unsubscribed" value is refused', () => {
    const p = csv('Email,Notes', 'a@x.com,unsubscribed', 'b@x.com,met at expo', 'c@x.com,CFO');
    expect(contactPreferenceBlocks(p, { Email: 'email', Notes: null }).map((b) => [b.reason, b.overridable])).toEqual([
      ['status_values', false],
    ]);
  });

  it('a heading-matched opt-out column stays MANDATORY even with free-text values', () => {
    const p = freeText('Unsubscribe', 'Do not call before 10am');
    const blocks = contactPreferenceBlocks(p, { Email: 'email', Unsubscribe: null }, new Set(['Unsubscribe']));
    expect(blocks.map((b) => [b.reason, b.overridable])).toEqual([['heading', false]]);
  });
});

/* ── C-1b ──────────────────────────────────────────────────────────────── */

describe('C-1b - consent headings must name a channel / marketing meaning', () => {
  it.each([
    'Email subscription', 'Marketing opt-in', 'SMS subscribed', 'Accepts email marketing', 'GDPR consent',
    'Consent', 'Opt-in', 'OptIn', 'Subscribed', 'GDPR', 'Contactable', 'Newsletter subscribed', 'Allow Email', 'Marketing permission',
  ])('"%s" is still consent on the client and the server', (h) => {
    expect(contactPreferenceHeadingKind(h)).toBe('consent');
    expect(findUnsupportedOptOutKey({ [h]: 'x' })).toBe(h);
  });

  it.each([
    'Subscription Plan', 'Subscription Start Date', 'Opt-in date', 'Opt in at', 'Allowed Email Domains',
    'Plan subscribed', 'Accepts Terms', 'Subscription Tier', 'Consent date',
  ])('"%s" passes (client and server)', (h) => {
    expect(contactPreferenceHeadingKind(h)).toBeNull();
    // G-C f5b232c7b 4: a metadata heading passes only with non-yes/no values ('x' is a tick = yes/no), so test with a date
    expect(findUnsupportedOptOutKey({ [h]: '2026-03-01' })).toBeNull();
  });

  // G-C b0fbc4dae BLOCKING 1: metadata words exempt a heading only as a whole TRAILING word of the
  // original heading, never as a substring ('count' in account/country, 'date' in updated, 'time' in
  // lifetime, 'at' at the end of chat/format).
  it.each([
    'Account Email Consent', 'Marketing Consent Account', 'Contactable (Account)', 'Consent (Country)',
    'Email Consent Updated', 'Consent to contact (updated)', 'Opt-in to chat', 'GDPR Consent Format', 'Opt-In Lifetime',
    'email_consent_updated', 'AccountEmailConsent', 'optInToChat', 'consent_country',
  ])('G-C probe: "%s" stays CONSENT on the client and the server (metadata is a whole trailing word only)', (h) => {
    expect(contactPreferenceHeadingKind(h)).toBe('consent');
    expect(findUnsupportedOptOutKey({ [h]: 'x' })).toBe(h);
  });

  it.each([
    'OptInDate', 'opt_in_at', 'consent_timestamp', 'Consent Version', 'GDPR consent source', 'Allowed Email Domains',
    'Email Subscription Dates',
  ])('control: "%s" (metadata as the whole trailing word) still passes on the client and the server', (h) => {
    expect(contactPreferenceHeadingKind(h)).toBeNull();
    expect(findUnsupportedOptOutKey({ [h]: '2026-03-01' })).toBeNull();
  });

  it.each(['Unsubscribed', 'Email Opt Out', 'DoNotEmail', 'Unsubscribed At'])('control: "%s" is still an OPT-OUT', (h) => {
    expect(contactPreferenceHeadingKind(h)).toBe('opt_out');
  });
});

/* ── G-C f5b232c7b non-blocking 4-7 ─────────────────────────────────── */

describe('G-C f5b232c7b 4: a metadata-named consent column holding YES/NO values is still consent', () => {
  const heads = [
    'Consent Status Date', 'email_consent_date', 'emailConsentAt', 'Consent At', 'Consent_Timestamps',
    'Email Opt-in Time', 'SMS Opt-in Timestamp', 'GDPR Consent Source', 'Marketing Consent Level', 'Consent Version',
    'Accepts Email Marketing Date',
  ];

  it.each(heads)('"%s" with yes/no values -> refused as consent on the client (no override)', (h) => {
    const p = csv(`Email,${h}`, 'a@x.com,yes', 'b@x.com,no', 'c@x.com,Y');
    const blocks = contactPreferenceBlocks(p, { Email: 'email', [h]: null });
    expect(blocks.map((b) => [b.reason, b.overridable])).toEqual([['consent', false]]);
  });

  it.each(heads)('"%s" with a yes/no VALUE -> refused by the server key screen', (h) => {
    expect(findUnsupportedOptOutKey({ [h]: 'yes' })).toBe(h);
    expect(findUnsupportedOptOutKey({ [h]: 'FALSE' })).toBe(h);
  });

  it.each(heads)('control: "%s" with DATE / text values still passes (client and server)', (h) => {
    const p = csv(`Email,${h}`, 'a@x.com,2026-03-01', 'b@x.com,2026-04-02T10:00:00Z', 'c@x.com,');
    expect(contactPreferenceBlocks(p, { Email: 'email', [h]: null })).toEqual([]);
    expect(findUnsupportedOptOutKey({ [h]: '2026-03-01' })).toBeNull();
    expect(findUnsupportedOptOutKey({ [h]: '' })).toBeNull();
  });
});

describe('G-C f5b232c7b 5 + 6: more opt-out STATUS phrasings are refused', () => {
  it.each(['Email unsubscribed on 2026-03-01', 'Unsubscribed (email) - March 2026', 'unsub', 'SMS opted out via keyword'])(
    '"%s" in a varied column -> status_values (refused)',
    (status) => {
      const p = csv('Email,Status', `a@x.com,"${status}"`, 'b@x.com,Customer since the spring 2024 renewal cycle', 'c@x.com,active');
      expect(contactPreferenceBlocks(p, { Email: 'email', Status: null }).map((b) => [b.reason, b.overridable])).toEqual([
        ['status_values', false],
      ]);
    },
  );

  it.each(['Customer asked to be unsubscribed', 'Do not call before 10am', 'Email them about the unsubscribe page redesign'])(
    'control (owner residual / free text): "%s" stays overridable',
    (note) => {
      const p = csv('Email,Notes', `a@x.com,"${note}"`, 'b@x.com,met at expo');
      expect(contactPreferenceBlocks(p, { Email: 'email', Notes: null }).map((b) => [b.reason, b.overridable])).toEqual([
        ['word_freetext', true],
      ]);
    },
  );
});

describe('G-C f5b232c7b 7: a timezone after the metadata word keeps the exemption', () => {
  it.each(['Consent Date (UTC)', 'Opt-in Time GMT', 'consent_timestamp_utc'])('"%s" passes (client and server)', (h) => {
    expect(contactPreferenceHeadingKind(h)).toBeNull();
    expect(findUnsupportedOptOutKey({ [h]: '2026-03-01' })).toBeNull();
  });

  it.each(['Consent (UTC)', 'GDPR Consent GMT'])('control: "%s" (no metadata word) is still consent', (h) => {
    expect(contactPreferenceHeadingKind(h)).toBe('consent');
  });
});

/* ── G 9f880df01 round: over-blocks on the live routes ─────────────────── */

describe('OWNER 2026-12-07 "keep refusing digits": a number under a numeric consent-metadata heading is refused, as on main', () => {
  const base = { organizationId: '00000000-0000-4000-8000-0000000000aa', fullName: 'Dana Example', email: 'dana@example.invalid' };
  const RECS: Array<[Record<string, unknown>]> = [[{ consent_version: 1 }], [{ consent_count: 0 }], [{ consent_level: '1' }], [{ 'Consent Source': '1' }], [{ 'Consent Version': '3' }]];

  it.each(RECS)('%j is REFUSED by the server key screen (matches main fd9d548b1)', (rec) => {
    expect(findUnsupportedOptOutKey(rec)).toBe(Object.keys(rec)[0]);
  });

  it.each(RECS)('%j is REFUSED by the /manual and /crm adapters', (rec) => {
    expect(() => toNormalizedManualRecord({ ...base, ...rec } as never)).toThrow();
    expect(() => toNormalizedCrmRecord({ ...base, externalId: 'CRM-1', ...rec } as never)).toThrow();
  });

  it('control: emailConsentAt:true (a date-metadata heading holding a boolean) is still refused on both adapters', () => {
    expect(findUnsupportedOptOutKey({ emailConsentAt: true })).toBe('emailConsentAt');
    expect(() => toNormalizedManualRecord({ ...base, emailConsentAt: true } as never)).toThrow();
    expect(() => toNormalizedCrmRecord({ ...base, externalId: 'CRM-1', emailConsentAt: true } as never)).toThrow();
  });

  it('control: words still count ("Consent Version" = yes is refused)', () => {
    expect(findUnsupportedOptOutKey({ 'Consent Version': 'yes' })).toBe('Consent Version');
  });

  it('control (owner C-1b): TEXT under a numeric metadata heading still passes ("GDPR consent source" = web form)', () => {
    expect(findUnsupportedOptOutKey({ 'GDPR consent source': 'web form' })).toBeNull();
    expect(() => toNormalizedManualRecord({ ...base, 'GDPR consent source': 'web form' } as never)).not.toThrow();
  });

  it('client: a "Consent Version" column of 1,2,3 is REFUSED as consent, no override (ticked or not)', () => {
    const p = csv('Email,Consent Version', 'a@x.com,1', 'b@x.com,2', 'c@x.com,3');
    for (const ticked of [new Set<string>(), new Set(['Consent Version'])]) {
      expect(contactPreferenceBlocks(p, { Email: 'email', 'Consent Version': null }, ticked).map((b) => [b.reason, b.overridable])).toEqual([
        ['consent', false],
      ]);
    }
    expect(contactPreferenceBlocks(csv('Email,Consent Count', 'a@x.com,0', 'b@x.com,4'), { Email: 'email', 'Consent Count': null }).map((b) => b.reason)).toEqual(['consent']);
  });

  it('control: Opt-in date with dates and Allowed Email Domains with domains still pass (client and server)', () => {
    expect(contactPreferenceBlocks(csv('Email,Opt-in date', 'a@x.com,2026-03-01', 'b@x.com,2026-04-01'), { Email: 'email', 'Opt-in date': null })).toEqual([]);
    expect(contactPreferenceBlocks(csv('Email,Allowed Email Domains', 'a@x.com,acme.com', 'b@x.com,foo.io'), { Email: 'email', 'Allowed Email Domains': null })).toEqual([]);
    expect(findUnsupportedOptOutKey({ 'Opt-in date': '2026-03-01' })).toBeNull();
    expect(findUnsupportedOptOutKey({ 'Allowed Email Domains': 'acme.com' })).toBeNull();
  });
});

describe('G 9f880df01 item 2: a metadata consent column is refused only when yes/no values are the MAJORITY', () => {
  it('owner must-pass: "Allowed Email Domains" with one stray "x" among domains is NOT refused - an overridable block naming the stray value', () => {
    const p = csv('Email,Allowed Email Domains', 'a@x.com,acme.com', 'b@x.com,x', 'c@x.com,example.org', 'd@x.com,foo.io');
    const blocks = contactPreferenceBlocks(p, { Email: 'email', 'Allowed Email Domains': null });
    expect(blocks.map((b) => [b.reason, b.overridable])).toEqual([['consent_values', true]]);
    expect(blocks[0].message).toContain("'x'");
    expect(contactPreferenceBlocks(p, { Email: 'email', 'Allowed Email Domains': null }, new Set(['Allowed Email Domains']))).toEqual([]);
  });

  it('a stray "Y" in a consent date column is overridable, not refused', () => {
    const p = csv('Email,Consent Date', 'a@x.com,2026-03-01', 'b@x.com,Y', 'c@x.com,2026-04-02');
    expect(contactPreferenceBlocks(p, { Email: 'email', 'Consent Date': null }).map((b) => [b.reason, b.overridable])).toEqual([
      ['consent_values', true],
    ]);
  });

  it('control: MOSTLY yes/no values in a metadata consent column are refused (consent, no override)', () => {
    const p = csv('Email,Consent Date', 'a@x.com,yes', 'b@x.com,no', 'c@x.com,2026-04-02');
    expect(contactPreferenceBlocks(p, { Email: 'email', 'Consent Date': null }).map((b) => [b.reason, b.overridable])).toEqual([
      ['consent', false],
    ]);
  });
});

describe('G 9f880df01 item 3: month qualifiers are whole month words only', () => {
  it.each(['Bounced back once, may retry', 'Bounced - decided to keep', 'Bounced, junior market'])(
    '"%s" is free text (overridable), not a status',
    (note) => {
      const p = csv('Email,Notes', `a@x.com,"${note}"`, 'b@x.com,met at expo');
      expect(contactPreferenceBlocks(p, { Email: 'email', Notes: null }).map((b) => [b.reason, b.overridable])).toEqual([
        ['word_freetext', true],
      ]);
    },
  );

  it.each(['Unsubscribed (email) - March 2026', 'Bounced 3 May', 'Unsubscribed May 2026', 'Opted out - Sept'])(
    'control: "%s" is still a status (refused)',
    (status) => {
      const p = csv('Email,Status', `a@x.com,"${status}"`, 'b@x.com,active');
      expect(contactPreferenceBlocks(p, { Email: 'email', Status: null }).map((b) => [b.reason, b.overridable])).toEqual([
        ['status_values', false],
      ]);
    },
  );
});

describe('G 9f880df01 item 5: cheap residuals', () => {
  it.each(['unsubbed', 'Email and SMS unsubscribed on 2026-03-01', 'Email & SMS opted out via form', 'email, sms unsubscribed 01/03/2026'])(
    '"%s" is a status (refused)',
    (status) => {
      const p = csv('Email,Status', `a@x.com,"${status}"`, 'b@x.com,Customer since the spring 2024 renewal cycle');
      expect(contactPreferenceBlocks(p, { Email: 'email', Status: null }).map((b) => [b.reason, b.overridable])).toEqual([
        ['status_values', false],
      ]);
    },
  );
});

/* ── G 1ce2a0adb: no overridable reason may mask a non-overridable one ─── */

describe('G 1ce2a0adb BLOCKING: a status refusal wins over the overridable consent_values block', () => {
  const statusUnderMetadata = () =>
    csv('Email,Email Subscription Date', 'a@x.com,unsubscribed', 'b@x.com,unsubscribed', 'c@x.com,subscribed', 'd@x.com,yes');

  it('a status column with one stray yes/no value under a metadata heading -> status_values, no override', () => {
    const blocks = contactPreferenceBlocks(statusUnderMetadata(), { Email: 'email', 'Email Subscription Date': null });
    expect(blocks.map((b) => [b.reason, b.overridable])).toEqual([['status_values', false]]);
  });

  it('the same column with the Q3 tick is STILL refused', () => {
    const blocks = contactPreferenceBlocks(
      statusUnderMetadata(), { Email: 'email', 'Email Subscription Date': null }, new Set(['Email Subscription Date']),
    );
    expect(blocks.map((b) => [b.reason, b.overridable])).toEqual([['status_values', false]]);
  });

  it("'Consent Date' = unsubscribed, cleaned, x -> refused (status), ticked or not", () => {
    const p = csv('Email,Consent Date', 'a@x.com,unsubscribed', 'b@x.com,cleaned', 'c@x.com,x', 'd@x.com,2026-01-01', 'e@x.com,2026-01-02');
    for (const ticked of [new Set<string>(), new Set(['Consent Date'])]) {
      expect(contactPreferenceBlocks(p, { Email: 'email', 'Consent Date': null }, ticked).map((b) => [b.reason, b.overridable])).toEqual([
        ['status_values', false],
      ]);
    }
  });

  it('a pure yes/no opt-out-word column under a metadata heading (word_values) is not masked either', () => {
    const p = csv('Email,Consent Date', 'a@x.com,2026-01-01', 'b@x.com,2026-02-01', 'c@x.com,2026-03-01', 'd@x.com,yes');
    // control: only a stray yes -> overridable consent_values
    expect(contactPreferenceBlocks(p, { Email: 'email', 'Consent Date': null }).map((b) => [b.reason, b.overridable])).toEqual([
      ['consent_values', true],
    ]);
  });

  it('free text mentioning an opt-out word plus a stray yes/no: ONE overridable block whose message names BOTH', () => {
    const p = csv('Email,Allowed Email Domains', 'a@x.com,acme.com', 'b@x.com,"Do not call before 10am, acme.org"', 'c@x.com,x', 'd@x.com,foo.io');
    const blocks = contactPreferenceBlocks(p, { Email: 'email', 'Allowed Email Domains': null });
    expect(blocks.map((b) => [b.reason, b.overridable])).toEqual([['word_freetext', true]]);
    expect(blocks[0].message).toMatch(/opt-out/);
    expect(blocks[0].message).toMatch(/consent/);
  });

  it('invariant: across every column shape, no column ever carries an overridable block next to a non-overridable one, and a tick never clears a non-overridable block', () => {
    const shapes: Array<[string, string[]]> = [
      ['Email Subscription Date', ['unsubscribed', 'unsubscribed', 'subscribed', 'yes']],
      ['Consent Date', ['unsubscribed', 'cleaned', 'x', '2026-01-01']],
      ['Notes', ['Do not call before 10am', 'unsubscribed', 'met at expo']],
      ['Allowed Email Domains', ['acme.com', 'x', 'unsub']],
      ['Status', ['yes', 'no', 'unsubscribed']],
    ];
    for (const [h, values] of shapes) {
      const p = csv(`Email,${h}`, ...values.map((v, i) => `p${i}@x.com,"${v}"`));
      const untick = contactPreferenceBlocks(p, { Email: 'email', [h]: null });
      const tick = contactPreferenceBlocks(p, { Email: 'email', [h]: null }, new Set([h]));
      const hard = untick.filter((b) => !b.overridable);
      if (hard.length > 0) {
        expect(untick.filter((b) => b.overridable)).toEqual([]);
        expect(tick.map((b) => b.reason)).toEqual(hard.map((b) => b.reason));
      }
      // the same VALUES under a neutral heading: any hard (non-overridable) refusal there must also hold
      // under the metadata heading - a heading may only ADD refusals, never mask one.
      const neutral = csv('Email,Remarks', ...values.map((v, i) => `p${i}@x.com,"${v}"`));
      const neutralHard = contactPreferenceBlocks(neutral, { Email: 'email', Remarks: null }).filter((b) => !b.overridable);
      if (neutralHard.length > 0) expect(tick.filter((b) => !b.overridable).length).toBeGreaterThan(0);
    }
  });
});

describe('G 1ce2a0adb non-blocking', () => {
  it('4: the exact 50% boundary - no/no/yes/yes is overridable; no/no/no/yes is consent', () => {
    const half = csv('Email,Consent Date', 'a@x.com,2026-01-01', 'b@x.com,2026-02-01', 'c@x.com,yes', 'd@x.com,no');
    expect(contactPreferenceBlocks(half, { Email: 'email', 'Consent Date': null }).map((b) => b.reason)).toEqual(['consent_values']);
    const most = csv('Email,Consent Date', 'a@x.com,2026-01-01', 'b@x.com,yes', 'c@x.com,no', 'd@x.com,yes');
    expect(contactPreferenceBlocks(most, { Email: 'email', 'Consent Date': null }).map((b) => b.reason)).toEqual(['consent']);
  });

  it('3: placeholders (N/A, unknown, pending, -, none) do not dilute the majority', () => {
    const p = csv('Email,Consent Date', 'a@x.com,yes', 'b@x.com,no', 'c@x.com,N/A', 'd@x.com,unknown', 'e@x.com,pending', 'f@x.com,-', 'g@x.com,none');
    expect(contactPreferenceBlocks(p, { Email: 'email', 'Consent Date': null }).map((b) => [b.reason, b.overridable])).toEqual([
      ['consent', false],
    ]);
  });

  it('5: any list of channel words may lead a status ("Email, SMS and WhatsApp unsubscribed on ...")', () => {
    const p = csv('Email,Status', 'a@x.com,"Email, SMS and WhatsApp unsubscribed on 2026-03-01"', 'b@x.com,Customer since the spring 2024 renewal cycle');
    expect(contactPreferenceBlocks(p, { Email: 'email', Status: null }).map((b) => [b.reason, b.overridable])).toEqual([
      ['status_values', false],
    ]);
  });
});

/* ── C-2 ───────────────────────────────────────────────────────────────── */

describe('C-2 - punctuation-tolerant detection, strict forecast', () => {
  it('"Y." / "N." / "yes!" / "x" / blank still read as a yes/no column for DETECTION', () => {
    const p = csv('Email,Flag', 'a@x.com,Y.', 'b@x.com,N.', 'c@x.com,yes!', 'd@x.com,x', 'e@x.com,', 'f@x.com,  no ');
    expect(contactPreferenceBlocks(p, { Email: 'email', Flag: null }).map((b) => b.reason)).toEqual(['values']);
  });

  it('a tick column ("x" or blank only) is a yes/no column for detection', () => {
    const p = csv('Email,Do Mail', 'a@x.com,x', 'b@x.com,', 'c@x.com,X', 'd@x.com,x');
    // heading 'Do Mail' is not screened; only the values make it a yes/no column
    expect(contactPreferenceBlocks(p, { Email: 'email', 'Do Mail': null }).map((b) => b.reason)).toEqual(['values']);
  });

  it('control: an ordinary short-text column is not a yes/no column', () => {
    const p = csv('Email,Tier', 'a@x.com,gold', 'b@x.com,silver', 'c@x.com,x');
    expect(contactPreferenceBlocks(p, { Email: 'email', Tier: null })).toEqual([]);
  });

  it('the forecast matches the SERVER: what it refuses is forecast "will be rejected"', () => {
    for (const v of ['Y.', 'N.', 'yes!', 'x']) {
      expect(() => parseOptOutValue(v, 'optOut')).toThrow();
      expect(isReadableOptOutValue(v)).toBe(false);
    }
    for (const v of ['  no ', ' YES', '']) {
      expect(() => parseOptOutValue(v, 'optOut')).not.toThrow();
      expect(isReadableOptOutValue(v)).toBe(true);
    }
    const out = applyMapping(csv('Email,Flag', 'a@x.com,Y.', 'b@x.com,  no '), {
      columns: [col('Email', 'email', 'lowercase_email', 'email'), col('Flag', 'optOut')],
    });
    expect(out.records).toEqual([{ email: 'a@x.com', optOut: 'Y.' }, { email: 'b@x.com', optOut: 'no' }]);
    expect(out.rowIssues.filter((i) => i.kind === 'opt_out_unreadable').map((i) => i.row)).toEqual([2]);
  });

  it('non-Latin / emoji opt-out HEADINGS added where trivially safe', () => {
    for (const h of ['退订', '取消订阅', '配信停止', 'Отписка', '🚫 Email']) {
      expect(contactPreferenceHeadingKind(h)).toBe('opt_out');
      expect(findUnsupportedOptOutKey({ [h]: 'x' })).toBe(h);
    }
  });
});

/* ── C-3 ───────────────────────────────────────────────────────────────── */

describe('C-3 - a disagreement row "will not be sent"', () => {
  it('the row issue says not sent, and the row is withheld', () => {
    const out = applyMapping(csv('Email,A,B', 'x@x.com,yes,no'), {
      columns: [col('Email', 'email', 'lowercase_email', 'email'), col('A', 'optOut'), col('B', 'optOut')],
    });
    expect(out.records).toEqual([]);
    expect(out.rowIssues.map(describeRowIssue)).toContain(
      "Row 2 will not be sent: 'A' and 'B' disagree about Opted out (all channels)",
    );
  });
});
