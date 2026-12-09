/**
 * CSV client (2026-12-06) - pure-module tests for the import wizard fixes.
 *
 * Every behavioural assertion is paired with a control that would pass on a
 * broken implementation in the opposite direction, so a test cannot pass for
 * the wrong reason (an empty set, a vacuous loop).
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
  mergeRetryOutcomes,
  PERMANENT_REJECTIONS,
  recordsForRetry,
  retryPositions,
  submitChunks,
} from '../../../lib/prospects/import/submitChunks';
import { REJECTION_LABELS, type ImportOutcome } from '../../../lib/prospects/import/types';

jest.mock('@/lib/apiFetch', () => ({ apiFetch: jest.fn() }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { apiFetch } = require('@/lib/apiFetch') as { apiFetch: jest.Mock };
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { getImportAvailability, IMPORT_NOT_PERMITTED_MESSAGE } = require('../../../components/prospects/import/importClient');

const col = (sourceField: string, target: string | null, transformation = 'trim', dataType: string | null = 'text'): ResolvedColumn =>
  ({ sourceField, target, transformation, dataType } as ResolvedColumn);

/* ── item 1: opt-out values pass through untouched ─────────────────────── */

describe('1 - opt-out values are sent trimmed and unchecked', () => {
  const parsed = parseDelimitedText(['Email,Unsubscribe', 'a@example.com, yes ', 'b@example.com,maybe', 'c@example.com,'].join('\n'));

  it('mapped to optOut: every non-empty value is sent, trimmed, never dropped', () => {
    const out = applyMapping(parsed, { columns: [col('Email', 'email', 'lowercase_email', 'email'), col('Unsubscribe', 'optOut')] });
    expect(out.records).toEqual([
      { email: 'a@example.com', optOut: 'yes' },
      // An unreadable value is NOT dropped: dropping would make the person
      // contactable. The server's strict parser refuses the row instead.
      { email: 'b@example.com', optOut: 'maybe' },
      { email: 'c@example.com' },
    ]);
    // ...and the refusal is forecast, by file row.
    const unreadable = out.rowIssues.filter((i) => i.kind === 'opt_out_unreadable');
    expect(unreadable.map((i) => i.row)).toEqual([3]);
    expect(describeRowIssue(unreadable[0])).toMatch(/Row 3 will be rejected: Unsubscribe 'maybe' is not a yes\/no value/);
  });

  it('control: ignored, the column contributes nothing (which is why the wizard blocks it)', () => {
    const out = applyMapping(parsed, { columns: [col('Email', 'email', 'lowercase_email', 'email'), col('Unsubscribe', null, 'none', null)] });
    expect(out.records.every((r) => !('optOut' in r))).toBe(true);
  });
});

describe('1b - the wizard guard', () => {
  const parsed = parseDelimitedText(['Email,Unsubscribe,DoNotCall,Flag,Notes,optOut', 'a@x.com,yes,no,Y,hello,no', 'b@x.com,no,yes,N,world,no'].join('\n'));

  it('blocks every opt-out-like heading (incl. a literal field name) and the yes/no-valued column until mapped', () => {
    const blocks = contactPreferenceBlocks(parsed, { Email: 'email', Unsubscribe: null, DoNotCall: null, Flag: null, Notes: null, optOut: null });
    expect(blocks.map((b) => [b.sourceField, b.reason])).toEqual([
      ['Unsubscribe', 'heading'],
      ['DoNotCall', 'heading'],
      ['Flag', 'values'],
      ['optOut', 'heading'],
    ]);
  });

  it('control: mapped to the four fields, nothing blocks', () => {
    const blocks = contactPreferenceBlocks(parsed, {
      // G review F-1: each restriction fed by ONE column (two on optOut would block).
      Email: 'email', Unsubscribe: 'optOut', DoNotCall: 'phoneOptOut', Flag: 'emailOptOut', Notes: null, optOut: 'consentWithdrawn',
    });
    expect(blocks).toEqual([]);
  });

  it('an opt-out heading mapped to a NON-restriction target still blocks', () => {
    const blocks = contactPreferenceBlocks(parsed, {
      Email: 'email', Unsubscribe: 'fullName', DoNotCall: 'phoneOptOut', Flag: 'emailOptOut', Notes: null, optOut: 'optOut',
    });
    expect(blocks.map((b) => b.sourceField)).toEqual(['Unsubscribe']);
  });

  it('G review F-4: a yes/no column mapped to a NORMAL field still blocks (overridable)', () => {
    const blocks = contactPreferenceBlocks(parsed, {
      Email: 'email', Unsubscribe: 'optOut', DoNotCall: 'phoneOptOut', Flag: 'companyName', Notes: null, optOut: 'consentWithdrawn',
    });
    expect(blocks.map((b) => [b.sourceField, b.reason, b.overridable])).toEqual([['Flag', 'values', true]]);
  });

});

/* ── owner decisions 2026-12-06: Q1 consent refuses, Q3 value-only override ── */

describe('Q1 - a consent / opt-in column refuses the file, whatever it is mapped to', () => {
  const CONSENT = ['GDPR Consent', 'Marketing Consent', 'Opted In', 'opt-in', 'email_opt_in', 'Permission to contact'];
  const parsed = parseDelimitedText([['Email', ...CONSENT].join(','), ['a@x.com', ...CONSENT.map(() => 'yes')].join(',')].join('\n'));

  it.each([
    ['unmapped', null],
    ['mapped to consentWithdrawn', 'consentWithdrawn'],
    ['mapped to optOut', 'optOut'],
    ['mapped to a normal field', 'fullName'],
  ])('%s: every consent heading blocks with the owner message', (_l, t) => {
    const targets: Record<string, string | null> = { Email: 'email' };
    for (const h of CONSENT) targets[h] = t;
    const blocks = contactPreferenceBlocks(parsed, targets, new Set(CONSENT));
    expect(blocks.map((b) => [b.sourceField, b.reason, b.overridable])).toEqual(CONSENT.map((h) => [h, 'consent', false]));
    expect(blocks[0].message).toBe(
      "Column 'GDPR Consent' records consent (the opposite of an opt-out). Remove it or convert it to an opt-out column (yes = do not contact), then upload again.",
    );
  });

  it('control: a consent WITHDRAWAL heading is an opt-out and is satisfied by mapping it', () => {
    const p = parseDelimitedText(['Withdrew Consent,Consent Revoked,Consent Withdrawn', 'yes,no,yes'].join('\n'));
    const unmapped = contactPreferenceBlocks(p, {});
    expect(unmapped.map((b) => b.reason)).toEqual(['heading', 'heading', 'heading']);
    expect(contactPreferenceBlocks(p, {
      // one column per restriction (F-1)
      'Withdrew Consent': 'consentWithdrawn', 'Consent Revoked': 'optOut', 'Consent Withdrawn': 'emailOptOut',
    })).toEqual([]);
  });
});

describe('Q3 - "this column is not an opt-out" is offered ONLY for a value-detected column', () => {
  const parsed = parseDelimitedText(['Email,Flag,Unsubscribe,optOut', 'a@x.com,Y,yes,no', 'b@x.com,N,no,no'].join('\n'));
  const targets = { Email: 'email', Flag: null, Unsubscribe: null, optOut: null };

  it('only the value block is overridable', () => {
    const blocks = contactPreferenceBlocks(parsed, targets);
    expect(blocks.map((b) => [b.sourceField, b.reason, b.overridable])).toEqual([
      ['Flag', 'values', true],
      ['Unsubscribe', 'heading', false],
      ['optOut', 'heading', false],
    ]);
  });

  it('the confirmation clears the value block and NOTHING else', () => {
    const blocks = contactPreferenceBlocks(parsed, targets, new Set(['Flag', 'Unsubscribe', 'optOut']));
    expect(blocks.map((b) => b.sourceField)).toEqual(['Unsubscribe', 'optOut']);
  });

  it('control: without the confirmation the value block stands', () => {
    expect(contactPreferenceBlocks(parsed, targets, new Set()).map((b) => b.sourceField)).toContain('Flag');
  });
});

/* ── item 2: per-row issues and the phone floor ────────────────────────── */

describe('2 - per-row issues and file row numbers', () => {
  const text = [
    'Email,Phone,Ref',
    'a@example.com,,',
    '',
    'bad-email,+1 415 555 0100,',
    'also-bad,,',
    'still-bad,,R-9',
  ].join('\n');
  const parsed = parseDelimitedText(text);
  const out = applyMapping(parsed, {
    columns: [
      col('Email', 'email', 'lowercase_email', 'email'),
      col('Phone', 'phone', 'digits_only_phone', 'phone'),
      col('Ref', 'referenceId'),
    ],
  });

  it('row numbers are FILE rows (header = 1, blank lines counted), parallel to records, and not inside them', () => {
    expect(parsed.rowNumbers).toEqual([2, 4, 5, 6]);
    expect(out.rowNumbers).toEqual([2, 4, 6]);
    expect(out.records).toHaveLength(out.rowNumbers.length);
    for (const r of out.records) expect(Object.keys(r).some((k) => /row/i.test(k))).toBe(false);
  });

  it('describes each problem with its row', () => {
    const lines = out.rowIssues.map(describeRowIssue);
    expect(lines).toEqual([
      "Row 4: Email 'bad-email' is not valid, dropped; imported on phone",
      "Row 5: Email 'also-bad' is not valid, dropped; the row has no other identity (see below)",
      'Row 5 will not be sent: nothing in it could be used',
      "Row 6: Email 'still-bad' is not valid, dropped; imported on your reference",
    ]);
  });

  it('a sent row with no surviving identity is forecast as rejected', () => {
    const p = parseDelimitedText(['Email,Name', 'bad,Ada'].join('\n'));
    const o = applyMapping(p, { columns: [col('Email', 'email', 'lowercase_email', 'email'), col('Name', 'fullName')] });
    expect(o.records).toEqual([{ fullName: 'Ada' }]);
    expect(o.rowIssues.map(describeRowIssue)).toContain('Row 2 will be rejected: no usable identity (needs an email, a phone or your reference)');
  });

  it('phone floor matches the server: 8-15 digits', () => {
    const p = parseDelimitedText(['Phone', '1234567', '12345678', '123456789012345', '1234567890123456'].join('\n'));
    const o = applyMapping(p, { columns: [col('Phone', 'phone', 'digits_only_phone', 'phone')] });
    expect(o.records).toEqual([{ phone: '12345678' }, { phone: '123456789012345' }]);
    expect(o.rowNumbers).toEqual([3, 4]);
  });
});

/* ── item 4: parser ────────────────────────────────────────────────────── */

describe('4 - file handling', () => {
  it('a multi-line quoted value is ONE row for numbering', () => {
    const p = parseDelimitedText(['Name,Address', 'Ada,"1 Road', 'London"', 'Grace,2 Street'].join('\n'));
    expect(p.rowNumbers).toEqual([2, 3]);
  });

  it('the character cap cutting mid-row drops that row and reports it', () => {
    const text = 'Email\na@example.com\nb@example.com\nc@exam';
    const p = parseDelimitedText(`${text}ple.com\n`, { maxBytes: text.length });
    expect(p.rows).toEqual([['a@example.com'], ['b@example.com']]);
    const d = p.diagnostics.find((x) => x.kind === 'truncated_row');
    expect(d?.message).toMatch(/cut row 4 part-way/);
  });

  it('control: a cap landing exactly on a line break drops nothing', () => {
    const text = 'Email\na@example.com\nb@example.com\n';
    const p = parseDelimitedText(`${text}c@example.com\n`, { maxBytes: text.length });
    expect(p.rows).toEqual([['a@example.com'], ['b@example.com']]);
    expect(p.diagnostics.some((x) => x.kind === 'truncated_row')).toBe(false);
  });

  it('control: an uncapped file without a final newline keeps its last row', () => {
    const p = parseDelimitedText('Email\na@example.com\nb@example.com');
    expect(p.rows).toEqual([['a@example.com'], ['b@example.com']]);
  });

  it('U+FFFD produces a not_utf8 diagnostic; a clean file does not', () => {
    expect(parseDelimitedText(`Name\nJos${String.fromCharCode(0xfffd)}`).diagnostics.map((d) => d.kind)).toContain('not_utf8');
    expect(parseDelimitedText('Name\nJosé').diagnostics.map((d) => d.kind)).not.toContain('not_utf8');
  });
});

/* ── item 3: submission and retry ──────────────────────────────────────── */

const recs = (n: number) => Array.from({ length: n }, (_, i) => ({ email: `p${i}@x.com` }));
const okBody = (records: ReadonlyArray<unknown>) => ({
  ok: true, status: 200,
  json: { succeeded: records.length, failed: 0, outcomes: records.map((_, i) => ({ externalId: `csv:${i}`, ok: true })) },
});

describe('3 - submitChunks outcomes', () => {
  it('a 5xx chunk is unknown, not refused, and the run stops', async () => {
    let call = 0;
    const r = await submitChunks({
      companyId: 'c', records: recs(150), ingestionRunId: 'r', chunkSize: 100,
      post: async (_c, body) => (++call === 2 ? { ok: false, status: 502, json: {} } : okBody(body.records)),
    });
    expect(r.transportError).toBeNull();
    expect(r.unknownCount).toBe(50);
    expect(r.outcomes).toHaveLength(150);
    expect(r.outcomes[149].outcomeUnknown).toBe(true);
  });

  it('control: a 4xx refusal is a transportError and nothing is "unknown"', async () => {
    const r = await submitChunks({
      companyId: 'c', records: recs(5), ingestionRunId: 'r',
      post: async () => ({ ok: false, status: 404, json: { error: 'off', code: 'PROSPECT_IMPORT_DISABLED' } }),
    });
    expect(r.transportError).toContain('PROSPECT_IMPORT_DISABLED');
    expect(r.unknownCount).toBe(0);
    expect(r.outcomes).toEqual([]);
  });

  it('stopping while a chunk is in flight marks THAT chunk unknown (it was sent)', async () => {
    const controller = new AbortController();
    const r = await submitChunks({
      companyId: 'c', records: recs(3), ingestionRunId: 'r', signal: controller.signal,
      post: async () => { controller.abort(); throw new Error('AbortError'); },
    });
    expect(r.aborted).toBe(true);
    expect(r.unknownCount).toBe(3);
    expect(r.outcomes.every((o) => o.outcomeUnknown === true)).toBe(true);
  });

  it('a short outcome list is padded and a long one truncated, so positions never shift', async () => {
    let call = 0;
    const r = await submitChunks({
      companyId: 'c', records: recs(4), ingestionRunId: 'r', chunkSize: 2,
      post: async () => {
        call += 1;
        return call === 1
          ? { ok: true, status: 200, json: { succeeded: 1, failed: 0, outcomes: [{ externalId: 'a', ok: true }] } }
          : { ok: true, status: 200, json: { succeeded: 3, failed: 0, outcomes: [{ externalId: 'c', ok: true }, { externalId: 'd', ok: true }, { externalId: 'x', ok: true }] } };
      },
    });
    expect(r.outcomes.map((o) => o.externalId ?? (o.outcomeUnknown ? '?' : null))).toEqual(['a', '?', 'c', 'd']);
    expect(r.unknownCount).toBe(1);
  });
});

describe('3 - retry set and merge', () => {
  const outcomes: ImportOutcome[] = [
    { externalId: '0', ok: true },
    { externalId: '1', ok: false, rejection: 'validation_failed' },
    { externalId: '2', ok: false, rejection: 'normalization_failed' },
    { externalId: '3', ok: false, rejection: 'identity_conflict' },
    { externalId: '4', ok: false, rejection: 'duplicate_detection_failed' },
    { externalId: null, ok: false, outcomeUnknown: true },
    { externalId: '6', ok: false, rejection: 'unexpected_failure' },
  ];

  it('permanent failures are left out; unknown, transient and unsent are in', () => {
    expect(retryPositions(8, outcomes)).toEqual([4, 5, 6, 7]);
    expect(recordsForRetry(recs(8), outcomes)).toEqual([4, 5, 6, 7].map((i) => recs(8)[i]));
    expect([...PERMANENT_REJECTIONS].sort()).toEqual(['identity_conflict', 'normalization_failed', 'validation_failed']);
  });

  it('merge replaces only retried positions the retry reached', () => {
    const merged = mergeRetryOutcomes(outcomes, [4, 5, 6], [
      { externalId: '4', ok: true },
      { externalId: '5', ok: true },
    ]);
    expect(merged).toHaveLength(outcomes.length);
    expect(merged[0]).toBe(outcomes[0]);
    expect(merged[1]).toBe(outcomes[1]);
    expect(merged[4]).toEqual({ externalId: '4', ok: true });
    expect(merged[5]).toEqual({ externalId: '5', ok: true });
    expect(merged[6]).toBe(outcomes[6]);
  });

  it('labels exist for identity_conflict and unexpected_failure', () => {
    expect(REJECTION_LABELS.identity_conflict).toMatch(/contradict/);
    expect(REJECTION_LABELS.unexpected_failure).toMatch(/not imported/);
  });
});

/* ── item 5: availability client ───────────────────────────────────────── */

describe('5 - getImportAvailability', () => {
  const respond = (status: number, body: unknown) =>
    apiFetch.mockResolvedValueOnce({ status, ok: status === 200, json: async () => body });

  it('calls GET /api/lead-ingestion/csv?company_id=<id>', async () => {
    respond(200, { allowed: true, reason: 'enabled', message: '' });
    await expect(getImportAvailability('co 1')).resolves.toEqual({ state: 'allowed' });
    expect(apiFetch).toHaveBeenLastCalledWith('/api/lead-ingestion/csv?company_id=co%201', expect.objectContaining({ method: 'GET' }));
  });

  it('allowed:false carries the server message', async () => {
    respond(200, { allowed: false, reason: 'company_not_enabled', message: 'Not for Acme.' });
    await expect(getImportAvailability('c')).resolves.toEqual({ state: 'blocked', reason: 'company_not_enabled', message: 'Not for Acme.' });
  });

  it.each([
    ['503', () => respond(503, { code: 'IMPORT_STATUS_UNAVAILABLE' })],
    ['500', () => respond(500, { error: 'boom' })],
    ['401 (signed out: retrying after sign-in is right)', () => respond(401, { error: 'unauthorized' })],
    ['malformed 200', () => respond(200, { allowed: 'yes' })],
    ['network failure', () => apiFetch.mockRejectedValueOnce(new Error('offline'))],
  ])('%s is unavailable, never allowed', async (_l, arrange) => {
    arrange();
    await expect(getImportAvailability('c')).resolves.toEqual({ state: 'unavailable' });
  });

  // GAP-CSV-05 (2026-12-09): a 403 is the server's definite NO for this user (not a member, or no import
  // permission). It was read as "unavailable", so a Member saw "temporarily unavailable... try again" with a retry
  // button. It is now a blocked state (no retry) that says it is about permission; never allowed.
  it.each([
    ['capability refusal', { error: 'forbidden' }],
    ['membership refusal', { error: 'Access denied' }],
    ['no body', null],
  ])('403 (%s) is blocked as not permitted, never unavailable and never allowed', async (_l, body) => {
    respond(403, body);
    await expect(getImportAvailability('c')).resolves.toEqual({
      state: 'blocked',
      reason: 'not_permitted',
      message: IMPORT_NOT_PERMITTED_MESSAGE,
    });
    expect(IMPORT_NOT_PERMITTED_MESSAGE).toMatch(/permission/i);
    expect(IMPORT_NOT_PERMITTED_MESSAGE).not.toMatch(/try again|temporarily/i);
  });
});

describe('opt-out token forecast', () => {
  it('reads the server tokens and refuses anything else', () => {
    for (const v of ['yes', ' YES ', 'Opted  Out', 'unsubscribed', '0', '']) expect(isReadableOptOutValue(v)).toBe(true);
    for (const v of ['maybe', '2', 'x', 'unknown']) expect(isReadableOptOutValue(v)).toBe(false);
  });
});
