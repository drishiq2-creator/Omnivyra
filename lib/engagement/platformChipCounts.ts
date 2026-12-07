/**
 * Engagement redesign (owner 2026-12-07): the chip row on /engagement - "All" plus one chip per connected platform,
 * each with its Messages / Reactions count.
 *
 * The counts come from the FULL Messages and Reactions lists (queueRules), never from the displayed list: the
 * displayed Messages list is cut to NEEDS_RESPONSE_VISIBLE_LIMIT, and counting that cut list made 25 waiting messages
 * read as 10. The inbox is fetched once without a platform filter, so selecting one chip never zeroes the others.
 *
 * ONE slug normaliser (utils/platformIcons normalizePlatform: x -> twitter) for the chips, the counts and the filter,
 * so an X thread can never land on a chip that shows 0.
 */
import { normalizePlatform } from '@/utils/platformIcons';

export const ALL_CHIP = 'all';

export function chipSlug(platform: string | null | undefined): string {
  return normalizePlatform(platform ?? '');
}

export type ChipCount = { messages: number; reactions: number };

export type PlatformChipCounts = {
  all: ChipCount;
  byPlatform: Record<string, ChipCount>;
};

type HasPlatform = { platform?: string | null };

export function countPlatformChips(messages: readonly HasPlatform[], reactions: readonly HasPlatform[]): PlatformChipCounts {
  const byPlatform: Record<string, ChipCount> = {};
  const add = (thread: HasPlatform, key: keyof ChipCount) => {
    const slug = chipSlug(thread.platform);
    if (!slug) return;
    const cell = byPlatform[slug] ?? { messages: 0, reactions: 0 };
    cell[key] += 1;
    byPlatform[slug] = cell;
  };
  for (const t of messages) add(t, 'messages');
  for (const t of reactions) add(t, 'reactions');
  return { all: { messages: messages.length, reactions: reactions.length }, byPlatform };
}

export function filterThreadsByChip<T extends HasPlatform>(items: readonly T[], chip: string): T[] {
  if (!chip || chip === ALL_CHIP) return [...items];
  const wanted = chipSlug(chip);
  return items.filter((t) => chipSlug(t.platform) === wanted);
}
