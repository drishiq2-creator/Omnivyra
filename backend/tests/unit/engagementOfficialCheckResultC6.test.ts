/**
 * Engagement redesign C6 (map 1j, owner defect): the official-API comment check always names its outcome.
 * "0 posts processed" used to read "no LinkedIn posts published" even when posts WERE published but none could be
 * checked (missing LinkedIn post id or linked account). The sync result's latestPublishedAt (posts[0].published_at
 * over the same 30-day window) tells the two apart; the overview's publishedPosts gives the count.
 */
import {
  deriveInboxSyncNotice,
  officialCheckResultText,
  OFFICIAL_CHECK_UNKNOWN_TEXT,
  type OfficialApiCheckState,
} from '../../../lib/engagement/inboxSyncNotice';

const done = (processedPosts: number, latestPublishedAt: string | null | undefined, extra: Partial<{ ingestedComments: number; failedPosts: number }> = {}): OfficialApiCheckState => ({
  status: 'done', processedPosts, ingestedComments: extra.ingestedComments ?? 0, failedPosts: extra.failedPosts ?? 0, latestPublishedAt,
});

describe('officialCheckResultText', () => {
  it('(a) nothing published: says so, and that there is nothing to check', () => {
    expect(officialCheckResultText(done(0, null), 0))
      .toBe('No LinkedIn posts published from Omnivyra in the last 30 days, so there are no comments to check.');
    // the overview count is not needed: the sync result alone says nothing was published
    expect(officialCheckResultText(done(0, null))).toMatch(/^No LinkedIn posts published/);
  });

  it('(b) published but none checkable: NOT "nothing published" (the defect)', () => {
    const t = officialCheckResultText(done(0, '2026-12-05T10:00:00.000Z'), 3);
    expect(t).toBe('3 LinkedIn posts published from Omnivyra in the last 30 days, but none can be checked (missing LinkedIn post id or account).');
    expect(t).not.toMatch(/^No LinkedIn posts published/);
    expect(officialCheckResultText(done(0, '2026-12-05T10:00:00.000Z'), 1)).toMatch(/^1 LinkedIn post published/);
    expect(officialCheckResultText(done(0, '2026-12-05T10:00:00.000Z'))).toMatch(/^Posts were published from Omnivyra .* none can be checked/);
  });

  it('(b) without the sync field, the overview count decides; with neither, no reason is invented', () => {
    expect(officialCheckResultText(done(0, undefined), 2)).toMatch(/^2 LinkedIn posts published .* none can be checked/);
    expect(officialCheckResultText(done(0, undefined), 0)).toMatch(/^No LinkedIn posts published/);
    expect(officialCheckResultText(done(0, undefined))).toBe('No LinkedIn posts were checked.');
  });

  it('(c) checked: posts, comments, and unreadable posts', () => {
    expect(officialCheckResultText(done(3, '2026-12-05T10:00:00.000Z', { ingestedComments: 0 }))).toBe('3 posts checked, 0 comments stored.');
    expect(officialCheckResultText(done(1, 'x', { ingestedComments: 1, failedPosts: 1 }))).toBe('1 post checked, 1 comment stored, 1 post could not be read.');
  });

  it('(d) failed / unknown / running / not run', () => {
    expect(officialCheckResultText({ status: 'failed', message: 'Forbidden' })).toBe('Last check failed: Forbidden');
    expect(officialCheckResultText({ status: 'unknown' })).toBe(OFFICIAL_CHECK_UNKNOWN_TEXT);
    expect(officialCheckResultText({ status: 'running' })).toBe('Checking comments on your published LinkedIn posts…');
    expect(officialCheckResultText({ status: 'not_run' })).toBeNull();
  });

  it('the inbox notice line uses the same outcome (b is no longer "no posts published")', () => {
    const line = (check: OfficialApiCheckState) => deriveInboxSyncNotice({
      suspended: true, trust: { status: 'idle', lastSyncedAt: null, message: null }, linkedInConnection: 'connected',
      officialApiCheck: check, officialApiCheckAvailable: true,
    }).lines.find((l) => l.key === 'official_api')!.text;
    expect(line(done(0, '2026-12-05T10:00:00.000Z'))).toBe('Last check: posts were published from Omnivyra in the last 30 days, but none can be checked (missing LinkedIn post id or account).');
    expect(line(done(0, null))).toBe('Last check: no LinkedIn posts published from Omnivyra in the last 30 days, so there are no comments to check.');
    expect(line(done(2, 'x', { ingestedComments: 4 }))).toBe('Last check: 2 posts checked, 4 comments stored.');
  });
});
