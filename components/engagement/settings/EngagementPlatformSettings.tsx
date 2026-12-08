/**
 * Engagement redesign (owner 2026-12-07): the per-platform settings page body, /settings/integrations/[platform].
 * Everything operational / status that used to crowd /engagement lives here; /engagement keeps only the inbox.
 * The shell (pages/settings/integrations/[platform].tsx) follows the Sales Navigator settings pattern (PR #506): keyed
 * by the selected company, the revoke carry-over OUTSIDE the key.
 *
 * Sections: Connection (all) - Browser extension (LinkedIn: pairing, revoke, identity) - Official API comment check
 * (LinkedIn) - Readiness and blockers (LinkedIn) - Browser assist + toggle (browser-assist flag on; LinkedIn,
 * Facebook, Instagram, X) - Diagnostics (all).
 *
 * Rules kept from /engagement (map section 4):
 *  - D8: this page pairs ONLY when Connect is pressed. It mounts the bridge, data and handler hooks, never
 *    useBrowserAssistEffects (the automatic pairing stays on /engagement).
 *  - The pairing call is the same product-less authenticateExtensionViaClaimCode(companyId).
 *  - Connect clears the post-revoke "no automatic reconnect" (ExtensionStatusPanel handleConnect); a confirmed
 *    self-revoke sets it (ExtensionStatusPanel onRevoked). Both move WITH the panel.
 *  - Another company's extension session authorises nothing here (useBrowserAssistHandlers G C-4 guard).
 *  - R-3 browser sync suspension is untouched; the R-3 "suspended" badge shows in Diagnostics (PlatformHealthStrip).
 *  - A failed connected-platform read is "unknown", never "not connected".
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useCompanyIntegrations } from '@/hooks/useCompanyIntegrations';
import {
  extensionPanelAuth,
  useBrowserAssistData,
  useBrowserAssistHandlers,
  useBrowserAssistState,
} from '@/hooks/useBrowserAssist';
import { ExtensionPlatformCard, ExtensionStatusPanel } from '@/components/engagement/ExtensionStatusPanel';
import { BrowserOperationsPanel } from '@/components/engagement/BrowserOperationsPanel';
import { PlatformHealthStrip } from '@/components/engagement/PlatformHealthStrip';
import { GENERIC_BROWSER_ASSIST_PLATFORM_SET } from '@/components/engagement/inbox/helpers';
import { getPlatformLabel, normalizePlatform } from '@/utils/platformIcons';
import {
  officialCheckOutcomeFromError,
  officialCheckOutcomeFromResult,
  officialCheckResultText,
  OFFICIAL_CHECK_LOOKBACK_DAYS,
  type OfficialApiCheckState,
} from '@/lib/engagement/inboxSyncNotice';
import {
  ENGAGEMENT_SETTINGS_ANCHORS,
  platformConnectionStatus,
  SOCIAL_ACCOUNTS_HREF,
  type EngagementSettingsPlatform,
} from '@/lib/engagement/engagementPlatformSettings';

export { ENGAGEMENT_SETTINGS_ANCHORS };

export const OFFICIAL_CHECK_BUTTON_LABEL = 'Check LinkedIn post comments now';
export const OFFICIAL_CHECK_BUSY_LABEL = 'Checking LinkedIn post comments…';

const CARD = 'rounded-2xl border border-gray-200 bg-white p-5 shadow-sm';

function Section({ anchor, title, testId, children }: { anchor: string; title: string; testId: string; children: React.ReactNode }) {
  return (
    <section id={anchor} data-testid={testId} className="scroll-mt-6 space-y-3">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-gray-500">{title}</h2>
      {children}
    </section>
  );
}

function Pill({ tone, label }: { tone: 'green' | 'amber' | 'slate'; label: string }) {
  const cls = tone === 'green'
    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
    : tone === 'amber' ? 'bg-amber-50 text-amber-700 border-amber-200' : 'bg-slate-100 text-slate-600 border-slate-200';
  return <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-[11px] font-semibold ${cls}`}>{label}</span>;
}

function formatWhen(value: string | null | undefined): string {
  if (!value) return 'Not yet';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return 'Not yet';
  return new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(d);
}

const noop = () => undefined;

export interface EngagementPlatformSettingsProps {
  companyId: string;
  platform: EngagementSettingsPlatform;
}

export default function EngagementPlatformSettings({ companyId, platform }: EngagementPlatformSettingsProps) {
  const label = getPlatformLabel(platform) || platform;
  const isLinkedIn = platform === 'linkedin';

  const {
    platforms: integrations,
    reconnectPlatforms,
    error: integrationsError,
    listState,
    refresh: refreshIntegrations,
  } = useCompanyIntegrations(companyId);
  const connection = platformConnectionStatus({
    platform, connected: integrations, reconnect: reconnectPlatforms, listState, error: integrationsError,
  });
  const hasLinkedInConnection = useMemo(
    () => integrations.some((i) => normalizePlatform(i.platform) === 'linkedin'),
    [integrations],
  );

  // The extension runtime WITHOUT useBrowserAssistEffects: no automatic pairing and no background sync here (D8).
  const browserState = useBrowserAssistState();
  const data = useBrowserAssistData({ organizationId: companyId, integrations, hasLinkedInConnection });
  const extensionHere = extensionPanelAuth(data.extensionAuth, companyId);

  const getBrowserActionPlatform = useCallback((p: string) => {
    const n = normalizePlatform(p);
    return n === 'twitter' ? 'x' : n;
  }, []);
  const browserPlatform = getBrowserActionPlatform(platform);
  const browserRow = useMemo(() => {
    const merged = data.mergedPlatforms.find((entry: { platform: string }) => entry.platform === browserPlatform || entry.platform === platform);
    return {
      platform: browserPlatform,
      connected: connection === 'connected',
      browserEnabled: merged?.browserEnabled ?? true,
      hasOpenTab: merged?.hasOpenTab ?? false,
      openTabCount: merged?.openTabCount ?? 0,
      hasMessagingTab: merged?.hasMessagingTab ?? false,
      hasFeedTab: merged?.hasFeedTab ?? false,
      hasSalesNavigatorTab: merged?.hasSalesNavigatorTab ?? false,
      hasRecruiterTab: merged?.hasRecruiterTab ?? false,
      workspaceEnabled: data.workspacePreferenceMap[browserPlatform] ?? data.workspacePreferenceMap[platform] ?? true,
    };
  }, [browserPlatform, connection, data.mergedPlatforms, data.workspacePreferenceMap, platform]);
  const getBrowserPlatformState = useCallback(
    (p: string) => (getBrowserActionPlatform(p) === browserPlatform ? browserRow : null),
    [browserPlatform, browserRow, getBrowserActionPlatform],
  );

  const handlers = useBrowserAssistHandlers(browserState, {
    organizationId: companyId,
    extensionStatus: data.extensionStatus,
    extensionAuth: data.extensionAuth,
    extensionError: data.extensionError,
    authenticateExtensionViaClaimCode: data.authenticateExtensionViaClaimCode,
    setBrowserPlatformEnabled: data.setBrowserPlatformEnabled,
    triggerPlatformSync: data.triggerPlatformSync,
    executePlatformAction: data.executePlatformAction,
    refreshExtension: data.refreshExtension,
    setWorkspacePlatformEnabled: data.setWorkspacePlatformEnabled,
    refreshWorkspacePreferences: data.refreshWorkspacePreferences,
    syncLinkedInNow: data.syncLinkedInNow,
    refreshLinkedInOverview: data.refreshLinkedInOverview,
    getBrowserActionPlatform,
    getBrowserPlatformState,
    // no inbox on this page
    refresh: noop,
    refreshCounts: noop,
    refreshWorkQueue: noop,
    refreshMessages: noop,
  });

  const extensionUserLabel = data.extensionAuth?.user?.email || data.extensionAuth?.user?.name || data.extensionAuth?.userId || null;
  const browserAssistOn = browserState.browserAssistEnabled;
  const hasBrowserSurface = isLinkedIn || GENERIC_BROWSER_ASSIST_PLATFORM_SET.has(browserPlatform);
  const healthForPlatform = useMemo(
    () => data.platformHealth.filter((h: { platform: string }) => normalizePlatform(h.platform) === normalizePlatform(platform)),
    [data.platformHealth, platform],
  );

  return (
    <div className="space-y-8" data-engagement-settings-platform={platform}>
      <Section anchor={ENGAGEMENT_SETTINGS_ANCHORS.connection} title="Connection" testId="eng-settings-connection">
        <ConnectionCard label={label} status={connection} error={integrationsError} onRetry={() => { void refreshIntegrations(); }} />
        {browserPlatform === 'x' && connection === 'connected' ? (
          // X closure (2026-12-08): DMs and like lists need permissions added on 8 Dec 2026. An X
          // connection made before then does not have them, and Omnivyra never assumes a permission
          // that was not granted, so say plainly how to enable them.
          <p className="mt-3 text-sm text-gray-600" data-testid="eng-settings-x-reconnect-note">
            X direct messages and like lists need X&apos;s message and like permissions. If you connected X before
            8 December 2026, reconnect X to enable them; publishing and mentions keep working either way.
          </p>
        ) : null}
      </Section>

      {isLinkedIn ? (
        <Section anchor={ENGAGEMENT_SETTINGS_ANCHORS.extension} title="Browser extension" testId="eng-settings-extension">
          <ExtensionStatusPanel
            loading={data.extensionLoading || data.workspacePreferencesLoading || data.extensionAuthenticating}
            error={data.extensionError}
            authenticated={extensionHere.authenticated}
            signedInForOtherCompany={extensionHere.signedInForOtherCompany}
            orgId={data.extensionAuth?.orgId ?? null}
            userLabel={extensionUserLabel}
            runtimeId={data.extensionStatus?.runtimeId ?? null}
            version={data.extensionStatus?.version ?? null}
            platforms={[browserRow]}
            updatingPlatform={data.updatingWorkspacePlatform || data.updatingBrowserPlatform}
            authenticating={data.extensionAuthenticating}
            onRefresh={handlers.handleRefreshExtensionPanel}
            onTogglePlatform={handlers.handleToggleExtensionPlatform}
            // same product-less pairing call as /engagement used (map 4a); Connect only (D8)
            onConnect={async () => { await data.authenticateExtensionViaClaimCode(companyId); }}
            showPlatformGrid={browserAssistOn}
            showRevokeCarryOver={false}
          />
        </Section>
      ) : null}

      {isLinkedIn ? (
        <Section anchor={ENGAGEMENT_SETTINGS_ANCHORS.officialCheck} title="Official LinkedIn API comment check" testId="eng-settings-official-check">
          <OfficialCheckCard
            companyId={companyId}
            available={connection === 'connected'}
            connection={connection}
            syncNow={data.syncLinkedInNow}
            publishedPosts={data.linkedinOverview?.publishedPosts ?? null}
            syncCandidates={data.linkedinOverview?.syncCandidates ?? null}
            latestPublishedAt={data.linkedinOverview?.latestPublishedAt ?? null}
          />
        </Section>
      ) : null}

      {isLinkedIn ? (
        <Section anchor={ENGAGEMENT_SETTINGS_ANCHORS.readiness} title="Readiness and blockers" testId="eng-settings-readiness">
          <LinkedInReadiness
            overview={data.linkedinOverview}
            loading={data.linkedinOverviewLoading}
            error={data.linkedinOverviewError}
            extensionAuthenticated={extensionHere.authenticated}
            extensionSignedInForOtherCompany={extensionHere.signedInForOtherCompany}
            onRefresh={() => { void data.refreshLinkedInOverview(); }}
          />
        </Section>
      ) : null}

      {browserAssistOn && hasBrowserSurface && connection === 'connected' ? (
        <Section anchor={ENGAGEMENT_SETTINGS_ANCHORS.browserAssist} title="Browser assist" testId="eng-settings-browser-assist">
          {isLinkedIn ? (
            <div className={CARD}>
              {browserState.browserAssistError ? <p role="alert" className="mb-2 text-sm text-red-700">{browserState.browserAssistError}</p> : null}
              {browserState.linkedInSurfaceActionStatus ? <p className="mb-2 text-sm text-blue-800">{browserState.linkedInSurfaceActionStatus}</p> : null}
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => void handlers.handleRunLinkedInBrowserAssist()}
                  disabled={!browserRow.browserEnabled || extensionHere.signedInForOtherCompany}
                  className="rounded-full border border-blue-200 bg-blue-50 px-4 py-2 text-sm font-medium text-blue-700 hover:bg-blue-100 disabled:cursor-not-allowed disabled:opacity-50">
                  Run browser assist
                </button>
                <button type="button" onClick={() => void handlers.handleCaptureLinkedInSurface('sales_navigator')}
                  disabled={!browserRow.browserEnabled || browserState.linkedInSurfaceActionBusy !== null || !browserRow.hasSalesNavigatorTab || extensionHere.signedInForOtherCompany}
                  className="rounded-full border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm font-medium text-emerald-700 hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-50">
                  {browserState.linkedInSurfaceActionBusy === 'sales_navigator' ? 'Capturing leads...' : 'Capture Sales Navigator'}
                </button>
                <button type="button" onClick={() => void handlers.handleCaptureLinkedInSurface('recruiter')}
                  disabled={!browserRow.browserEnabled || browserState.linkedInSurfaceActionBusy !== null || !browserRow.hasRecruiterTab || extensionHere.signedInForOtherCompany}
                  className="rounded-full border border-violet-200 bg-violet-50 px-4 py-2 text-sm font-medium text-violet-700 hover:bg-violet-100 disabled:cursor-not-allowed disabled:opacity-50">
                  {browserState.linkedInSurfaceActionBusy === 'recruiter' ? 'Capturing candidates...' : 'Capture Recruiter'}
                </button>
              </div>
            </div>
          ) : (
            <>
              <ExtensionPlatformCard
                platform={browserRow}
                authenticated={extensionHere.authenticated}
                updating={(data.updatingWorkspacePlatform || data.updatingBrowserPlatform) === browserPlatform}
                onTogglePlatform={handlers.handleToggleExtensionPlatform}
              />
              <BrowserOperationsPanel
                loading={data.extensionLoading || data.extensionAuthenticating}
                authenticated={extensionHere.authenticated}
                platforms={[browserRow]}
                busyPlatform={browserState.browserAssistBusyPlatform}
                statusByPlatform={browserState.browserAssistStatusByPlatform}
                errorByPlatform={browserState.browserAssistErrorByPlatform}
                onRunBrowserAssist={handlers.handleRunPlatformBrowserAssist}
              />
            </>
          )}
        </Section>
      ) : null}

      <Section anchor={ENGAGEMENT_SETTINGS_ANCHORS.diagnostics} title="Diagnostics" testId="eng-settings-diagnostics">
        {healthForPlatform.length > 0 ? (
          <PlatformHealthStrip
            platforms={healthForPlatform}
            selectedPlatform={platform}
            organizationId={companyId}
            onHealthRefresh={data.refreshPlatformHealth}
            loading={data.platformHealthLoading}
          />
        ) : (
          <div className={`${CARD} text-sm text-gray-600`}>
            {data.platformHealthLoading ? 'Loading diagnostics…' : `No diagnostics reported for ${label}.`}
          </div>
        )}
      </Section>
    </div>
  );
}

// -- Connection ---------------------------------------------------------------------------------------------------

function ConnectionCard({ label, status, error, onRetry }: {
  label: string; status: ReturnType<typeof platformConnectionStatus>; error: string | null; onRetry: () => void;
}) {
  return (
    <div className={CARD} data-testid="eng-settings-connection-status" data-status={status}>
      {status === 'unknown' ? (
        <div role={error ? 'alert' : 'status'} className="flex flex-wrap items-center gap-3 text-sm">
          <span className={error ? 'text-red-800' : 'text-gray-600'}>
            {error
              ? `We couldn't load your connected platforms, so ${label}'s connection is unknown.`
              : `Checking the ${label} connection…`}
          </span>
          {error ? (
            <button type="button" onClick={onRetry} className="rounded-full border border-red-200 bg-white px-3 py-1 text-xs font-medium text-red-900 hover:bg-red-50">
              Retry
            </button>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <Pill
            tone={status === 'connected' ? 'green' : 'amber'}
            label={status === 'connected' ? 'Connected' : status === 'reconnect' ? 'Needs reconnecting' : 'Not connected'}
          />
          <span className="text-gray-700">
            {status === 'connected'
              ? `${label} is connected for this company.`
              : status === 'reconnect'
                ? `${label} stopped accepting the saved sign-in.`
                : `No ${label} account is connected for this company.`}
          </span>
          <Link href={SOCIAL_ACCOUNTS_HREF} className="rounded-full bg-gray-900 px-3 py-1 text-xs font-medium text-white hover:bg-gray-800">
            {status === 'connected' ? 'Manage accounts' : status === 'reconnect' ? 'Reconnect' : 'Connect'}
          </Link>
        </div>
      )}
    </div>
  );
}

// -- Official API check (C6) --------------------------------------------------------------------------------------

function OfficialCheckCard({ companyId, available, connection, syncNow, publishedPosts, syncCandidates, latestPublishedAt }: {
  companyId: string;
  available: boolean;
  connection: ReturnType<typeof platformConnectionStatus>;
  syncNow: () => Promise<{ processedPosts: number; ingestedComments: number; failedPosts: number; latestPublishedAt?: string | null } | null>;
  publishedPosts: number | null;
  syncCandidates: number | null;
  latestPublishedAt: string | null;
}) {
  const [check, setCheck] = useState<OfficialApiCheckState>({ status: 'not_run' });
  const inFlightRef = useRef(false);
  const companyRef = useRef(companyId);
  companyRef.current = companyId;
  useEffect(() => { setCheck({ status: 'not_run' }); }, [companyId]);

  const run = async () => {
    if (inFlightRef.current || !available) return;
    inFlightRef.current = true;
    const startedFor = companyId;
    setCheck({ status: 'running' });
    let outcome: OfficialApiCheckState;
    try {
      // useLinkedInEngagementWorkspace.syncNow stays the only caller of the check (one in flight per company)
      outcome = officialCheckOutcomeFromResult(await syncNow());
    } catch (err) {
      outcome = officialCheckOutcomeFromError(err);
    } finally {
      inFlightRef.current = false;
    }
    if (companyRef.current !== startedFor) return;
    setCheck(outcome);
  };

  const result = officialCheckResultText(check, publishedPosts);
  return (
    <div className={CARD}>
      <p className="text-sm text-gray-700">
        Reads comments from the official LinkedIn API on posts published from Omnivyra in the last {OFFICIAL_CHECK_LOOKBACK_DAYS} days.
        Direct messages are not available through it.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => void run()} disabled={!available || check.status === 'running'} aria-busy={check.status === 'running'}
          data-testid="eng-settings-official-check-button"
          className="rounded-full bg-gray-900 px-4 py-2 text-sm font-medium text-white hover:bg-gray-800 disabled:cursor-not-allowed disabled:opacity-50">
          {check.status === 'running' ? OFFICIAL_CHECK_BUSY_LABEL : OFFICIAL_CHECK_BUTTON_LABEL}
        </button>
        {!available ? (
          <span className="text-xs text-gray-500">
            {connection === 'unknown' ? 'Available once the LinkedIn connection is known.' : 'Connect a LinkedIn account first.'}
          </span>
        ) : null}
      </div>
      {result ? (
        <p role="status" data-testid="eng-settings-official-check-result" data-status={check.status}
          className={`mt-3 rounded-xl border px-3 py-2 text-sm ${check.status === 'failed' ? 'border-red-200 bg-red-50 text-red-800'
            : check.status === 'unknown' ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-gray-200 bg-gray-50 text-gray-800'}`}>
          {result}
        </p>
      ) : null}
      <dl className="mt-3 grid gap-2 text-xs text-gray-600 sm:grid-cols-3">
        <div><dt className="font-medium text-gray-900">Last published LinkedIn post</dt><dd>{formatWhen(latestPublishedAt)}</dd></div>
        <div><dt className="font-medium text-gray-900">Published in the last {OFFICIAL_CHECK_LOOKBACK_DAYS} days</dt><dd>{publishedPosts ?? '—'}</dd></div>
        <div><dt className="font-medium text-gray-900">Posts that can be checked</dt><dd>{syncCandidates ?? '—'}</dd></div>
      </dl>
    </div>
  );
}

// -- Readiness and blockers ---------------------------------------------------------------------------------------

function LinkedInReadiness({ overview, loading, error, extensionAuthenticated, extensionSignedInForOtherCompany, onRefresh }: {
  overview: {
    connected: boolean; activeAccountCount: number; publishedPosts: number; syncCandidates: number; rawComments: number;
    inboxThreads: number; dmThreads: number; blockers: string[];
  } | null;
  loading: boolean;
  error: string | null;
  extensionAuthenticated: boolean;
  extensionSignedInForOtherCompany: boolean;
  onRefresh: () => void;
}) {
  const blockers = overview?.blockers ?? [];
  return (
    <div className={CARD}>
      <div className="flex flex-wrap items-center gap-2">
        <Pill tone={overview?.connected ? 'green' : 'amber'} label={overview?.connected ? 'Company connection ready' : 'Company connection missing'} />
        <Pill tone={overview && overview.syncCandidates > 0 ? 'green' : 'amber'}
          label={overview && overview.syncCandidates > 0 ? 'Backend sync ready' : 'Backend sync needs published LinkedIn posts'} />
        <Pill tone={extensionAuthenticated ? 'green' : 'amber'}
          label={extensionAuthenticated ? 'Extension authenticated' : extensionSignedInForOtherCompany ? 'Extension signed in for another company' : 'Extension needs auth'} />
        <button type="button" onClick={onRefresh} disabled={loading}
          className="ml-auto rounded-full border border-gray-200 bg-white px-3 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50">
          Refresh LinkedIn
        </button>
      </div>
      <div className="mt-3" data-testid="eng-settings-blockers">
        {error ? (
          <p role="alert" className="text-sm text-red-700">{error}</p>
        ) : !overview ? (
          <p className="text-sm text-gray-600">{loading ? 'Loading…' : 'LinkedIn readiness is not available.'}</p>
        ) : blockers.length > 0 ? (
          <ul className="space-y-2">
            {blockers.map((b) => <li key={b} className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{b}</li>)}
          </ul>
        ) : (
          <p className="text-sm text-emerald-700">No blockers reported for published-post comment sync.</p>
        )}
      </div>
      {overview ? (
        <dl className="mt-3 grid grid-cols-2 gap-2 text-xs text-gray-600 sm:grid-cols-5">
          <div><dt className="font-medium text-gray-900">Connected accounts</dt><dd>{overview.activeAccountCount}</dd></div>
          <div><dt className="font-medium text-gray-900">Published posts</dt><dd>{overview.publishedPosts}</dd></div>
          <div><dt className="font-medium text-gray-900">Stored comments</dt><dd>{overview.rawComments}</dd></div>
          <div><dt className="font-medium text-gray-900">Inbox threads</dt><dd>{overview.inboxThreads}</dd></div>
          <div><dt className="font-medium text-gray-900">DM threads</dt><dd>{overview.dmThreads}</dd></div>
        </dl>
      ) : null}
    </div>
  );
}
