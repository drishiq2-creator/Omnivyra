/**
 * TH-01 (HP-3) Threads reply normaliser. MOCKED: every input is a fixture
 * built from the documented reply fields (developers.facebook.com/documentation/
 * threads/retrieve-and-manage-replies/replies-and-conversations, read
 * 2026-12-09). Nothing here proves live Threads behaviour.
 */
import {
  normaliseThreadsReply,
  normaliseThreadsReplies,
  normaliseThreadsCommentsForScheduledPost,
  parseThreadsTimestamp,
  THREADS_REPLY_FIELDS,
} from '../../services/engagement/threadsCommentNormaliser';

const ROOT = '18000000000000001';

const reply = (over: Record<string, unknown> = {}) => ({
  id: '18000000000000101',
  text: 'Great post',
  username: 'jane.doe_1',
  permalink: 'https://www.threads.com/@jane.doe_1/post/AbC',
  timestamp: '2026-12-01T10:15:30+0000',
  media_type: 'TEXT_POST',
  has_replies: false,
  is_reply: true,
  is_reply_owned_by_me: false,
  root_post: { id: ROOT },
  replied_to: { id: ROOT },
  hide_status: 'NOT_HUSHED',
  ...over,
});

describe('threadsCommentNormaliser (mocked fixtures)', () => {
  it('maps a top-level reply to the normalised row', () => {
    const row = normaliseThreadsReply(reply(), ROOT);
    expect(row).toEqual({
      platform: 'threads',
      platform_comment_id: '18000000000000101',
      root_platform_post_id: ROOT,
      parent_platform_id: ROOT,
      is_nested: false,
      author_name: 'jane.doe_1',
      author_username: 'jane.doe_1',
      author_profile_url: 'https://www.threads.com/@jane.doe_1',
      content: 'Great post',
      media_type: 'TEXT_POST',
      permalink: 'https://www.threads.com/@jane.doe_1/post/AbC',
      platform_created_at: '2026-12-01T10:15:30.000Z',
      has_replies: false,
      is_own_reply: false,
      hide_status: 'NOT_HUSHED',
      is_hidden: false,
    });
  });

  it('marks a reply to a reply as nested, with its direct parent', () => {
    const row = normaliseThreadsReply(reply({ id: '102', replied_to: { id: '18000000000000101' } }), ROOT)!;
    expect(row.parent_platform_id).toBe('18000000000000101');
    expect(row.root_platform_post_id).toBe(ROOT);
    expect(row.is_nested).toBe(true);
  });

  it('prefers the provider root_post over the caller root, and works with no caller root (native-post path)', () => {
    expect(normaliseThreadsReply(reply(), 'other-root')!.root_platform_post_id).toBe(ROOT);
    expect(normaliseThreadsReply(reply())!.root_platform_post_id).toBe(ROOT);
    const noRoot = normaliseThreadsReply(reply({ root_post: undefined, replied_to: undefined }))!;
    expect(noRoot.root_platform_post_id).toBeNull();
    expect(noRoot.is_nested).toBe(false);
  });

  it('drops a reply without an id; keeps a media-only reply with empty content', () => {
    expect(normaliseThreadsReply(reply({ id: undefined }), ROOT)).toBeNull();
    expect(normaliseThreadsReply(reply({ id: '  ' }), ROOT)).toBeNull();
    expect(normaliseThreadsReply(null, ROOT)).toBeNull();
    const media = normaliseThreadsReply(reply({ text: undefined, media_type: 'IMAGE' }), ROOT)!;
    expect(media.content).toBe('');
    expect(media.media_type).toBe('IMAGE');
  });

  it('never invents counts: like_count and reply_count are absent from the ingest row', () => {
    const [row] = normaliseThreadsCommentsForScheduledPost('sp-1', 'threads', { data: [reply({ has_replies: true })] }, ROOT);
    expect(row).not.toHaveProperty('like_count');
    expect(row).not.toHaveProperty('reply_count');
    // control: the neutral row carries the provider's boolean, not a number
    expect(normaliseThreadsReply(reply({ has_replies: true }), ROOT)!.has_replies).toBe(true);
  });

  it('keeps hidden/blocked/restricted replies, flagged, never silently discarded', () => {
    for (const s of ['HIDDEN', 'COVERED', 'BLOCKED', 'RESTRICTED']) {
      const row = normaliseThreadsReply(reply({ hide_status: s }), ROOT)!;
      expect(row.is_hidden).toBe(true);
      expect(row.hide_status).toBe(s);
    }
    for (const s of ['NOT_HUSHED', 'UNHUSHED']) {
      expect(normaliseThreadsReply(reply({ hide_status: s }), ROOT)!.is_hidden).toBe(false);
    }
  });

  it('does not build a profile URL from an unsafe username', () => {
    const row = normaliseThreadsReply(reply({ username: 'evil/../x?y=1' }), ROOT)!;
    expect(row.author_username).toBe('evil/../x?y=1');
    expect(row.author_profile_url).toBeNull();
    const anon = normaliseThreadsReply(reply({ username: undefined }), ROOT)!;
    expect(anon.author_name).toBe('Unknown');
    expect(anon.author_profile_url).toBeNull();
  });

  it('parses the Meta +0000 offset; an unparseable timestamp is null, never "now"', () => {
    expect(parseThreadsTimestamp('2026-12-01T10:15:30+0000')).toBe('2026-12-01T10:15:30.000Z');
    expect(parseThreadsTimestamp('2026-12-01T15:45:30+0530')).toBe('2026-12-01T10:15:30.000Z');
    expect(parseThreadsTimestamp('not a date')).toBeNull();
    expect(parseThreadsTimestamp(undefined)).toBeNull();
  });

  it('accepts a page or a bare array, ignores non-arrays, and dedupes by id', () => {
    expect(normaliseThreadsReplies({ data: [reply(), reply(), reply({ id: '2' })] }, ROOT).map((r) => r.platform_comment_id))
      .toEqual(['18000000000000101', '2']);
    expect(normaliseThreadsReplies([reply()], ROOT)).toHaveLength(1);
    expect(normaliseThreadsReplies({ data: 'x' }, ROOT)).toEqual([]);
    expect(normaliseThreadsReplies(null, ROOT)).toEqual([]);
  });

  it('maps to IngestCommentRow for the scheduled-post dispatch (3-argument call works)', () => {
    expect(normaliseThreadsCommentsForScheduledPost('sp-1', 'threads', { data: [reply()] })).toEqual([
      {
        scheduled_post_id: 'sp-1',
        platform_comment_id: '18000000000000101',
        platform: 'threads',
        author_name: 'jane.doe_1',
        author_username: 'jane.doe_1',
        author_profile_url: 'https://www.threads.com/@jane.doe_1',
        author_avatar_url: null,
        content: 'Great post',
        platform_created_at: '2026-12-01T10:15:30.000Z',
      },
    ]);
  });

  it('requests every field the normaliser reads', () => {
    for (const f of ['id', 'text', 'username', 'timestamp', 'replied_to', 'root_post', 'hide_status', 'has_replies']) {
      expect(THREADS_REPLY_FIELDS).toContain(f);
    }
  });
});
