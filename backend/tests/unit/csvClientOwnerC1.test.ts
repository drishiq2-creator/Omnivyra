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
import { parseOptOutValue } from '../../services/leadIngestion/adapters/manualAdapter';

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

  it('a status column with more than 12 distinct values is free text (overridable)', () => {
    const p = csv('Email,Status', ...Array.from({ length: 13 }, (_, i) => `p${i}@x.com,state ${i}`), 'z@x.com,unsubscribed');
    expect(contactPreferenceBlocks(p, { Email: 'email', Status: null }).map((b) => [b.reason, b.overridable])).toEqual([
      ['word_freetext', true],
    ]);
  });

  it('a value longer than 30 characters makes the column free text (overridable)', () => {
    const p = csv('Email,Status', 'a@x.com,unsubscribed', `b@x.com,${'x'.repeat(31)}`);
    expect(contactPreferenceBlocks(p, { Email: 'email', Status: null }).map((b) => b.reason)).toEqual(['word_freetext']);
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
    expect(findUnsupportedOptOutKey({ [h]: 'x' })).toBeNull();
  });

  it.each(['Unsubscribed', 'Email Opt Out', 'DoNotEmail', 'Unsubscribed At'])('control: "%s" is still an OPT-OUT', (h) => {
    expect(contactPreferenceHeadingKind(h)).toBe('opt_out');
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
