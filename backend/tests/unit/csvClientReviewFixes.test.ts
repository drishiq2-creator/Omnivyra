/**
 * G review C (2026-12-06) - F-1..F-6 at the pure-module level.
 *
 * Every refusal has a control that must NOT refuse, so no assertion can pass
 * because a detector simply fires on everything.
 */

import { parseDelimitedText } from '../../../lib/leadIngestion/csvParser';
import { applyMapping, describeRowIssue, type ResolvedColumn } from '../../../lib/prospects/import/applyMapping';
import {
  confirmationLimitProblem,
  contactPreferenceBlocks,
} from '../../../lib/prospects/import/contactPreferenceGuard';
import {
  contactPreferenceHeadingKind,
  findUnsupportedOptOutKey,
} from '../../../lib/leadIngestion/contactPreferenceKeys';

const col = (sourceField: string, target: string | null, transformation = 'trim', dataType: string | null = 'text'): ResolvedColumn =>
  ({ sourceField, target, transformation, dataType } as ResolvedColumn);
const csv = (...lines: string[]) => parseDelimitedText(lines.join('\n'));

/* ── F-1 two columns, one restriction ──────────────────────────────────── */

describe('F-1 - two columns mapped to the same restriction', () => {
  const parsed = csv('Email,Email Opt Out,SMS Opt Out', 'a@x.com,yes,no');

  it('blocks Continue, naming both columns', () => {
    const blocks = contactPreferenceBlocks(parsed, { Email: 'email', 'Email Opt Out': 'optOut', 'SMS Opt Out': 'optOut' });
    expect(blocks.map((b) => [b.reason, b.overridable])).toEqual([['duplicate_restriction', false]]);
    expect(blocks[0].message).toMatch(/'Email Opt Out' and 'SMS Opt Out' both point at Opted out \(all channels\)/);
  });

  it('control: each mapped to its own restriction, nothing blocks', () => {
    expect(contactPreferenceBlocks(parsed, { Email: 'email', 'Email Opt Out': 'emailOptOut', 'SMS Opt Out': 'optOut' })).toEqual([]);
  });

  const apply = (a: string, b: string) =>
    applyMapping(csv('Email,A,B', `x@x.com,${a},${b}`), {
      columns: [col('Email', 'email', 'lowercase_email', 'email'), col('A', 'optOut'), col('B', 'optOut')],
    });

  it.each([['yes', 'no'], ['no', 'yes'], ['1', 'false']])('applyMapping: %s vs %s disagree -> the row is withheld (not sent), never last-wins', (a, b) => {
    const out = apply(a, b);
    expect(out.records).toEqual([]);
    expect(out.rowIssues.map(describeRowIssue)).toContain(
      "Row 2 will not be sent: 'A' and 'B' disagree about Opted out (all channels)",
    );
  });

  it('applyMapping: agreement, or one side empty, keeps the restriction (any-true wins)', () => {
    expect(apply('yes', 'Y').records).toEqual([{ email: 'x@x.com', optOut: 'yes' }]);
    expect(apply('', 'yes').records).toEqual([{ email: 'x@x.com', optOut: 'yes' }]);
    expect(apply('no', 'no').records).toEqual([{ email: 'x@x.com', optOut: 'no' }]);
  });

  it('applyMapping: an unreadable value is kept so the SERVER refuses the row', () => {
    const out = apply('no', 'maybe');
    expect(out.records).toEqual([{ email: 'x@x.com', optOut: 'maybe' }]);
    expect(out.rowIssues.some((i) => i.kind === 'opt_out_unreadable')).toBe(true);
  });
});

/* ── F-2 opt-out words in values ───────────────────────────────────────── */

describe('F-2 - a column whose values contain opt-out words', () => {
  const MSG = (h: string, v: string) =>
    `Column '${h}' contains opt-out statuses (e.g. '${v}'). Convert it to a yes/no opt-out column, then upload again.`;

  it('Mailchimp Status (subscribed / unsubscribed / cleaned) refuses the file, whatever the mapping', () => {
    const p = csv('Email,Status', 'a@x.com,subscribed', 'b@x.com,unsubscribed', 'c@x.com,cleaned', 'd@x.com,subscribed');
    for (const t of [null, 'optOut', 'fullName']) {
      const blocks = contactPreferenceBlocks(p, { Email: 'email', Status: t }, new Set(['Status']));
      expect(blocks.map((b) => [b.sourceField, b.reason, b.overridable])).toEqual([['Status', 'status_values', false]]);
      expect(blocks[0].message).toBe(MSG('Status', 'unsubscribed'));
    }
  });

  it('Pipedrive Marketing status (Subscribed / Unsubscribed / No consent) refuses the file', () => {
    const p = csv('Email,Marketing status', 'a@x.com,Subscribed', 'b@x.com,Subscribed', 'c@x.com,Subscribed', 'd@x.com,No consent');
    const blocks = contactPreferenceBlocks(p, { Email: 'email', 'Marketing status': null });
    expect(blocks.map((b) => b.reason)).toEqual(['status_values']);
    expect(blocks[0].message).toBe(MSG('Marketing status', 'No consent'));
  });

  it.each(['Opted-Out', 'opt out', 'DNC', 'do not mail', 'Blacklisted', 'suppressed', 'Bounced', 'Cleaned', 'No consent'])('one cell "%s" among free text is enough', (v) => {
    const p = csv('Email,Notes', 'a@x.com,met at expo', 'b@x.com,call back', `c@x.com,${v}`, 'd@x.com,vip');
    expect(contactPreferenceBlocks(p, { Email: 'email', Notes: null }).map((b) => b.reason)).toEqual(['status_values']);
  });

  it('all yes/no tokens incl. an opt-out word: must be MAPPED to a restriction, and the Q3 override does NOT apply', () => {
    const p = csv('Email,State', 'a@x.com,unsubscribed', 'b@x.com,', 'c@x.com,no');
    const blocked = contactPreferenceBlocks(p, { Email: 'email', State: null }, new Set(['State']));
    expect(blocked.map((b) => [b.reason, b.overridable])).toEqual([['word_values', false]]);
    expect(contactPreferenceBlocks(p, { Email: 'email', State: 'optOut' })).toEqual([]);
  });

  it('control: ordinary text with no opt-out word is not flagged', () => {
    const p = csv('Email,Notes', 'a@x.com,met at expo', 'b@x.com,subscribed to newsletter? ask');
    expect(contactPreferenceBlocks(p, { Email: 'email', Notes: null })).toEqual([]);
  });
});

/* ── F-3 / F-5 headings ────────────────────────────────────────────────── */

describe('F-3 - consent headings', () => {
  it.each([
    'Accepts Email Marketing', 'AcceptsEmailMarketing', 'Subscribed', 'Email Subscription', 'Contactable',
    'GDPR', 'gdpr_status', 'AllowEmail', 'sms_allowed', 'Allow Contact', 'Allowed to call', 'Marketing Allowed',
  ])('"%s" is consent and refuses the file', (h) => {
    expect(contactPreferenceHeadingKind(h)).toBe('consent');
    const blocks = contactPreferenceBlocks(csv(h, 'yes'), { [h]: 'optOut' });
    expect(blocks.map((b) => b.reason)).toEqual(['consent']);
  });

  it.each(['Unsubscribed', 'Unsubscribe', 'Unsubscription', 'Not contactable', 'Uncontactable', 'Email Unsubscribed'])(
    '"%s" stays an OPT-OUT, not consent',
    (h) => expect(contactPreferenceHeadingKind(h)).toBe('opt_out'),
  );

  it.each(['Marketing permission', 'Permission to contact', 'email_permission', 'Permission to email', 'SMS Permission'])(
    'G review S-8: "%s" IS consent (client and server screen)',
    (h) => {
      expect(contactPreferenceHeadingKind(h)).toBe('consent');
      expect(findUnsupportedOptOutKey({ [h]: 'x' })).toBe(h);
    },
  );

  it.each(['Permissions', 'Permission Level', 'permission_group', 'User Permissions'])(
    'G review S-8 control: "%s" is NOT consent and is not refused',
    (h) => {
      expect(contactPreferenceHeadingKind(h)).toBeNull();
      expect(findUnsupportedOptOutKey({ [h]: 'x' })).toBeNull();
      expect(contactPreferenceBlocks(csv(`Email,${h}`, 'a@x.com,admin'), { Email: 'email', [h]: null })).toEqual([]);
    },
  );

  it.each(['Allowance', 'Email', 'Company', 'Description', 'Subject'])('control: "%s" is neither', (h) => {
    expect(contactPreferenceHeadingKind(h)).toBeNull();
  });
});

describe('F-5 - more opt-out headings, normalised', () => {
  it.each([
    'unsub', 'Blacklisted', 'EMAIL_BLACKLISTED', 'Suppressed', 'Remove', 'No Contact',
    'Abgemeldet', 'Désinscrit', 'Baja', 'Dado de baja', 'Désabonné', 'Afgemeld', 'Disiscritto', 'Descadastrado',
    'opt­out', 'opt​out', 'opt‑out', 'opt–out', 'ＯｐｔＯｕｔ', '﻿DoNotCall',
  ])('"%s" is an opt-out on the client AND the server screen', (h) => {
    expect(contactPreferenceHeadingKind(h)).toBe('opt_out');
    expect(findUnsupportedOptOutKey({ [h]: 'x' })).toBe(h);
  });

  it.each(['Removed At', 'Bajaj', 'Remote', 'Email', 'Phone'])('control: "%s" is not', (h) => {
    expect(contactPreferenceHeadingKind(h)).toBeNull();
    expect(findUnsupportedOptOutKey({ [h]: 'x' })).toBeNull();
  });
});

/* ── F-4 a yes/no column mapped to a normal field ──────────────────────── */

describe('F-4 - value detection applies unless the column is mapped to a restriction', () => {
  const p = csv('Email,Flag', 'a@x.com,Y', 'b@x.com,N');

  it('mapped to a normal field: still blocked, and the Q3 override clears it', () => {
    expect(contactPreferenceBlocks(p, { Email: 'email', Flag: 'fullName' }).map((b) => [b.reason, b.overridable])).toEqual([['values', true]]);
    expect(contactPreferenceBlocks(p, { Email: 'email', Flag: 'fullName' }, new Set(['Flag']))).toEqual([]);
  });

  it('control: mapped to a restriction, nothing blocks', () => {
    expect(contactPreferenceBlocks(p, { Email: 'email', Flag: 'emailOptOut' })).toEqual([]);
  });
});

/* ── F-6 confirmation limits ───────────────────────────────────────────── */

describe('F-6 - confirmations over the server limits block instead of being cut', () => {
  it('more than 50 columns', () => {
    const many = Array.from({ length: 51 }, (_, i) => `C${i}`);
    expect(confirmationLimitProblem(many)).toMatch(/51 columns/);
    expect(confirmationLimitProblem(many.slice(0, 50))).toBeNull();
  });

  it('a column name over 200 characters', () => {
    expect(confirmationLimitProblem(['x'.repeat(201)])).toMatch(/longer than 200/);
    expect(confirmationLimitProblem(['x'.repeat(200)])).toBeNull();
  });
});
