/**
 * PlatformTabs — platform tabs with activity indicators.
 * Displays actionable_threads badge, high_priority_threads indicator.
 * Color: high_priority > 0 → red; actionable > 0 → amber.
 * Uses dynamic platforms from company integrations when provided; otherwise shows All only.
 */

import React from 'react';
import PlatformIcon from '@/components/ui/PlatformIcon';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { getPlatformLabel } from '@/utils/platformIcons';
import type { PlatformCounts } from '@/hooks/usePlatformCounts';
import type { PlatformWorkItem } from '@/hooks/useWorkQueue';
import { VERIFIED_ENGAGEMENT_PLATFORMS } from '@/lib/engagementCapabilities';

/** Canonical order for known platforms when displayed dynamically. */
const PLATFORM_ORDER = [
  'linkedin',
  'twitter',
  'instagram',
  'facebook',
  'youtube',
  'reddit',
  'pinterest',
  'tiktok',
  'threads',
] as const;

function normalizeToCanonicalSlug(p: string): string {
  const lower = (p || '').toLowerCase().trim();
  if (lower === 'x') return 'twitter';
  return lower || 'unknown';
}

function buildTabItems(integratedPlatforms: string[]): Array<{ slug: string; label: string }> {
  const allTab = { slug: 'all', label: 'All' };
  if (!integratedPlatforms.length) return [allTab];
  const normalized = [
    ...new Set(
      integratedPlatforms
        .map(normalizeToCanonicalSlug)
        .filter((s) => s !== 'unknown')
    ),
  ];
  const ordered = normalized.sort((a, b) => {
    const ia = PLATFORM_ORDER.indexOf(a as typeof PLATFORM_ORDER[number]);
    const ib = PLATFORM_ORDER.indexOf(b as typeof PLATFORM_ORDER[number]);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });
  return [allTab, ...ordered.map((slug) => ({ slug, label: getPlatformLabel(slug) || slug }))];
}

/**
 * UAT-05 (owner 2026-12-03): the badge on a tab that is not a working inbox. "Connected, no inbox" is not a problem
 * (the account is connected; the Engagement Center has no verified reply / like / DM there), so it is neutral; the
 * states that need the user stay amber.
 */
const TAB_CONNECTION_BADGE: Record<'reconnect' | 'not_connected' | 'supported_not_connected' | 'connected_no_inbox' | 'not_yet_verified' | 'unverified_not_connected', { text: string; title: string; cls: string }> = {
  reconnect: { text: 'Reconnect', title: 'The platform stopped accepting the saved sign-in.', cls: 'bg-amber-100 text-amber-800' },
  not_connected: { text: 'Not connected', title: 'No account is connected for this company.', cls: 'bg-amber-100 text-amber-800' },
  supported_not_connected: { text: 'Not connected', title: 'No account is connected for this company.', cls: 'bg-amber-100 text-amber-800' },
  // G-UAT-D1 D-W1 (owner): the caveat for an inbox platform with no recorded successful operation (D-E2-1).
  not_yet_verified: { text: 'Not yet verified', title: 'Comments may not be collected until this platform\'s app approval is confirmed.', cls: 'bg-amber-50 text-amber-700' },
  unverified_not_connected: { text: 'Not connected · not yet verified', title: 'No account is connected for this company. Comments may not be collected until this platform\'s app approval is confirmed.', cls: 'bg-amber-100 text-amber-800' },
  connected_no_inbox: { text: 'Connected, no inbox', title: 'Connected for this company, but the Engagement Center cannot read or answer conversations on this platform.', cls: 'bg-slate-100 text-slate-600' },
};

function getTierColor(tier: 'high' | 'medium' | 'low'): string {
  if (tier === 'high') return 'border-l-red-500';
  if (tier === 'medium') return 'border-l-amber-500';
  return 'border-l-transparent';
}

function getBadgeAccent(work?: PlatformWorkItem): string {
  if (!work) return 'border-l-transparent';
  if (work.high_priority_threads > 0) return 'border-l-red-500';
  if (work.actionable_threads > 0) return 'border-l-amber-500';
  return 'border-l-transparent';
}

function getAggregateCounts(counts: PlatformCounts, workPlatforms?: PlatformWorkItem[]): {
  thread_count: number;
  unread_count: number;
  max_priority_tier: 'high' | 'medium' | 'low';
  actionable_threads: number;
  high_priority_threads: number;
} {
  const list = Object.values(counts);
  const threadCount = list.reduce((s, x) => s + (x?.thread_count ?? 0), 0);
  const unreadCount = list.reduce((s, x) => s + (x?.unread_count ?? 0), 0);
  const hasHigh = list.some((x) => x?.max_priority_tier === 'high');
  const hasMedium = list.some((x) => x?.max_priority_tier === 'medium');
  const maxTier: 'high' | 'medium' | 'low' = hasHigh ? 'high' : hasMedium ? 'medium' : 'low';
  const actionableTotal = (workPlatforms ?? []).reduce((s, w) => s + (w.actionable_threads ?? 0), 0);
  const highPriTotal = (workPlatforms ?? []).reduce((s, w) => s + (w.high_priority_threads ?? 0), 0);
  return {
    thread_count: threadCount,
    unread_count: unreadCount,
    max_priority_tier: maxTier,
    actionable_threads: actionableTotal,
    high_priority_threads: highPriTotal,
  };
}

/** Fallback when no integrations prop is passed: only platforms that have at
 *  least one verified engagement action. No "coming soon" placeholders. */
const FALLBACK_PLATFORM_SLUGS = [...VERIFIED_ENGAGEMENT_PLATFORMS];

export interface PlatformTabsProps {
  counts: PlatformCounts;
  selectedPlatform: string;
  onSelectPlatform: (platform: string) => void;
  workQueue?: { platforms: PlatformWorkItem[] };
  /** Configured platform slugs for company. When provided, only these + All shown. When empty [], only All. */
  platforms?: string[];
  /**
   * UAT-001: platforms shown as a tab although they are not connected - 'reconnect' (the provider rejected the saved
   * sign-in) or 'not_connected'. The tab carries a visible badge so it never reads as a working connection.
   */
  connectionState?: Record<string, 'reconnect' | 'not_connected' | 'supported_not_connected' | 'connected_no_inbox' | 'not_yet_verified' | 'unverified_not_connected'>;
  loading?: boolean;
  className?: string;
}

export const PlatformTabs = React.memo(function PlatformTabs({
  counts,
  selectedPlatform,
  onSelectPlatform,
  workQueue,
  platforms: integratedPlatforms,
  connectionState,
  loading = false,
  className = '',
}: PlatformTabsProps) {
  const workByPlatform = new Map((workQueue?.platforms ?? []).map((p) => [p.platform, p]));
  const platformsToShow =
    integratedPlatforms !== undefined ? integratedPlatforms : FALLBACK_PLATFORM_SLUGS;
  const tabItems = buildTabItems(platformsToShow);

  return (
    <div className={className}>
      <Tabs value={selectedPlatform} onValueChange={onSelectPlatform}>
        <TabsList className="flex flex-wrap gap-1 h-auto p-1">
          {tabItems.map(({ slug, label }) => {
            const c = slug && slug !== 'all'
              ? (counts[slug] ?? { thread_count: 0, unread_count: 0, max_priority_tier: 'low' as const })
              : getAggregateCounts(counts, workQueue?.platforms);
            const work = slug && slug !== 'all' ? workByPlatform.get(slug) : undefined;
            const agg = slug === 'all' ? getAggregateCounts(counts, workQueue?.platforms) : null;
            const workItem = work ?? (agg ? { actionable_threads: agg.actionable_threads, high_priority_threads: agg.high_priority_threads } : undefined);
            const accentColor = workItem ? getBadgeAccent(workItem as PlatformWorkItem) : getTierColor(c.max_priority_tier);
            const isActive = selectedPlatform === slug;
            const actionable = (workItem as { actionable_threads?: number })?.actionable_threads ?? 0;
            return (
              <TabsTrigger
                key={slug}
                value={slug}
                className={`flex items-center gap-2 px-3 py-2 border-l-2 ${isActive ? accentColor : 'border-l-transparent'}`}
              >
                {slug && slug !== 'all' ? <PlatformIcon platform={slug} size={14} /> : null}
                <span>{label}</span>
                {connectionState?.[slug] ? (
                  <span
                    data-testid={`tab-connection-${slug}`}
                    data-state={connectionState[slug]}
                    title={TAB_CONNECTION_BADGE[connectionState[slug]].title}
                    className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${TAB_CONNECTION_BADGE[connectionState[slug]].cls}`}
                  >
                    {TAB_CONNECTION_BADGE[connectionState[slug]].text}
                  </span>
                ) : null}
                {c.thread_count > 0 && (
                  <span className="text-xs text-slate-500">({c.thread_count})</span>
                )}
                {actionable > 0 && (
                  <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] text-[10px] font-bold text-white bg-amber-500 rounded-full px-1">
                    {actionable > 99 ? '99+' : actionable}
                  </span>
                )}
                {c.unread_count > 0 && actionable === 0 && (
                  <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] text-[10px] font-bold text-white bg-blue-500 rounded-full px-1">
                    {c.unread_count > 99 ? '99+' : c.unread_count}
                  </span>
                )}
              </TabsTrigger>
            );
          })}
        </TabsList>
      </Tabs>
      {loading && <div className="h-1 bg-slate-100 rounded animate-pulse mt-2" />}
    </div>
  );
});
