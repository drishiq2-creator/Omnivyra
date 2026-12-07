import React from 'react';
import PlatformIcon from '@/components/ui/PlatformIcon';
import { getPlatformLabel } from '@/utils/platformIcons';
import { useCompanyContext } from '@/components/CompanyContext';
import { PairingRefusalError, cooldownSecondsLeft, cooldownText } from '@/hooks/extensionPairingRefusal';
import ExtensionSessionRevokeControls, { RevokeResultCarryOver } from '@/components/prospects/salesnav/ExtensionSessionRevokeControls';
import { canSeeRevokeAdminControls } from '@/components/prospects/salesnav/extensionSessionRevokeClient';
import { clearExtensionAutoPairSuppression, suppressExtensionAutoPair } from '@/lib/extensionAutoPairSuppression';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The signed-in user's companies and name, from Omnivyra's own session (null outside the provider, e.g. a test). */
function useTrustedIdentity(): {
  companies: ReadonlyArray<{ company_id: string; name: string }>; userId: string | null; userName: string;
  selectedCompanyId: string; userRole: string | null; serverUserId: string | null;
} | null {
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const ctx = useCompanyContext();
    return {
      companies: ctx.companies ?? [], userId: ctx.user?.userId ?? null, userName: ctx.userName ?? '',
      selectedCompanyId: ctx.selectedCompanyId ?? '', userRole: ctx.userRole ?? null,
      // the #503 F-1 rule: only a server-supplied user id keys the auto-reconnect stop
      serverUserId: ctx.user?.userIdSource === 'server' ? ctx.user.userId ?? null : null,
    };
  } catch {
    return null;
  }
}

/**
 * UAT-03 (owner 2026-12-03): the panel names the company and the person, never their ids. Names come ONLY from this
 * Omnivyra page's own signed-in session (CompanyContext: the user's companies and name), matched against the ids the
 * extension reports - never from anything the extension or a provider page could supply. An id that matches nothing
 * here is described, not printed.
 */
export function extensionOrgText(orgId: string | null | undefined, companies: ReadonlyArray<{ company_id: string; name: string }>): string {
  if (!orgId) return 'Not signed in';
  const name = companies.find((c) => c.company_id === orgId)?.name?.trim();
  return name || 'A company you are not signed in to here';
}
export function extensionUserText(userLabel: string | null | undefined, me: { userId: string | null; userName: string } | null): string {
  if (!userLabel) return 'Not signed in';
  if (!UUID_RE.test(userLabel)) return userLabel;               // an email or a name, as before
  if (me?.userId && userLabel === me.userId) return me.userName?.trim() || 'You';
  return 'Another Omnivyra user';
}

type PlatformRow = {
  platform: string;
  connected: boolean;
  workspaceEnabled: boolean;
  browserEnabled: boolean;
  hasOpenTab: boolean;
  openTabCount: number;
  hasMessagingTab?: boolean;
  hasFeedTab?: boolean;
  hasSalesNavigatorTab?: boolean;
  hasRecruiterTab?: boolean;
};

interface ExtensionStatusPanelProps {
  loading: boolean;
  error: string | null;
  authenticated: boolean;
  /** CT gap E-3: the extension is signed in, but for ANOTHER company than the active one (authenticated is then false). */
  signedInForOtherCompany?: boolean;
  orgId?: string | null;
  userLabel?: string | null;
  runtimeId?: string | null;
  version?: string | null;
  platforms: PlatformRow[];
  updatingPlatform?: string | null;
  authenticating?: boolean;
  onRefresh: () => void;
  onTogglePlatform: (platform: string, enabled: boolean) => Promise<void>;
  onConnect?: () => Promise<void> | void;
  /**
   * UAT-001: false = PAIRING-ONLY view (the default production view): extension status plus Connect / Refresh,
   * and NO per-platform grid. The grid describes browser-assist surfaces (other platforms' browser fallback, Sales
   * Navigator / Recruiter workflows) that are not available, so it renders only when the browser-assist runtime
   * flag is on. Defaults to true so existing callers keep their behaviour.
   */
  showPlatformGrid?: boolean;
  /**
   * Engagement redesign (map 4b): false when the page renders RevokeResultCarryOver itself OUTSIDE its per-company key
   * (the settings page, as the Sales Navigator page does), so a carried result is shown once. Default true.
   */
  showRevokeCarryOver?: boolean;
}

/** UAT-001: what the pairing-only view says about scope - accurate about what this extension does and does not do. */
export const PAIRING_SCOPE_NOTE =
  'This connects the "Omnivyra for LinkedIn" extension, which works on LinkedIn only. The separate Omnivyra Sales Navigator extension is signed in from Prospects → Sales Navigator, once Sales Navigator is enabled after legal review.';

function getPlatformStateMeta(platform: PlatformRow, authenticated: boolean) {
  if (!platform.workspaceEnabled) {
    return {
      dot: 'bg-slate-400',
      label: 'Off in workspace'
    };
  }

  if (!platform.browserEnabled) {
    return {
      dot: 'bg-amber-500',
      label: 'Browser toggle off'
    };
  }

  if (!authenticated) {
    return {
      dot: 'bg-amber-500',
      label: 'Needs auth'
    };
  }

  if (platform.hasOpenTab) {
    if (platform.platform === 'linkedin' && platform.hasMessagingTab) {
      return {
        dot: 'bg-emerald-500',
        label: 'Messaging tab active'
      };
    }

    if (platform.platform === 'linkedin' && platform.hasSalesNavigatorTab) {
      return {
        dot: 'bg-emerald-500',
        label: 'Sales Navigator tab active'
      };
    }

    if (platform.platform === 'linkedin' && platform.hasRecruiterTab) {
      return {
        dot: 'bg-emerald-500',
        label: 'Recruiter tab active'
      };
    }

    if (platform.platform === 'linkedin' && platform.hasFeedTab) {
      return {
        dot: 'bg-amber-500',
        label: 'Feed tab active'
      };
    }

    if (platform.hasMessagingTab) {
      return {
        dot: 'bg-emerald-500',
        label: 'Messaging surface active'
      };
    }

    if (platform.hasFeedTab) {
      return {
        dot: 'bg-amber-500',
        label: 'Feed surface active'
      };
    }

    return {
      dot: 'bg-emerald-500',
      label: `${platform.openTabCount} tab${platform.openTabCount === 1 ? '' : 's'} active`
    };
  }

  return {
    dot: 'bg-amber-500',
    label: 'Enabled, no tab open'
  };
}

export function ExtensionStatusPanel({
  loading,
  error,
  authenticated,
  signedInForOtherCompany = false,
  orgId,
  userLabel,
  runtimeId,
  version,
  platforms,
  updatingPlatform,
  authenticating,
  onRefresh,
  onTogglePlatform,
  onConnect,
  showPlatformGrid = true,
  showRevokeCarryOver = true,
}: ExtensionStatusPanelProps) {
  const pairingOnly = !showPlatformGrid;
  const trusted = useTrustedIdentity();
  // UAT-001: a failed Connect used to be an unhandled rejection - nothing on screen. Show it.
  const [connectError, setConnectError] = React.useState<string | null>(null);
  // UAT-04: a revocation cooldown is a countdown to the server's deadline, not a sentence that stays forever.
  const [cooldownUntil, setCooldownUntil] = React.useState<number | null>(null);
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!cooldownUntil) return;
    const id = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (now >= cooldownUntil) { setCooldownUntil(null); setConnectError(null); }
    }, 1000);
    return () => window.clearInterval(id);
  }, [cooldownUntil]);
  // A connection that now works (this page, the auto-connect, or another tab) ends any earlier failure message.
  React.useEffect(() => {
    if (authenticated) { setConnectError(null); setCooldownUntil(null); }
  }, [authenticated]);
  const handleConnect = async () => {
    if (!onConnect) return;
    // An explicit Connect for the selected company ends the post-revoke "no automatic reconnect" (G F-W2).
    if (trusted?.selectedCompanyId) clearExtensionAutoPairSuppression(trusted.serverUserId, trusted.selectedCompanyId);
    setConnectError(null);
    setCooldownUntil(null);
    try {
      await onConnect();
    } catch (err) {
      if (err instanceof PairingRefusalError && err.cooldownUntilMs) {
        setNowMs(Date.now());
        setCooldownUntil(err.cooldownUntilMs);
      }
      const message = err instanceof Error ? err.message : '';
      // A timeout means the extension never answered: say what to do, not the internal message name.
      setConnectError(/timed out/i.test(message)
        ? 'The extension did not respond. Check that "Omnivyra for LinkedIn" is installed and enabled in this Chrome profile, reload this page, then press Connect extension again.'
        : message || 'The extension could not be connected. Please try again.');
    }
  };
  // Owner 2026-12-05 (LinkedIn Engagement): "Revoke extension access" opens the SAME server-side revoke controls as the
  // Sales Navigator panel (D5 ExtensionSessionRevokeControls over POST /api/extension-sessions/revoke), opening on
  // LinkedIn Engagement. The company is ONLY the one selected on this page (CompanyContext), never the org the
  // extension reports; no selected company = no revoke action. Admin scopes are display-gated exactly as there.
  const revokeCompanyId = trusted?.selectedCompanyId && UUID_RE.test(trusted.selectedCompanyId) ? trusted.selectedCompanyId : null;
  const [revokeOpen, setRevokeOpen] = React.useState(false);
  const revokeCompanyName = revokeCompanyId ? trusted?.companies.find((c) => c.company_id === revokeCompanyId)?.name?.trim() || undefined : undefined;
  // Owner 2026-12-06 (G F-W2 / D-2, "stop auto-reconnect", whole browser): a revoke the SERVER CONFIRMED that covers
  // MY LinkedIn Engagement sessions (scope self, or the whole company, or me chosen by name; product LinkedIn Engagement
  // or both) stops automatic pairing in this browser for me and THAT company, until Connect extension is pressed.
  const myUserId = trusted?.serverUserId ?? null;
  const onRevoked = (r: { companyId: string; scope: string; product: string; userId?: string }) => {
    if (r.product === 'salesnav' || !myUserId) return;
    const coversMe = r.scope === 'self' || r.scope === 'company' || (r.scope === 'user' && r.userId === myUserId);
    if (coversMe) suppressExtensionAutoPair(myUserId, r.companyId);
  };
  // In the pairing-only view an unreachable extension is usually simply not installed in this browser: say that,
  // neutrally, instead of a red "Disconnected".
  // CT gap E-3: another company's session is neither "Connected" nor a plain sign-in; reconnecting is the user's choice
  const otherCompany = !error && !authenticated && signedInForOtherCompany;
  const statusText = error
    ? (pairingOnly ? 'Not detected' : 'Disconnected')
    : authenticated ? 'Connected' : otherCompany ? 'Signed in for another company' : 'Needs sign-in';
  const statusTone = error
    ? (pairingOnly ? 'bg-slate-100 text-slate-700' : 'bg-red-50 text-red-700')
    : authenticated ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700';
  const dotTone = error ? (pairingOnly ? 'bg-slate-400' : 'bg-red-500') : authenticated ? 'bg-emerald-500' : 'bg-amber-500';
  const description = error
    ? (pairingOnly
      ? 'The Omnivyra for LinkedIn extension was not detected in this browser. Install it, then press Refresh extension.'
      : 'The Engagement Center cannot currently reach the browser extension on this page.')
    : authenticated
      ? (pairingOnly
        ? 'The Omnivyra for LinkedIn extension is connected to Omnivyra.'
        : 'The browser extension is connected and ready to manage supported social platforms.')
      : otherCompany
        ? 'The extension is signed in to Omnivyra for another company, so it is not working for this company. Press Reconnect extension for this company to connect it here; it then stops working for the other company.'
      : (pairingOnly
        ? 'The extension is installed but not yet connected to Omnivyra. Press Connect extension.'
        : 'The extension is reachable, but it still needs to be authenticated to Omnivyra.');
  return (
    <div className="mt-4 rounded-2xl border border-slate-200 bg-white/90 p-4 shadow-sm">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <span className={`h-2.5 w-2.5 rounded-full ${dotTone}`} />
            <p className="text-sm font-semibold text-slate-900">{pairingOnly ? 'Omnivyra for LinkedIn extension' : 'Omnivyra Extension'}</p>
            <span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${statusTone}`}>
              {statusText}
            </span>
          </div>
          <p className="mt-2 text-sm text-slate-600">{description}</p>
          {pairingOnly ? (
            <ol data-testid="pairing-steps" className="mt-2 list-decimal space-y-0.5 pl-5 text-xs text-slate-600">
              {error ? (
                <>
                  <li>Install the &quot;Omnivyra for LinkedIn&quot; extension in this Chrome profile and make sure it is enabled.</li>
                  <li>Reload this page, then press Connect extension.</li>
                </>
              ) : authenticated ? (
                <li>Reload any LinkedIn tab that was open before you connected, so it picks up the connection.</li>
              ) : otherCompany ? (
                <>
                  <li>Press Reconnect extension for this company.</li>
                  <li>When the status shows Connected, reload any open LinkedIn tabs.</li>
                </>
              ) : (
                <>
                  <li>Press Connect extension.</li>
                  <li>When the status shows Connected, reload any open LinkedIn tabs.</li>
                </>
              )}
            </ol>
          ) : null}
          {pairingOnly ? <p className="mt-1 text-xs text-slate-500">{PAIRING_SCOPE_NOTE}</p> : null}
          {connectError ? (
            <p role="alert" className="mt-2 text-sm text-red-700" data-testid="extension-connect-error">
              {cooldownUntil ? cooldownText(cooldownSecondsLeft(cooldownUntil, nowMs)) : connectError}
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-3 text-xs text-slate-500">
            <span>Company: <strong className="text-slate-700" data-testid="extension-org">{extensionOrgText(orgId, trusted?.companies ?? [])}</strong></span>
            <span>User: <strong className="text-slate-700" data-testid="extension-user">{extensionUserText(userLabel, trusted)}</strong></span>
            <span>Runtime: <strong className="text-slate-700">{runtimeId || 'Unavailable'}</strong></span>
            <span>Version: <strong className="text-slate-700">{version || 'Unavailable'}</strong></span>
          </div>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          {onConnect && (
            <button
              type="button"
              onClick={() => void handleConnect()}
              disabled={Boolean(authenticating) || loading}
              className="inline-flex items-center rounded-full border border-blue-600 bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {authenticating
                ? 'Connecting…'
                : authenticated
                  ? 'Reconnect extension'
                  : otherCompany ? 'Reconnect extension for this company' : 'Connect extension'}
            </button>
          )}
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex items-center rounded-full border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
          >
            Refresh extension
          </button>
          {revokeCompanyId ? (
            <button
              type="button"
              aria-expanded={revokeOpen}
              onClick={() => setRevokeOpen((v) => !v)}
              className="inline-flex items-center rounded-full border border-red-200 bg-white px-4 py-2 text-sm font-medium text-red-700 transition hover:bg-red-50"
            >
              Revoke extension access
            </button>
          ) : null}
        </div>
      </div>
      {trusted && showRevokeCarryOver ? <RevokeResultCarryOver companies={trusted.companies} /> : null}
      {revokeCompanyId && revokeOpen ? (
        <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700" data-testid="engagement-revoke">
          <p>
            Signing out in the extension&apos;s own menu ends the session in this browser only. Revoking here ends it on
            Omnivyra&apos;s servers, in every browser where it is signed in{revokeCompanyName ? <> for {revokeCompanyName}</> : null}.
            After you revoke your own access, Omnivyra pages in this browser no longer reconnect the extension
            automatically; press Connect extension when you want to use it again.
          </p>
          <ExtensionSessionRevokeControls
            key={revokeCompanyId}
            companyId={revokeCompanyId}
            defaultProduct="linkedin_engagement"
            companyName={revokeCompanyName}
            onRevoked={onRevoked}
            isCompanyAdmin={canSeeRevokeAdminControls({ userRole: trusted?.userRole, userId: trusted?.userId })}
          />
        </div>
      ) : null}

      {showPlatformGrid ? (
      <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {platforms.map((platform) => (
          <ExtensionPlatformCard
            key={platform.platform}
            platform={platform}
            authenticated={authenticated}
            updating={updatingPlatform === platform.platform}
            onTogglePlatform={onTogglePlatform}
          />
        ))}
      </div>
      ) : null}
    </div>
  );
}

/**
 * One platform's browser-extension card (status line, description, workspace on/off switch). Used by the panel's grid
 * and, in the Engagement redesign, on that platform's settings page.
 */
export function ExtensionPlatformCard({
  platform,
  authenticated,
  updating,
  onTogglePlatform,
}: {
  platform: PlatformRow;
  authenticated: boolean;
  updating: boolean;
  onTogglePlatform: (platform: string, enabled: boolean) => Promise<void>;
}) {
  const meta = getPlatformStateMeta(platform, authenticated);
  const label = getPlatformLabel(platform.platform);
  const isUpdating = updating;
  return (
    <div
      className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <PlatformIcon platform={platform.platform} size={16} />
          <div>
            <p className="text-sm font-semibold text-slate-900">{label}</p>
            <div className="mt-1 flex items-center gap-2 text-xs text-slate-500">
              <span className={`h-2 w-2 rounded-full ${meta.dot}`} />
              <span>{meta.label}</span>
            </div>
          </div>
        </div>

        <label className="relative inline-flex cursor-pointer items-center">
          <input
            type="checkbox"
            className="peer sr-only"
            checked={platform.workspaceEnabled}
            disabled={isUpdating}
            onChange={(event) => void onTogglePlatform(platform.platform, event.target.checked)}
          />
          <div className="h-6 w-11 rounded-full bg-slate-300 transition peer-checked:bg-blue-600 peer-disabled:opacity-50 after:absolute after:left-[2px] after:top-[2px] after:h-5 after:w-5 after:rounded-full after:bg-white after:transition-all after:content-[''] peer-checked:after:translate-x-full" />
        </label>
      </div>

      <p className="mt-3 text-xs text-slate-500">
        {platform.connected
          ? platform.browserEnabled
            ? platform.platform === 'linkedin' && platform.hasMessagingTab
              ? 'Connected for this company. LinkedIn Messaging is open and browser fallback is ready for DM actions.'
              : platform.platform === 'linkedin' && platform.hasFeedTab
                ? 'Connected for this company. A LinkedIn feed tab is open, but DM actions still need LinkedIn Messaging.'
                : platform.platform === 'linkedin' && platform.hasSalesNavigatorTab
                  ? 'Connected for this company. Sales Navigator is open and ready for browser-assisted lead workflows.'
                  : platform.platform === 'linkedin' && platform.hasRecruiterTab
                    ? 'Connected for this company. Recruiter is open and ready for browser-assisted candidate workflows.'
                : platform.hasMessagingTab
                  ? `Connected for this company. ${label} messaging surface is open and browser fallback is ready.`
                  : platform.hasFeedTab
                    ? `Connected for this company. ${label} feed surface is open.`
                : 'Connected for this company and available in the browser extension.'
            : 'Connected for this company, but disabled in the browser extension.'
          : 'Not connected for this company yet.'}
      </p>
    </div>
  );
}
