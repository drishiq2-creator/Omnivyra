import React from 'react';
import PlatformIcon from '@/components/ui/PlatformIcon';
import { getPlatformLabel } from '@/utils/platformIcons';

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
}: ExtensionStatusPanelProps) {
  const pairingOnly = !showPlatformGrid;
  // UAT-001: a failed Connect used to be an unhandled rejection - nothing on screen. Show it.
  const [connectError, setConnectError] = React.useState<string | null>(null);
  const handleConnect = async () => {
    if (!onConnect) return;
    setConnectError(null);
    try {
      await onConnect();
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      // A timeout means the extension never answered: say what to do, not the internal message name.
      setConnectError(/timed out/i.test(message)
        ? 'The extension did not respond. Check that "Omnivyra for LinkedIn" is installed and enabled in this Chrome profile, reload this page, then press Connect extension again.'
        : message || 'The extension could not be connected. Please try again.');
    }
  };
  // In the pairing-only view an unreachable extension is usually simply not installed in this browser: say that,
  // neutrally, instead of a red "Disconnected".
  const statusText = error
    ? (pairingOnly ? 'Not detected' : 'Disconnected')
    : authenticated ? 'Connected' : 'Needs sign-in';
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
              ) : (
                <>
                  <li>Press Connect extension.</li>
                  <li>When the status shows Connected, reload any open LinkedIn tabs.</li>
                </>
              )}
            </ol>
          ) : null}
          {pairingOnly ? <p className="mt-1 text-xs text-slate-500">{PAIRING_SCOPE_NOTE}</p> : null}
          {connectError ? <p role="alert" className="mt-2 text-sm text-red-700">{connectError}</p> : null}
          <div className="mt-3 flex flex-wrap gap-3 text-xs text-slate-500">
            <span>Org: <strong className="text-slate-700">{orgId || 'Unknown'}</strong></span>
            <span>User: <strong className="text-slate-700">{userLabel || 'Unknown'}</strong></span>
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
                  : 'Connect extension'}
            </button>
          )}
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex items-center rounded-full border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
          >
            Refresh extension
          </button>
        </div>
      </div>

      {showPlatformGrid ? (
      <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {platforms.map((platform) => {
          const meta = getPlatformStateMeta(platform, authenticated);
          const label = getPlatformLabel(platform.platform);
          const isUpdating = updatingPlatform === platform.platform;

          return (
            <div
              key={platform.platform}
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
        })}
      </div>
      ) : null}
    </div>
  );
}
