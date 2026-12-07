/**
 * InboxHeader - the /engagement header after the owner's 2026-12-07 redesign (C8): a plain title, a small refresh icon
 * (D6), the "couldn't load your connected platforms" line (read failure is never "nothing connected"), and the chip
 * row. No explanation text, metric pills, extension card, operations panels or health strip: those live on the
 * per-platform settings pages (/settings/integrations/[platform]). The extension's pairing machinery stays mounted
 * in InboxDashboard with nothing rendered here (map 4a).
 *
 * Pure presentational. NO data fetching, NO business logic.
 */
import React from 'react';
import { EngagementChipRow } from '@/components/engagement/inbox/EngagementChipRow';
import type { EngagementChip } from '@/lib/engagement/engagementChips';
import type { PlatformChipCounts } from '@/lib/engagement/platformChipCounts';

export interface InboxHeaderProps {
  chips: EngagementChip[];
  counts: PlatformChipCounts;
  selectedPlatform: string;
  onSelectPlatform: (platform: string) => void;
  /** The connected-platform read failed: the chips are NOT the company's real platform list. */
  platformsReadError: string | null;
  onRetryPlatforms: () => void;
  refreshDisabled: boolean;
  onRefresh: () => void;
  /** Owner 2026-12-07: the settings gear next to refresh (engagementSettingsTarget). */
  settingsHref: string;
  /** G N-1: the inbox read hit its limit; the chip counts are lower bounds. */
  countsAreLowerBound?: boolean;
}

export const InboxHeader = React.memo(function InboxHeader({
  chips,
  counts,
  selectedPlatform,
  onSelectPlatform,
  platformsReadError,
  onRetryPlatforms,
  refreshDisabled,
  onRefresh,
  settingsHref,
  countsAreLowerBound = false,
}: InboxHeaderProps) {
  return (
    <header className="shrink-0 border-b border-slate-200 bg-white px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-lg font-semibold text-slate-900">Engagement</h1>
        <div className="flex items-center gap-2">
          <a
            href={settingsHref}
            aria-label="Platform settings"
            title="Platform settings"
            data-testid="engagement-settings"
            className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 transition hover:bg-slate-50"
          >
            <svg viewBox="0 0 20 20" aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="10" cy="10" r="2.6" />
              <path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M4.7 15.3l1.4-1.4M13.9 6.1l1.4-1.4" />
            </svg>
          </a>
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshDisabled}
            aria-label="Refresh"
            title="Refresh"
            data-testid="engagement-refresh"
            className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <svg viewBox="0 0 20 20" aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M16.5 10a6.5 6.5 0 1 1-1.9-4.6" />
              <path d="M16.5 3.5v3.2h-3.2" />
            </svg>
          </button>
        </div>
      </div>

      {platformsReadError ? (
        <div role="alert" className="mt-2 flex flex-wrap items-center gap-3 text-sm text-red-900">
          <span>We couldn&apos;t load your connected platforms, so the platform list below may be incomplete.</span>
          <button type="button" onClick={onRetryPlatforms} className="rounded-full border border-red-200 bg-white px-3 py-1 text-xs font-medium text-red-900 hover:bg-red-100">
            Retry
          </button>
        </div>
      ) : null}

      <div className="mt-3">
        <EngagementChipRow chips={chips} counts={counts} selected={selectedPlatform} onSelect={onSelectPlatform} countsAreLowerBound={countsAreLowerBound} />
      </div>
    </header>
  );
});
