/**
 * InboxDashboard - top-level layout: PlatformTabs, ThreadList, ThreadView.
 */

import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { useRouter } from 'next/router';
import {
  NEEDS_RESPONSE_VISIBLE_LIMIT,
  selectNeedsResponseThreads,
  selectPeopleReactionThreads,
} from '@/lib/engagement/queueRules';
import { countPlatformChips, filterThreadsByChip } from '@/lib/engagement/platformChipCounts';
import { seenListKey, useThreadSeen } from '@/hooks/useThreadSeen';
import { ThreadList } from '@/components/engagement/ThreadList';
import { ThreadView } from '@/components/engagement/ThreadView';
import { AIEngagementAssistant } from '@/components/engagement/AIEngagementAssistant';
import { InboxLayout } from '@/components/engagement/inbox/InboxLayout';
import { InboxHeader } from '@/components/engagement/inbox/InboxHeader';
import { useEngagementInbox } from '@/hooks/useEngagementInbox';
import { usePlatformCounts } from '@/hooks/usePlatformCounts';
import { useWorkQueue } from '@/hooks/useWorkQueue';
import { useCompanyIntegrations } from '@/hooks/useCompanyIntegrations';
import { buildEngagementTabPlatforms } from '@/lib/engagement/engagementTabPlatforms';
import { useEngagementMessages } from '@/hooks/useEngagementMessages';
import { useReply } from '@/hooks/useReply';
import {
  useBrowserAssistState,
  useBrowserAssistData,
  useBrowserAssistHandlers,
  useBrowserAssistEffects,
  extensionPanelAuth,
} from '@/hooks/useBrowserAssist';
import { useInboxOrchestrator } from '@/hooks/useInboxOrchestrator';
import { InboxSyncNoticeCard } from '@/components/engagement/inbox/InboxSyncNoticeCard';
import { linkedInConnectionFromList } from '@/lib/engagement/inboxSyncNotice';
import type { InboxThread } from '@/hooks/useEngagementInbox';
import { normalizePlatform } from '@/utils/platformIcons';
import { resolveEngagementCapability } from '@/lib/engagementCapabilities';
import type { ThreadQueueGroup } from './threadQueueModel';
import {
  filterThreadsForQueue,
  getThreadQueueCounts,
} from './threadQueueModel';
import {
  EXTENSION_SYNC_PLATFORM_SET,
  GENERIC_BROWSER_ASSIST_PLATFORM_SET,
} from './inbox/helpers';
import {
  likeEngagementMessage,
} from '@/features/engagement/data/engagement.api';

export interface InboxDashboardProps {
  organizationId: string;
  /** Current operator's user id — drives the "Assigned to me" filter and the
   *  per-thread assignment / reply-lock collaboration UI. */
  actingUserId?: string;
  className?: string;
}

function InboxDashboardComponent({
  organizationId,
  actingUserId = '',
  className = '',
}: InboxDashboardProps) {
  const router = useRouter();
  // Phase 35-D-5a + 5b + 5c: browser-assist state at top of component,
  // sub-hook data after connected-platform memos, handlers after data,
  // effects last. This component still drives the order; the four hooks
  // in @/hooks/useBrowserAssist contain the bodies.
  const browserState = useBrowserAssistState();
  const {
    browserAssistEnabled,
    browserAssistError,
    setBrowserAssistError,
    browserAssistBusyPlatform,
    setBrowserAssistBusyPlatform,
    browserAssistStatusByPlatform,
    setBrowserAssistStatusByPlatform,
    browserAssistErrorByPlatform,
    setBrowserAssistErrorByPlatform,
    linkedInSurfaceActionBusy,
    setLinkedInSurfaceActionBusy,
    linkedInSurfaceActionStatus,
    setLinkedInSurfaceActionStatus,
    platformSyncTrust,
    setPlatformSyncTrust,
    attemptedExtensionAuthRef,
    lastPlatformSyncAtRef,
  } = browserState;

  const [selectedPlatform, setSelectedPlatform] = useState<string>('all');
  const [selectedThread, setSelectedThread] = useState<InboxThread | null>(null);
  const [mobileTab, setMobileTab] = useState<'threads' | 'conversation' | 'assistant'>('threads');
  const [aiDrawerOpen, setAiDrawerOpen] = useState(false);
  const [activeQueueFilter, setActiveQueueFilter] = useState<ThreadQueueGroup | 'all' | 'People Reacted'>('Needs Response');
  const [assigneeFilter, setAssigneeFilter] = useState<'all' | 'mine' | 'unassigned'>('all');
  const [authorFilter, setAuthorFilter] = useState<{ authorName: string; platform: string } | null>(
    null
  );
  // Switching primary tab is the user's signal that they want fresh data
  // for that view — kick a re-fetch. Skips first mount (the inbox load
  // already runs there) and avoids a double-fetch on initial render.
  const isFirstFilterRender = useRef(true);

  // Engagement redesign C2: the inbox is fetched ONCE, without a platform filter; the selected chip filters on the
  // client. A platform in the server query made every other chip's count drop to 0 after a click.
  const filters = useMemo(
    () => ({
      priority: undefined as 'high' | 'medium' | 'low' | undefined,
    }),
    []
  );

  const {
    counts,
    loading: countsLoading,
    refresh: refreshCounts,
  } = usePlatformCounts(organizationId);
  const {
    workQueue,
    loading: workQueueLoading,
    refresh: refreshWorkQueue,
  } = useWorkQueue(organizationId);
  const {
    platforms: integrations,
    reconnectPlatforms: reconnectIntegrations,
    error: integrationsError,
    listState: integrationsListState,
    refresh: refreshIntegrations,
  } = useCompanyIntegrations(organizationId);
  // UAT-001: parked platforms are shown with a "reconnect" notice instead of silently disappearing.
  const reconnectPlatformSlugs = useMemo(
    () => Array.from(new Set(reconnectIntegrations.map((integration) => normalizePlatform(integration.platform)).filter(Boolean))),
    [reconnectIntegrations]
  );
  const connectedPlatformSlugs = useMemo(
    () => Array.from(
      new Set(
        integrations
          .map((integration) => normalizePlatform(integration.platform))
          .filter(Boolean)
      )
    ),
    [integrations]
  );
  const hasLinkedInConnection = useMemo(
    () => integrations.some((integration) => normalizePlatform(integration.platform) === 'linkedin'),
    [integrations]
  );
  // Phase 35-D-5c: 4 sub-hooks (platform health, extension bridge,
  // workspace preferences, LinkedIn workspace) extracted into
  // useBrowserAssistData. Returns a flat object whose keys match the
  // names this component already uses, so the destructure is byte-equivalent.
  const {
    platformHealth,
    platformHealthLoading,
    refreshPlatformHealth,
    extensionStatus,
    extensionAuth,
    extensionLoading,
    extensionError,
    refreshExtension,
    mergedPlatforms,
    updatingBrowserPlatform,
    extensionAuthenticating,
    setBrowserPlatformEnabled,
    authenticateExtensionViaClaimCode,
    pollExtensionCommandsNow,
    triggerPlatformSync,
    executePlatformAction,
    workspacePreferenceMap,
    workspacePreferencesLoading,
    refreshWorkspacePreferences,
    updatingWorkspacePlatform,
    setWorkspacePlatformEnabled,
    linkedinOverview,
    linkedinOverviewLoading,
    linkedinSyncing,
    linkedinOverviewError,
    linkedinLastSyncResult,
    refreshLinkedInOverview,
    syncLinkedInNow,
  } = useBrowserAssistData({ organizationId, integrations, hasLinkedInConnection });
  // CT gap E-3 / G C-4 / C-5: "signed in" means signed in for THIS company. Computed here so the orchestrator's sync
  // choke point (C-5) and the panels read the same answer. The auto-pair keeps reading the raw extensionAuth.
  const extensionHere = extensionPanelAuth(extensionAuth, organizationId);
  const { items, loading, error, refresh, patchThread } = useEngagementInbox(organizationId, filters);
  useEffect(() => {
    if (isFirstFilterRender.current) {
      isFirstFilterRender.current = false;
      return;
    }
    refresh();
  }, [activeQueueFilter, refresh]);
  const {
    messages,
    loading: messagesLoading,
    refresh: refreshMessages,
  } = useEngagementMessages(
    organizationId,
    selectedThread?.thread_id ?? null,
    selectedThread?.sibling_thread_ids ?? []
  );

  const threadIdFromUrl = typeof router.query.thread === 'string' ? router.query.thread : null;

  const filteredItems = useMemo((): InboxThread[] => {
    let base = items;
    if (authorFilter) {
      base = base.filter(
        (t) =>
          (t.author_name === authorFilter.authorName ||
            t.author_username === authorFilter.authorName) &&
          t.platform === authorFilter.platform
      );
    }
    // Collaboration assignee filter (Assigned to me / Unassigned / All).
    if (assigneeFilter === 'mine') {
      base = actingUserId ? base.filter((t) => t.assigned_to === actingUserId) : base;
    } else if (assigneeFilter === 'unassigned') {
      base = base.filter((t) => !t.assigned_to);
    }
    return base;
  }, [items, authorFilter, assigneeFilter, actingUserId]);
  // Split filteredItems into the two universes the UI cares about:
  //   - dmThreads:      DMs and direct conversations (Needs Response domain)
  //   - postThreads:    activity on the user's posts (People Reaction domain)
  // Doing the split once here keeps the count badges consistent with what's
  // actually shown in each tab.
  // "Needs response" rule: only DMs where the *other party* sent the last
  // message AND the user hasn't already queued an outbound reply through
  // the engagement pipeline. If the user already replied (outgoing or
  // author_self=true on the latest, OR an in-flight community_ai_actions
  // row exists), the thread drops out of the queue until the counterparty
  // sends something new — otherwise the operator sees their own replies
  // sitting in the inbox waiting for action that's already been taken.
  const allDmThreads = useMemo(
    () => selectNeedsResponseThreads(filteredItems),
    [filteredItems]
  );
  // People Reaction visibility rules (operator-defined):
  //   1. Only comment threads where someone else wrote the latest comment.
  //      The window is rolling — every fetch advances "now," so when the
  //      user signs back in after a gap they see whatever's actionable in
  //      the current 60-day slice rather than an unbounded backlog.
  //   2. Hide once the latest visible comment is self-authored or a reply
  //      action for that thread has already been completed.
  //
  // Note: Date.now() lives INSIDE the useMemo, not in deps, otherwise the
  // ms-level drift on every render would re-create the array reference,
  // invalidate visibleQueueItems, fire the recommendation useEffect, and
  // trigger an infinite re-render loop ("Maximum update depth exceeded").
  const allPostThreads = useMemo(
    () => selectPeopleReactionThreads(filteredItems),
    [filteredItems]
  );
  // Owner queue rules 2026-12-07 - company-wide "seen" (hooks/useThreadSeen, lib/engagement/queueRules hiddenBySeen):
  // a skipped message stays 2 days after a company admin first saw it; a seen reaction is not shown in a later view.
  // No seen answer hides nothing. The displayed rows are recorded below (visibleQueueItems).
  const seenCandidates = useMemo(() => [...allDmThreads, ...allPostThreads], [allDmThreads, allPostThreads]);
  const { isHidden: isSeenHidden, recordDisplayed: recordSeenDisplayed } = useThreadSeen(organizationId, seenCandidates);
  const queuedDmThreads = useMemo(
    () => allDmThreads.filter((t) => !isSeenHidden(t)),
    [allDmThreads, isSeenHidden]
  );
  const queuedPostThreads = useMemo(
    () => allPostThreads.filter((t) => !isSeenHidden(t)),
    [allPostThreads, isSeenHidden]
  );
  // C1: chip counts from the FULL lists of every platform (never the 10 displayed, never only the selected chip).
  const chipCounts = useMemo(
    () => countPlatformChips(queuedDmThreads, queuedPostThreads),
    [queuedDmThreads, queuedPostThreads]
  );
  const dmThreads = useMemo(
    () => filterThreadsByChip(queuedDmThreads, selectedPlatform),
    [queuedDmThreads, selectedPlatform]
  );
  const postThreads = useMemo(
    () => filterThreadsByChip(queuedPostThreads, selectedPlatform),
    [queuedPostThreads, selectedPlatform]
  );
  const chipFilteredItems = useMemo(
    () => filterThreadsByChip(filteredItems, selectedPlatform),
    [filteredItems, selectedPlatform]
  );

  const needsResponseQueueItems = useMemo(
    () => filterThreadsForQueue(dmThreads, 'Needs Response').slice(0, NEEDS_RESPONSE_VISIBLE_LIMIT),
    [dmThreads]
  );
  const visibleQueueItems = useMemo(() => {
    if (activeQueueFilter === 'People Reacted') return postThreads;
    // Needs Response / High Priority / Waiting / Done are DM-domain views;
    // run queue grouping only over DM threads so post threads never leak
    // into the priority queues.
    return activeQueueFilter === 'Needs Response'
      ? needsResponseQueueItems
      : filterThreadsForQueue(dmThreads, activeQueueFilter).slice(0, NEEDS_RESPONSE_VISIBLE_LIMIT);
  }, [activeQueueFilter, dmThreads, needsResponseQueueItems, postThreads]);
  // Record what is actually on screen as "seen" (the server records only for a company admin). Keyed by content, not
  // array identity: the inbox hook hands a fresh [] on every render while loading.
  const visibleSeenKey = seenListKey(visibleQueueItems);
  const visibleQueueItemsRef = useRef(visibleQueueItems);
  visibleQueueItemsRef.current = visibleQueueItems;
  useEffect(() => {
    recordSeenDisplayed(visibleQueueItemsRef.current);
  }, [recordSeenDisplayed, visibleSeenKey]);

  const peopleReactedCount = postThreads.length;

  const getBrowserActionPlatform = useCallback((platform: string) => {
    const normalized = normalizePlatform(platform);
    return normalized === 'twitter' ? 'x' : normalized;
  }, []);

  const syncableBrowserPlatforms = useMemo(
    () => Array.from(
      new Set(
        connectedPlatformSlugs
          .map((platform) => getBrowserActionPlatform(platform))
          .filter((platform) => EXTENSION_SYNC_PLATFORM_SET.has(platform))
      )
    ),
    [connectedPlatformSlugs, getBrowserActionPlatform]
  );

  // Counts must mirror what the user actually sees in the Needs Response
  // tab: DM threads where the other party replied last. Computing from
  // filteredItems would inflate the badge with post threads (now under
  // People Reaction) and self-replied DMs that we already filter out.
  // C1: the Needs Response badge counts every waiting message for the chip, not the 10 displayed.
  const queueCounts = useMemo(
    () => getThreadQueueCounts(filterThreadsForQueue(dmThreads, 'Needs Response')),
    [dmThreads]
  );

  // Per-platform counts for the platform tabs. These are derived client-side
  // from the same filtered universes the rest of the UI uses, so the tab
  // badge for each platform = (DMs needing attention + posts with reactions)
  // and matches what the user sees when they click that platform tab.
  // Server-side `counts` is ignored here because it doesn't apply the
  // "I-replied-last" or DM/post split filters.
  const platformCounts = useMemo(() => {
    const next: Record<string, { thread_count: number; unread_count: number; max_priority_tier: 'low' | 'medium' | 'high' }> = {};
    for (const [slug, cell] of Object.entries(chipCounts.byPlatform)) {
      next[slug] = { thread_count: cell.messages + cell.reactions, unread_count: 0, max_priority_tier: 'low' };
    }
    return next;
  }, [chipCounts]);

  // Client-side workQueue: actionable_threads per platform = Messages + Reactions of the FULL lists (C1).
  const clientWorkQueue = useMemo(() => ({
    platforms: Object.entries(chipCounts.byPlatform).map(([platform, cell]) => ({
      platform,
      actionable_threads: cell.messages + cell.reactions,
      high_priority_threads: 0,
    })),
  }), [chipCounts]);
  // UAT-001: LinkedIn is the Engagement Center's primary platform - it always has a tab, even when it is not
  // connected or needs reconnecting, so it never silently disappears. Connected counts stay honest (connected only).
  const { slugs: tabPlatformSlugs, state: tabConnectionState } = useMemo(
    () => buildEngagementTabPlatforms({
      connected: connectedPlatformSlugs,
      reconnect: reconnectPlatformSlugs,
      readFailed: Boolean(integrationsError),
      listState: integrationsListState,
    }),
    [connectedPlatformSlugs, reconnectPlatformSlugs, integrationsError, integrationsListState]
  );
  const actionableThreads = queueCounts.needsResponse;
  const connectedPlatformsCount = connectedPlatformSlugs.length;
  const connectedPlatformSet = useMemo(
    () => new Set(connectedPlatformSlugs),
    [connectedPlatformSlugs]
  );
  const connectedPlatformHealth = useMemo(
    () => platformHealth.filter((platform) => connectedPlatformSet.has(normalizePlatform(platform.platform))),
    [connectedPlatformSet, platformHealth]
  );
  const extensionPanelPlatforms = useMemo(() => {
    return connectedPlatformSlugs.map((platform) => {
      const extensionPlatform = mergedPlatforms.find((entry) => entry.platform === platform);

      return {
        platform,
        connected: true,
        browserEnabled: extensionPlatform?.browserEnabled ?? true,
        hasOpenTab: extensionPlatform?.hasOpenTab ?? false,
        openTabCount: extensionPlatform?.openTabCount ?? 0,
        hasMessagingTab: extensionPlatform?.hasMessagingTab ?? false,
        hasFeedTab: extensionPlatform?.hasFeedTab ?? false,
        hasSalesNavigatorTab: extensionPlatform?.hasSalesNavigatorTab ?? false,
        hasRecruiterTab: extensionPlatform?.hasRecruiterTab ?? false,
        workspaceEnabled: workspacePreferenceMap[platform] ?? true,
      };
    });
  }, [connectedPlatformSlugs, mergedPlatforms, workspacePreferenceMap]);
  const updatingExtensionPlatform = updatingWorkspacePlatform || updatingBrowserPlatform;
  const linkedInBrowserState = extensionPanelPlatforms.find((platform) => platform.platform === 'linkedin');
  const genericBrowserPlatforms = useMemo(
    () =>
      extensionPanelPlatforms.filter((platform) =>
        GENERIC_BROWSER_ASSIST_PLATFORM_SET.has(platform.platform)
      ),
    [extensionPanelPlatforms]
  );
  const getBrowserPlatformState = useCallback(
    (platform: string) => {
      const browserPlatform = getBrowserActionPlatform(platform);
      return extensionPanelPlatforms.find((entry) => entry.platform === browserPlatform) ?? null;
    },
    [extensionPanelPlatforms, getBrowserActionPlatform]
  );

  const requiresVerifiedBrowserReply = useCallback((platform: string) => {
    return ['linkedin', 'facebook', 'instagram', 'x'].includes(getBrowserActionPlatform(platform));
  }, [getBrowserActionPlatform]);

  const getVerifiedReplyRequirementMessage = useCallback((platform: string) => {
    const normalized = getBrowserActionPlatform(platform);
    if (normalized === 'linkedin') {
      return 'LinkedIn DM and comment replies require a verified browser-assisted send. Open LinkedIn Messaging for DMs, or the relevant LinkedIn conversation surface, before sending.';
    }
    if (normalized === 'facebook') {
      return 'Facebook replies and message actions require a verified browser-assisted send. Open Messenger or the relevant Facebook conversation surface before sending.';
    }
    if (normalized === 'instagram') {
      return 'Instagram replies and direct-message actions require a verified browser-assisted send. Open Instagram Direct or the relevant thread before sending.';
    }
    if (normalized === 'x') {
      return 'X replies and direct-message actions require a verified browser-assisted send. Open X Messages or the relevant reply surface before sending.';
    }
    return `${normalized} engagement actions require a verified browser-assisted send before Omnivyra can trust them.`;
  }, [getBrowserActionPlatform]);
  const extensionUserLabel =
    extensionAuth?.user?.email ||
    extensionAuth?.user?.name ||
    extensionAuth?.userId ||
    null;

  const handleLike = useCallback(
    async (messageId: string, platform: string) => {
      if (!organizationId) return;

      // Capability gate (synchronous; no fetch needed). Reporting via
      // setBrowserAssistError so the user sees an inline message instead
      // of throwing — Next.js 16's dev overlay otherwise turns any throw
      // here into a fullscreen "Runtime Error" page even if it's caught.
      const capability = resolveEngagementCapability(platform, 'like');
      if (capability.status !== 'api_verified') {
        setBrowserAssistError(capability.reason ?? `Like is not supported on ${platform}.`);
        return;
      }

      try {
        const res = await likeEngagementMessage({
          organizationId,
          messageId,
          platform,
        });
        const json = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
          status?: string;
          confirmed?: boolean;
          platform_id?: string | null;
          success?: boolean;
        };

        if (!res.ok || json.status !== 'executed' || json.success !== true) {
          // Surface the server's reason inline. No throw — Next.js dev
          // overlay would intercept it as a runtime error otherwise.
          const reason = json.error
            || (json.code === 'PLACEHOLDER_TARGET'
              ? 'Demo seed row — real LinkedIn URN required to like.'
              : 'Platform did not confirm the like.');
          console.warn('[engagement] like rejected:', { code: json.code, reason });
          setBrowserAssistError(reason);
          return;
        }

        // Observability distinction: confirmed like vs sent-but-unconfirmed.
        if (!json.confirmed) {
          console.info('[engagement] like accepted by platform but no id returned', {
            messageId,
            platform,
          });
        }
        refreshMessages();
      } catch (err) {
        // Network-level error or JSON parse failure — same inline path.
        console.error('[engagement] like network error:', err);
        setBrowserAssistError(
          err instanceof Error ? err.message : 'Like request failed'
        );
      }
    },
    [organizationId, refreshMessages]
  );

  // ── Phase 35-D-6: useInboxOrchestrator owns the engagement business logic ──
  // runPlatformSyncAndRefresh + handleRefresh, recommendation lifecycle,
  // thread selection / persistence / ignore / mark-resolved, empty-state
  // derivation, keyboard shortcuts. Bodies + dep arrays preserved verbatim.
  const orchestrator = useInboxOrchestrator({
    organizationId,
    router,
    items,
    error,
    loading,
    refresh,
    patchThread,
    messages,
    refreshMessages,
    refreshCounts,
    refreshWorkQueue,
    pollExtensionCommandsNow,
    triggerPlatformSync,
    refreshLinkedInOverview,
    setBrowserAssistError,
    platformSyncTrust,
    setPlatformSyncTrust,
    attemptedExtensionAuthRef,
    lastPlatformSyncAtRef,
    selectedPlatform,
    setSelectedPlatform,
    selectedThread,
    setSelectedThread,
    setMobileTab,
    setAiDrawerOpen,
    authorFilter,
    threadIdFromUrl,
    filteredItems: chipFilteredItems,
    visibleQueueItems,
    actionableThreads,
    syncableBrowserPlatforms,
    getBrowserActionPlatform,
    handleLike,
    linkedInConnection: linkedInConnectionFromList(integrationsListState, hasLinkedInConnection),
    syncLinkedInNow,
    extensionForOtherCompany: extensionHere.signedInForOtherCompany,
  });
  const { runPlatformSyncAndRefresh, handleRefresh } = orchestrator;
  const {
    recommendedThread,
    recommendationIsFading,
  } = orchestrator.recommendationState;
  const {
    handleSelectThread,
    handleSelectThreadById,
    handleSelectPlatform,
    handleIgnore,
    handleMarkResolved,
    hideThreadAfterResponse,
    handleReplySent,
  } = orchestrator.threadState;
  const {
    hasBlockingError,
    showSyncUnverifiedState,
    showNoActivityState,
    showAllCaughtUpState,
    conversationEmptyState,
    inboxSyncNotice,
    handleInboxSyncNoticeAction,
  } = orchestrator.emptyState;

  const queueEmptyState = useMemo(() => {
    if (hasBlockingError) {
      return (
        <div className="mx-auto w-full max-w-sm rounded-2xl border border-red-200 bg-red-50 p-5 text-center">
          <h3 className="text-base font-semibold text-red-900">We&apos;re having trouble loading your conversations.</h3>
          <p className="mt-2 text-sm leading-6 text-red-800">{error}</p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={handleRefresh}
              className="rounded-full bg-red-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-red-800"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => router.push('/social-platforms')}
              className="rounded-full border border-red-200 bg-white px-4 py-2 text-sm font-medium text-red-900 transition hover:bg-red-100"
            >
              Reconnect platform
            </button>
          </div>
        </div>
      );
    }

    if (showNoActivityState) {
      return (
        <div className="mx-auto w-full max-w-sm rounded-2xl border border-slate-200 bg-slate-50 p-5 text-center">
          <h3 className="text-base font-semibold text-slate-900">No conversations yet</h3>
          <p className="mt-2 text-sm leading-6 text-slate-600">
            Once people reply to your posts or messages, they&apos;ll appear here.
          </p>
        </div>
      );
    }

    if (showSyncUnverifiedState) {
      return (
        <InboxSyncNoticeCard
          notice={inboxSyncNotice}
          onAction={() => { void handleInboxSyncNoticeAction(); }}
        />
      );
    }

    if (showAllCaughtUpState) {
      return (
        <div className="mx-auto w-full max-w-sm rounded-2xl border border-emerald-200 bg-emerald-50 p-5 text-center">
          <h3 className="text-base font-semibold text-emerald-900">All caught up 🎉</h3>
          <p className="mt-2 text-sm leading-6 text-emerald-800">
            You&apos;re up to date. We&apos;ll surface new conversations here.
          </p>
        </div>
      );
    }

    return undefined;
  }, [
    error,
    handleInboxSyncNoticeAction,
    handleRefresh,
    hasBlockingError,
    inboxSyncNotice,
    router,
    showAllCaughtUpState,
    showNoActivityState,
    showSyncUnverifiedState,
  ]);

  // ── Phase 35-D-5b: 7 useCallback handlers extracted to hooks/useBrowserAssist.ts ──
  const {
    handleToggleExtensionPlatform,
    bootstrapExtensionAuth,
    ensureExtensionForThisCompany,
    handleRefreshExtensionPanel,
    handleSyncLinkedIn,
    handleRunLinkedInBrowserAssist,
    handleRunPlatformBrowserAssist,
    handleCaptureLinkedInSurface,
  } = useBrowserAssistHandlers(browserState, {
    organizationId,
    extensionStatus,
    extensionAuth,
    extensionError,
    authenticateExtensionViaClaimCode,
    setBrowserPlatformEnabled,
    triggerPlatformSync,
    executePlatformAction,
    refreshExtension,
    setWorkspacePlatformEnabled,
    refreshWorkspacePreferences,
    syncLinkedInNow,
    refreshLinkedInOverview,
    getBrowserActionPlatform,
    getBrowserPlatformState,
    refresh,
    refreshCounts,
    refreshWorkQueue,
    refreshMessages,
  });

  // ── Reply orchestration extracted to hooks/useReply.ts (Phase 35-B) ──
  // The hook owns the dispatch flow (api/browser-mode branching, queued
  // delivery polling, cancel-on-failure) and calls back into refresh
  // hooks. State (replyText, aiDraftId, sending, error) stays in the
  // consumers (ReplyComposer / ConversationView).
  const { executeReply: handleExecuteReply, retryQueuedDelivery: handleRetryQueuedDelivery } = useReply({
    organizationId,
    getBrowserPlatformState,
    hideThreadAfterResponse,
    // G C-4: a browser-mode reply never polls / dispatches through another company's session; the throw makes useReply
    // cancel its own unclaimed action and say delivery could not start
    bootstrapExtensionAuth: async () => {
      ensureExtensionForThisCompany();
      await bootstrapExtensionAuth();
    },
    ensureExtensionForThisCompany,
    pollExtensionCommandsNow,
    refresh,
    refreshMessages,
    refreshCounts,
    refreshWorkQueue,
  });

  // Phase 35-D-5c: 4 useEffects (visibility lock, auto-bootstrap, initial
  // platform sync, background sync interval) moved into useBrowserAssistEffects.
  // Bodies + dep arrays + cleanup functions all preserved verbatim.
  useBrowserAssistEffects(browserState, {
    organizationId,
    extensionStatus,
    extensionAuth,
    extensionError,
    bootstrapExtensionAuth,
    syncableBrowserPlatforms,
    runPlatformSyncAndRefresh,
    browserAssistEnabled,
  });

  if (!organizationId) {
    return (
      <div className={`flex h-full flex-col items-center justify-center p-8 text-slate-500 ${className}`}>
        Select a company to view the engagement inbox.
      </div>
    );
  }

  return (
    <div className={`flex h-full flex-col ${className}`}>
      <InboxHeader
        platformConnections={{
          reconnectPlatforms: reconnectPlatformSlugs,
          notConnectedPlatforms: Object.keys(tabConnectionState).filter((slug) => tabConnectionState[slug] === 'not_connected'),
          error: integrationsError,
          onRetry: () => { void refreshIntegrations(); },
        }}
        queueStats={{
          activeQueueFilter,
          actionableThreads,
          connectedPlatformsCount,
          visibleThreadCount: dmThreads.length + postThreads.length,
          refreshDisabled: loading || countsLoading || workQueueLoading,
        }}
        browserAssist={{
          enabled: browserAssistEnabled,
          hasLinkedInConnection,
          extensionPanel: {
            loading: extensionLoading || workspacePreferencesLoading || extensionAuthenticating,
            error: extensionError,
            authenticated: extensionHere.authenticated,
            signedInForOtherCompany: extensionHere.signedInForOtherCompany,
            orgId: extensionAuth?.orgId ?? null,
            userLabel: extensionUserLabel,
            runtimeId: extensionStatus?.runtimeId ?? null,
            version: extensionStatus?.version ?? null,
            platforms: extensionPanelPlatforms,
            updatingPlatform: updatingExtensionPlatform,
            authenticating: extensionAuthenticating,
            onRefresh: handleRefreshExtensionPanel,
            onTogglePlatform: handleToggleExtensionPlatform,
            onConnect: async () => {
              if (!organizationId) return;
              await authenticateExtensionViaClaimCode(organizationId);
            },
          },
          linkedinPanel: {
            loading: linkedinOverviewLoading,
            syncing: linkedinSyncing,
            surfaceActionBusy: linkedInSurfaceActionBusy,
            error: browserAssistError || linkedinOverviewError,
            surfaceActionStatus: linkedInSurfaceActionStatus,
            overview: linkedinOverview,
            lastSyncResult: linkedinLastSyncResult,
            extensionAuthenticated: extensionHere.authenticated,
            extensionSignedInForOtherCompany: extensionHere.signedInForOtherCompany,
            browserAssistAvailable: Boolean(linkedInBrowserState?.browserEnabled),
            browserTabOpen: Boolean(linkedInBrowserState?.hasOpenTab),
            browserMessagingTabOpen: Boolean(linkedInBrowserState?.hasMessagingTab),
            browserFeedTabOpen: Boolean(linkedInBrowserState?.hasFeedTab),
            browserSalesNavigatorTabOpen: Boolean(linkedInBrowserState?.hasSalesNavigatorTab),
            browserRecruiterTabOpen: Boolean(linkedInBrowserState?.hasRecruiterTab),
            onRefresh: refreshLinkedInOverview,
            onSyncNow: handleSyncLinkedIn,
            onRunBrowserAssist: linkedInBrowserState?.browserEnabled ? handleRunLinkedInBrowserAssist : null,
            onCaptureSalesNavigator: linkedInBrowserState?.browserEnabled
              ? () => handleCaptureLinkedInSurface('sales_navigator')
              : null,
            onCaptureRecruiter: linkedInBrowserState?.browserEnabled
              ? () => handleCaptureLinkedInSurface('recruiter')
              : null,
          },
          browserOpsPanel: {
            loading: extensionLoading || extensionAuthenticating,
            authenticated: extensionHere.authenticated,
            platforms: genericBrowserPlatforms,
            busyPlatform: browserAssistBusyPlatform,
            statusByPlatform: browserAssistStatusByPlatform,
            errorByPlatform: browserAssistErrorByPlatform,
            onRunBrowserAssist: handleRunPlatformBrowserAssist,
          },
        }}
        platformTabs={{
          counts: platformCounts,
          selectedPlatform,
          onSelectPlatform: handleSelectPlatform,
          workQueue: clientWorkQueue as typeof workQueue,
          platforms: tabPlatformSlugs,
          connectionState: tabConnectionState,
          loading: countsLoading || workQueueLoading,
        }}
        platformHealth={{
          platforms: connectedPlatformHealth,
          selectedPlatform,
          organizationId,
          onSelectPlatform: handleSelectPlatform,
          onHealthRefresh: refreshPlatformHealth,
          loading: platformHealthLoading,
        }}
        onRefreshWorkspace={handleRefresh}
        onSetQueueFilter={setActiveQueueFilter as (filter: string) => void}
      />

      <div className="shrink-0 border-b border-slate-200 bg-white md:hidden">
        <div className="flex">
          <button
            type="button"
            onClick={() => setMobileTab('threads')}
            className={`flex-1 px-4 py-2 text-sm font-medium ${
              mobileTab === 'threads' ? 'border-b-2 border-blue-600 text-blue-600' : 'text-slate-600'
            }`}
          >
            Threads
          </button>
          <button
            type="button"
            onClick={() => setMobileTab('conversation')}
            className={`flex-1 px-4 py-2 text-sm font-medium ${
              mobileTab === 'conversation'
                ? 'border-b-2 border-blue-600 text-blue-600'
                : 'text-slate-600'
            }`}
          >
            Conversation
          </button>
          <button
            type="button"
            onClick={() => setMobileTab('assistant')}
            className={`flex-1 px-4 py-2 text-sm font-medium ${
              mobileTab === 'assistant'
                ? 'border-b-2 border-blue-600 text-blue-600'
                : 'text-slate-600'
            }`}
          >
            AI
          </button>
        </div>
      </div>

      <InboxLayout
        mobileTab={mobileTab}
        aiDrawerOpen={aiDrawerOpen}
        onAiDrawerToggle={() => setAiDrawerOpen(!aiDrawerOpen)}
        onAiDrawerClose={() => setAiDrawerOpen(false)}
        threadList={(
          <>
            {/* Sticky primary view-mode tabs at the top of the left column.
                These are duplicated from the page header so they stay visible
                when the user scrolls the thread list. Two tabs cover the two
                fundamental triage modes (DMs vs reactions on your posts). */}
            <div className="sticky top-0 z-10 flex shrink-0 border-b border-slate-200 bg-white">
              <button
                type="button"
                onClick={() => setActiveQueueFilter('Needs Response')}
                aria-pressed={activeQueueFilter !== 'People Reacted'}
                className={`flex flex-1 items-center justify-center gap-2 border-b-2 px-3 py-3 text-sm font-semibold transition ${activeQueueFilter !== 'People Reacted' ? 'border-blue-600 bg-blue-50 text-blue-700' : 'border-transparent text-slate-600 hover:bg-slate-50'}`}
              >
                <span>📥 Needs Response</span>
                <span className={`rounded-full px-2 py-0.5 text-xs ${activeQueueFilter !== 'People Reacted' ? 'bg-blue-600 text-white' : 'bg-slate-200 text-slate-700'}`}>
                  {actionableThreads}
                </span>
              </button>
              <button
                type="button"
                onClick={() => setActiveQueueFilter('People Reacted')}
                aria-pressed={activeQueueFilter === 'People Reacted'}
                className={`flex flex-1 items-center justify-center gap-2 border-b-2 px-3 py-3 text-sm font-semibold transition ${activeQueueFilter === 'People Reacted' ? 'border-emerald-600 bg-emerald-50 text-emerald-700' : 'border-transparent text-slate-600 hover:bg-slate-50'}`}
              >
                <span>💬 People Reaction</span>
                <span className={`rounded-full px-2 py-0.5 text-xs ${activeQueueFilter === 'People Reacted' ? 'bg-emerald-600 text-white' : 'bg-slate-200 text-slate-700'}`}>
                  {peopleReactedCount}
                </span>
              </button>
            </div>
            {/* Collaboration assignee filter (Batch 2). */}
            <div className="flex shrink-0 items-center gap-1 border-b border-slate-200 bg-white px-3 py-2 text-xs">
              <span className="mr-1 font-medium text-slate-400">Assignee:</span>
              {([
                { key: 'all', label: 'All' },
                { key: 'mine', label: 'Assigned to me' },
                { key: 'unassigned', label: 'Unassigned' },
              ] as const).map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => setAssigneeFilter(opt.key)}
                  aria-pressed={assigneeFilter === opt.key}
                  className={`rounded-full px-2.5 py-1 font-medium transition ${assigneeFilter === opt.key ? 'bg-slate-800 text-white' : 'text-slate-600 hover:bg-slate-100'}`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <ThreadList
              items={visibleQueueItems}
              loading={loading}
              selectedThreadId={selectedThread?.thread_id}
              recommendedThreadId={recommendedThread?.thread_id ?? null}
              recommendationIsFading={recommendationIsFading}
              activeFilter={activeQueueFilter}
              onSelectThread={(thread) => {
                handleSelectThread(thread);
                setMobileTab('conversation');
              }}
              emptyMessage={
                authorFilter
                  ? `No threads from ${authorFilter.authorName} on ${authorFilter.platform}.`
                  : activeQueueFilter === 'all'
                    ? 'No threads in inbox.'
                    : `No threads in ${activeQueueFilter.toLowerCase()} right now.`
              }
              emptyState={queueEmptyState}
              authorFilter={authorFilter}
              onClearAuthorFilter={authorFilter ? () => setAuthorFilter(null) : undefined}
            />
          </>
        )}
        conversation={(
          <ThreadView
            thread={selectedThread}
            messages={messages}
            loading={messagesLoading && messages.length === 0}
            organizationId={organizationId}
            actingUserId={actingUserId}
            emptyStateTitle={conversationEmptyState.title}
            emptyStateDescription={conversationEmptyState.description}
            onRefresh={refreshMessages}
            onReplySent={handleReplySent}
            onExecuteReply={handleExecuteReply}
            onLike={handleLike}
            onIgnore={handleIgnore}
            onMarkResolved={handleMarkResolved}
            onRetryQueuedDelivery={handleRetryQueuedDelivery}
          />
        )}
        rightPanelDesktop={(
          <AIEngagementAssistant
            thread={selectedThread}
            messages={messages}
            organizationId={organizationId}
            recommendedThread={recommendedThread}
            onSelectThread={(threadId) => {
              handleSelectThreadById(threadId);
              setMobileTab('threads');
            }}
            onFilterByAuthor={(authorName, platform) => {
              setAuthorFilter({ authorName, platform });
              setMobileTab('threads');
            }}
          />
        )}
        rightPanelDrawer={(
          <AIEngagementAssistant
            thread={selectedThread}
            messages={messages}
            organizationId={organizationId}
            recommendedThread={recommendedThread}
            onSelectThread={(threadId) => {
              handleSelectThreadById(threadId);
              setMobileTab('threads');
            }}
            onFilterByAuthor={(authorName, platform) => {
              setAuthorFilter({ authorName, platform });
              setMobileTab('threads');
              setAiDrawerOpen(false);
            }}
            className="h-full border-0"
          />
        )}
        rightPanelMobile={(
          <AIEngagementAssistant
            thread={selectedThread}
            messages={messages}
            organizationId={organizationId}
            recommendedThread={recommendedThread}
            onSelectThread={(threadId) => {
              handleSelectThreadById(threadId);
              setMobileTab('threads');
            }}
            onFilterByAuthor={(authorName, platform) => {
              setAuthorFilter({ authorName, platform });
              setMobileTab('threads');
            }}
          />
        )}
      />
    </div>
  );
}

export const InboxDashboard = React.memo(InboxDashboardComponent);
