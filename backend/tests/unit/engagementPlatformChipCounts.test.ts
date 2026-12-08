/**
 * Engagement redesign C1: per-platform chip counts come from the UNCUT Messages / Reactions lists, keyed by ONE slug
 * normaliser shared with the chips (x and twitter land on one chip).
 */
import {
  chipSlug,
  countPlatformChips,
  filterThreadsByChip,
} from '../../../lib/engagement/platformChipCounts';
import { NEEDS_RESPONSE_VISIBLE_LIMIT } from '../../../lib/engagement/queueRules';

type T = { thread_id: string; platform: string };
const mk = (n: number, platform: string, prefix = platform): T[] =>
  Array.from({ length: n }, (_, i) => ({ thread_id: `${prefix}-${i}`, platform }));

describe('platform chip counts (C1)', () => {
  it('counts every waiting message, not the 10 that are displayed', () => {
    const messages = mk(25, 'linkedin');
    const counts = countPlatformChips(messages, []);
    expect(counts.byPlatform.linkedin).toEqual({ messages: 25, reactions: 0 });
    expect(counts.all).toEqual({ messages: 25, reactions: 0 });
    // control: counting the displayed (cut) list - what the tabs did - says 10
    const cutCount = countPlatformChips(messages.slice(0, NEEDS_RESPONSE_VISIBLE_LIMIT), []);
    expect(cutCount.byPlatform.linkedin.messages).toBe(10);
  });

  it('puts x and twitter threads on ONE chip', () => {
    const counts = countPlatformChips([...mk(2, 'x'), ...mk(3, 'twitter')], mk(1, 'X', 'x2'));
    expect(counts.byPlatform.twitter).toEqual({ messages: 5, reactions: 1 });
    expect(counts.byPlatform.x).toBeUndefined();
    expect(chipSlug('X')).toBe('twitter');
    expect(chipSlug(' LinkedIn ')).toBe('linkedin');
  });

  it('a platform with no threads has no entry (the chip shows 0)', () => {
    const counts = countPlatformChips(mk(1, 'linkedin'), []);
    expect(counts.byPlatform.facebook).toBeUndefined();
    expect(counts.all).toEqual({ messages: 1, reactions: 0 });
  });

  it('threads with no platform are counted in All only', () => {
    const noPlatform: T[] = [{ thread_id: 'a', platform: '' }];
    const counts = countPlatformChips(noPlatform, []);
    expect(counts.all.messages).toBe(1);
    expect(Object.keys(counts.byPlatform)).toEqual([]);
  });

  it('filters by chip with the same normaliser; "all" keeps everything', () => {
    const items = [...mk(1, 'x'), ...mk(1, 'twitter'), ...mk(1, 'linkedin')];
    expect(filterThreadsByChip(items, 'twitter').map((t) => t.thread_id)).toEqual(['x-0', 'twitter-0']);
    expect(filterThreadsByChip(items, 'x')).toHaveLength(2);
    expect(filterThreadsByChip(items, 'all')).toHaveLength(3);
    expect(filterThreadsByChip(items, 'facebook')).toHaveLength(0);
  });
});
