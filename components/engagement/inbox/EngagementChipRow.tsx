/**
 * Engagement redesign C8: the chip row - "All" plus one chip per connected platform (lib/engagement/engagementChips),
 * each with its Messages / Reactions counts (lib/engagement/platformChipCounts, from the FULL lists). A chip that
 * needs attention carries a small warning dot linking to that platform's settings page. The dot is a separate link
 * next to the chip button (never a link nested in a button).
 */
import React from 'react';
import PlatformIcon from '@/components/ui/PlatformIcon';
import { getPlatformLabel } from '@/utils/platformIcons';
import { ALL_CHIP, chipSlug, type PlatformChipCounts } from '@/lib/engagement/platformChipCounts';
import { CHIP_ATTENTION_TEXT, type EngagementChip } from '@/lib/engagement/engagementChips';

function countLabel(label: string, messages: number, reactions: number, lowerBound: boolean): string {
  const atLeast = lowerBound ? 'at least ' : '';
  return `${label}: ${atLeast}${messages} message${messages === 1 ? '' : 's'}, ${atLeast}${reactions} reaction${reactions === 1 ? '' : 's'}`;
}

/** G N-1: a count from a truncated inbox read is a lower bound: "12+". */
export function formatQueueCount(n: number, lowerBound: boolean): string {
  return lowerBound ? `${n}+` : String(n);
}

export function EngagementChipRow({ chips, counts, selected, onSelect, countsAreLowerBound = false }: {
  chips: EngagementChip[];
  counts: PlatformChipCounts;
  selected: string;
  onSelect: (platform: string) => void;
  /** G N-1: the inbox read hit its 500-thread limit. */
  countsAreLowerBound?: boolean;
}) {
  const selectedSlug = selected === ALL_CHIP ? ALL_CHIP : chipSlug(selected);
  const items = [{ slug: ALL_CHIP, attention: null } as EngagementChip, ...chips];
  return (
    <div role="group" aria-label="Platforms" className="flex flex-wrap items-center gap-2" data-testid="engagement-chips">
      {items.map(({ slug, attention }) => {
        const label = slug === ALL_CHIP ? 'All' : getPlatformLabel(slug) || slug;
        const c = slug === ALL_CHIP ? counts.all : (counts.byPlatform[slug] ?? { messages: 0, reactions: 0 });
        const active = selectedSlug === slug;
        return (
          <span key={slug} className="inline-flex items-center gap-1" data-testid={`chip-${slug}`}>
            <button
              type="button"
              onClick={() => onSelect(slug)}
              aria-pressed={active}
              aria-label={countLabel(label, c.messages, c.reactions, countsAreLowerBound)}
              className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm font-medium transition ${active ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'}`}
            >
              {slug !== ALL_CHIP ? <PlatformIcon platform={slug} size={14} /> : null}
              <span>{label}</span>
              <span data-testid={`chip-count-${slug}`} className={`text-xs ${active ? 'text-slate-200' : 'text-slate-500'}`}>
                {formatQueueCount(c.messages, countsAreLowerBound)} · {formatQueueCount(c.reactions, countsAreLowerBound)}
              </span>
            </button>
            {attention ? (
              <a
                href={attention.href}
                data-testid={`chip-attention-${slug}`}
                data-reason={attention.reason}
                title={CHIP_ATTENTION_TEXT[attention.reason]}
                aria-label={`${label}: ${CHIP_ATTENTION_TEXT[attention.reason]}. Open ${label} settings`}
                className="inline-block h-2.5 w-2.5 rounded-full bg-amber-500 ring-2 ring-white hover:bg-amber-600"
              />
            ) : null}
          </span>
        );
      })}
    </div>
  );
}
