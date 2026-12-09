/**
 * CSV import owner UAT (2026-12-07) - the pure halves.
 *
 *   6. `importRowCounts`: ONE helper for the counts every page shows. total = importable + rejected + not sent,
 *      derived from the SAME applyMapping output; a withheld (conflicting opt-out) row is "not sent", never
 *      "importable".
 *   3. `sanitizeImportFileName` / `parseImportFileReference`: the file name is user content - no path components,
 *      no control or format characters, length-bounded - and a malformed reference never refuses an import.
 *   5. The guard is UNCHANGED: an ignored opt-out heading column is still refused.
 */

import { applyMapping, type ResolvedColumn } from '../../../lib/prospects/import/applyMapping';
import { importRowCounts } from '../../../lib/prospects/import/importRowCounts';
import {
  MAX_IMPORT_FILE_NAME_CHARS,
  newImportBatchRef,
  parseImportFileReference,
  sanitizeImportFileName,
} from '../../../lib/prospects/import/importFileReference';
import { contactPreferenceBlocks } from '../../../lib/prospects/import/contactPreferenceGuard';
import { submitChunks } from '../../../lib/prospects/import/submitChunks';

const col = (sourceField: string, target: string | null, transformation: ResolvedColumn['transformation'] = 'trim'): ResolvedColumn => ({
  sourceField, target, transformation, dataType: target === 'email' ? 'email' : target === null ? null : 'text',
});

describe('6 - importRowCounts reconciles', () => {
  it('valid, rejected (no identity, unreadable opt-out), withheld (conflict) and empty rows add up', () => {
    const parsed = {
      headers: ['Email', 'Name', 'Unsub A', 'Unsub B'],
      rows: [
        ['ada@example.com', 'Ada', 'no', 'no'],   // importable
        ['', 'Grace', 'no', 'no'],                // sent, no identity -> rejected
        ['cy@example.com', 'Cy', 'maybe', ''],     // sent, unreadable opt-out -> rejected
        ['dee@example.com', 'Dee', 'yes', 'no'],   // conflicting opt-out -> withheld (not sent)
        ['not-an-email', '', '', ''],              // nothing usable -> not sent
        ['bob@example.com', 'Bob', '', ''],        // importable
      ],
    };
    const applied = applyMapping(parsed, {
      columns: [col('Email', 'email', 'lowercase_email'), col('Name', 'fullName'), col('Unsub A', 'optOut'), col('Unsub B', 'optOut')],
    });
    // the scenario exists: every category is really produced by applyMapping
    expect(applied.records).toHaveLength(4);
    expect(applied.emptyRows).toBe(1);
    expect(applied.rowIssues.some((i) => i.kind === 'opt_out_conflict')).toBe(true);
    expect(applied.rowIssues.some((i) => i.kind === 'no_identity')).toBe(true);
    expect(applied.rowIssues.some((i) => i.kind === 'opt_out_unreadable')).toBe(true);

    const c = importRowCounts(applied);
    expect(c).toEqual({
      total: 6, importable: 2, rejected: 2, withheld: 2, withheldConflicting: 1, withheldEmpty: 1, sent: 4,
      suppressed: 0, needsReview: 0, suppressedAndNeedsReview: 0,
    });
    expect(c.importable + c.rejected + c.withheld).toBe(c.total);
    expect(c.importable + c.rejected).toBe(applied.records.length);
  });

  it('a row with two rejection reasons is counted once', () => {
    const applied = applyMapping(
      { headers: ['Name', 'Unsub'], rows: [['Grace', 'maybe']] },
      { columns: [col('Name', 'fullName'), col('Unsub', 'optOut')] },
    );
    expect(applied.rowIssues.filter((i) => i.row === 2).map((i) => i.kind).sort()).toEqual(['no_identity', 'opt_out_unreadable']);
    expect(importRowCounts(applied)).toMatchObject({ total: 1, importable: 0, rejected: 1, withheld: 0 });
  });

  it('CONTROL: a clean file is all importable', () => {
    const applied = applyMapping(
      { headers: ['Email'], rows: [['ada@example.com'], ['bob@example.com']] },
      { columns: [col('Email', 'email', 'lowercase_email')] },
    );
    expect(importRowCounts(applied)).toEqual({
      total: 2, importable: 2, rejected: 0, withheld: 0, withheldConflicting: 0, withheldEmpty: 0, sent: 2,
      suppressed: 0, needsReview: 0, suppressedAndNeedsReview: 0,
    });
  });
});

describe('6 / brief §10 - overlapping sub-counts of the importable rows', () => {
  it('a do-not-contact row is IMPORTABLE (suppressed, stored), a dropped-value row needs review, overlaps counted once', () => {
    const applied = applyMapping(
      {
        headers: ['Email', 'Phone', 'Unsub'],
        rows: [
          ['ada@example.com', '', 'yes'],          // importable, suppressed
          ['bob@example.com', '12', 'no'],         // importable, phone dropped -> review
          ['cy@example.com', '12', 'Opted Out'],   // importable, both
          ['dee@example.com', '', ''],             // importable, blank opt-out: NOT consent, not suppressed
          ['', '', 'yes'],                         // no identity -> rejected (never counted as suppressed)
        ],
      },
      { columns: [col('Email', 'email', 'lowercase_email'), { sourceField: 'Phone', target: 'phone', transformation: 'digits_only_phone', dataType: 'phone' }, col('Unsub', 'optOut')] },
    );
    const c = importRowCounts(applied);
    expect(c).toMatchObject({ total: 5, importable: 4, rejected: 1, suppressed: 2, needsReview: 2, suppressedAndNeedsReview: 1 });
    expect(c.suppressed).toBeLessThanOrEqual(c.importable);
  });
});

describe('3 - the file name is user content', () => {
  it.each([
    ['a plain name', 'spring leads.csv', 'spring leads.csv'],
    ['a Windows path', 'C:\\Users\\dana\\Desktop\\leads.csv', 'leads.csv'],
    ['a POSIX path', '/home/dana/exports/leads.csv', 'leads.csv'],
    ['a traversal', '../../etc/passwd', 'passwd'],
    ['control characters', 'lea\u0000ds\u001b[31m.csv\n', 'leads[31m.csv'],
    ['C1 and bidi/format characters', 'invoice\u202Evsc.exe\u200B\u0085', 'invoicevsc.exe'],
    ['surrounding and inner runs of whitespace', '   my    file.csv  ', 'my file.csv'],
  ])('%s', (_l, raw, expected) => {
    expect(sanitizeImportFileName(raw)).toBe(expected);
  });

  it.each([
    ['not a string', 42], ['null', null], ['empty', ''], ['only a path', 'C:\\Users\\dana\\'], ['dot', '.'], ['dot dot', '..'],
    ['only control characters', '\u0000\u0007'],
  ])('%s -> null', (_l, raw) => {
    expect(sanitizeImportFileName(raw)).toBeNull();
  });

  it('is bounded by characters, never splitting a surrogate pair', () => {
    const long = `${'é'.repeat(MAX_IMPORT_FILE_NAME_CHARS - 1)}😀😀😀.csv`;
    const out = sanitizeImportFileName(long)!;
    expect(Array.from(out)).toHaveLength(MAX_IMPORT_FILE_NAME_CHARS);
    expect(out.endsWith('😀')).toBe(true);
    expect(/[\uD800-\uDBFF]$/.test(out)).toBe(false);
  });

  it('a batch reference is minted in the accepted shape, and differs per call', () => {
    const a = newImportBatchRef();
    const b = newImportBatchRef();
    expect(a).toMatch(/^imp_[0-9a-f]{24}$/);
    expect(a).not.toBe(b);
    expect(parseImportFileReference({ fileName: 'x.csv', batchRef: a })).toEqual({ fileName: 'x.csv', batchRef: a });
  });

  it('the server re-sanitizes and never trusts the shape it is sent', () => {
    expect(parseImportFileReference({ fileName: 'C:\\x\\y.csv\u0000', batchRef: 'imp_0123456789abcdef01234567' }))
      .toEqual({ fileName: 'y.csv', batchRef: 'imp_0123456789abcdef01234567' });
    expect(parseImportFileReference({ fileName: 'y.csv', batchRef: 'DROP TABLE' })).toEqual({ fileName: 'y.csv', batchRef: null });
    expect(parseImportFileReference({ fileName: 7, batchRef: 'imp_0123456789abcdef01234567' }))
      .toEqual({ fileName: null, batchRef: 'imp_0123456789abcdef01234567' });
  });

  it.each([
    ['absent', undefined], ['null', null], ['a string', 'leads.csv'], ['an array', ['leads.csv']], ['nothing usable', { fileName: '', batchRef: 'x' }],
  ])('%s -> null (nothing recorded, never a refusal)', (_l, v) => {
    expect(parseImportFileReference(v)).toBeNull();
  });
});

describe('3 - submitChunks sends the reference beside the records of EVERY chunk', () => {
  it('each chunk body carries importFile; records unchanged', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const records = [{ email: 'a@x.example' }, { email: 'b@x.example' }, { email: 'c@x.example' }];
    await submitChunks({
      companyId: 'c', records, ingestionRunId: 'run-1', chunkSize: 2,
      importFile: { fileName: 'leads.csv', batchRef: 'imp_0123456789abcdef01234567' },
      post: async (_c, body) => {
        bodies.push(body as unknown as Record<string, unknown>);
        return { ok: true, status: 200, json: { succeeded: body.records.length, failed: 0, outcomes: body.records.map(() => ({ ok: true })) } };
      },
    });
    expect(bodies).toHaveLength(2);
    for (const b of bodies) expect(b.importFile).toEqual({ fileName: 'leads.csv', batchRef: 'imp_0123456789abcdef01234567' });
    expect([...(bodies[0].records as unknown[]), ...(bodies[1].records as unknown[])]).toEqual(records);
  });

  it('CONTROL: without it (or with nothing usable) the body has no importFile key', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const post = async (_c: string, body: { records: ReadonlyArray<Record<string, unknown>> }) => {
      bodies.push(body as unknown as Record<string, unknown>);
      return { ok: true, status: 200, json: { succeeded: 1, failed: 0, outcomes: [{ ok: true }] } };
    };
    await submitChunks({ companyId: 'c', records: [{ email: 'a@x.example' }], ingestionRunId: 'r', post });
    await submitChunks({ companyId: 'c', records: [{ email: 'a@x.example' }], ingestionRunId: 'r', importFile: { fileName: null, batchRef: null }, post });
    expect(bodies.map((b) => 'importFile' in b)).toEqual([false, false]);
  });
});

describe('5 - the guard is unchanged: an ignored opt-out heading column is still refused', () => {
  it('Unsubscribe ignored -> heading block, not overridable', () => {
    const blocks = contactPreferenceBlocks(
      { headers: ['Email', 'Unsubscribe'], rows: [['ada@example.com', 'yes']] },
      { Email: 'email', Unsubscribe: null },
    );
    expect(blocks).toEqual([expect.objectContaining({ sourceField: 'Unsubscribe', reason: 'heading', overridable: false })]);
  });

  it('CONTROL: mapped to a restriction it is not blocked', () => {
    expect(contactPreferenceBlocks(
      { headers: ['Email', 'Unsubscribe'], rows: [['ada@example.com', 'yes']] },
      { Email: 'email', Unsubscribe: 'optOut' },
    )).toEqual([]);
  });
});
