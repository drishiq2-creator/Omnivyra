/**
 * Engagement redesign - owner queue rules 2026-12-07 (identical for all 7 platforms):
 *  - Messages: shown while the other party wrote last and no reply was confirmed; hidden once replied; shown again
 *    when the other party writes again (pinned here, existing behaviour).
 *  - Reactions: comment, reply and mention (every stored reaction-like message_type).
 *  - "Seen" (first company-admin view, per thread + latest message): a skipped message stays 2 days from first_seen_at,
 *    then drops; a seen reaction is never shown again in a later view; a NEW latest message is a new key (shown again,
 *    clock restarts). No seen answer (absent table / read error) = shown, never hidden.
 */
import {
  REACTION_MESSAGE_TYPES,
  SKIPPED_MESSAGE_VISIBLE_MS,
  hiddenBySeen,
  isNeedsResponseThread,
  isPeopleReactionThread,
  isReactionMessageType,
  queueKindOf,
  seenKeyOf,
} from '../../../lib/engagement/queueRules';

const NOW = Date.parse('2026-12-07T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const HOUR = 60 * 60 * 1000;
const PLATFORMS = ['linkedin', 'twitter', 'facebook', 'instagram', 'youtube', 'reddit', 'pinterest'];

describe('messages: replied hides, a new message from the other party re-shows (pinned)', () => {
  it.each(PLATFORMS)('%s', (platform) => {
    const incoming = { platform, latest_message_type: 'direct_message', latest_message_direction: 'incoming', latest_message_time: iso(NOW - HOUR) };
    expect(isNeedsResponseThread(incoming, NOW)).toBe(true);
    // replied: our message is now the latest
    expect(isNeedsResponseThread({ ...incoming, latest_message_direction: 'outgoing', latest_message_author_self: true }, NOW)).toBe(false);
    // replied through Omnivyra and confirmed
    expect(isNeedsResponseThread({ ...incoming, has_completed_outbound_action: true }, NOW)).toBe(false);
    // the other party writes again: their message is the latest, the confirmed action no longer covers it
    expect(isNeedsResponseThread({ ...incoming, latest_message_time: iso(NOW - 1000) }, NOW)).toBe(true);
  });
});

describe('reactions include every stored reaction-like type', () => {
  it('comment, reply and mention are reactions; DMs and unknown types are not', () => {
    expect([...REACTION_MESSAGE_TYPES].sort()).toEqual(['comment', 'mention', 'reply']);
    expect(isReactionMessageType('reply')).toBe(true);
    expect(isReactionMessageType('MENTION')).toBe(true);
    expect(isReactionMessageType('dm')).toBe(false);
    expect(isReactionMessageType('direct_message')).toBe(false);
    expect(isReactionMessageType(null)).toBe(false);
  });

  it.each(['comment', 'reply', 'mention'])('a %s from someone else is a reaction', (type) => {
    const thread = { latest_message_type: type, latest_message_direction: 'incoming', latest_message_time: iso(NOW - HOUR) };
    expect(isPeopleReactionThread(thread, NOW)).toBe(true);
    expect(isNeedsResponseThread(thread, NOW)).toBe(false);
    // our own reply on top hides it
    expect(isPeopleReactionThread({ ...thread, latest_message_author_self: true }, NOW)).toBe(false);
  });

  it('queueKindOf names the list a thread belongs to', () => {
    expect(queueKindOf({ latest_message_type: 'dm' })).toBe('message');
    expect(queueKindOf({ latest_message_type: 'mention' })).toBe('reaction');
    expect(queueKindOf({ latest_message_type: 'image' })).toBeNull();
  });
});

describe('seen key is per thread AND latest message', () => {
  it('uses the latest message id, falls back to its time, and changes when a new message arrives', () => {
    expect(seenKeyOf({ latest_message_id: 'm1', latest_message_time: iso(NOW) })).toBe('id:m1');
    expect(seenKeyOf({ latest_message_id: null, latest_message_time: iso(NOW) })).toBe(`time:${iso(NOW)}`);
    expect(seenKeyOf({ latest_message_id: null, latest_message_time: null })).toBeNull();
    expect(seenKeyOf({ latest_message_id: 'm2' })).not.toBe(seenKeyOf({ latest_message_id: 'm1' }));
  });
});

describe('hiddenBySeen', () => {
  it('a skipped message stays for 2 days from first_seen_at, then drops out', () => {
    expect(SKIPPED_MESSAGE_VISIBLE_MS).toBe(48 * HOUR);
    expect(hiddenBySeen('message', { firstSeenAt: iso(NOW - 47 * HOUR), seenBeforeThisView: true }, NOW)).toBe(false);
    expect(hiddenBySeen('message', { firstSeenAt: iso(NOW - 48 * HOUR), seenBeforeThisView: true }, NOW)).toBe(true);
    // control: never seen = shown regardless of age
    expect(hiddenBySeen('message', { firstSeenAt: null, seenBeforeThisView: false }, NOW)).toBe(false);
  });

  it('a seen reaction is hidden in a later view, but stays in the view that first saw it', () => {
    expect(hiddenBySeen('reaction', { firstSeenAt: iso(NOW - HOUR), seenBeforeThisView: true }, NOW)).toBe(true);
    expect(hiddenBySeen('reaction', { firstSeenAt: iso(NOW), seenBeforeThisView: false }, NOW)).toBe(false);
  });

  it('no seen answer (table absent, read failed, not loaded) never hides', () => {
    expect(hiddenBySeen('message', undefined, NOW)).toBe(false);
    expect(hiddenBySeen('reaction', undefined, NOW)).toBe(false);
    expect(hiddenBySeen('message', { firstSeenAt: 'not-a-date', seenBeforeThisView: true }, NOW)).toBe(false);
  });
});
