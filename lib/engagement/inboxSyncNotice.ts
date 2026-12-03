/**
 * What the engagement inbox says when the queue is empty and the browser inbox has not been confirmed fresh.
 *
 * While browser collection is suspended (R-3, lib/engagement/browserSyncSuspension.ts) nothing is "checking":
 * runPlatformSyncAndRefresh returns at once. The inbox therefore states three separate facts instead of a
 * perpetual "Checking latest messages":
 *   - browser collection (Chrome extension): suspended;
 *   - the official LinkedIn API: what it covers (comments on posts published through Omnivyra, never direct
 *     messages) and the result of the last check run from this page;
 *   - the LinkedIn account connection: connected / not connected / unknown (the read failed).
 * The only action offered while suspended is the official-API comment check (POST /api/engagement/linkedin/sync),
 * and only when LinkedIn is connected. It never touches the browser sync path.
 *
 * "Checking latest messages" is used only while a check is actually running.
 */
import { BROWSER_SYNC_SUSPENDED_NOTICE } from '@/lib/engagement/browserSyncSuspension';

export type InboxSyncTrust = {
  status: 'idle' | 'syncing' | 'fresh' | 'warning' | 'failed';
  lastSyncedAt: number | null;
  message: string | null;
};

export type LinkedInConnectionState = 'connected' | 'not_connected' | 'unknown';

export type OfficialApiCheckState =
  | { status: 'not_run' }
  | { status: 'running' }
  | { status: 'done'; processedPosts: number; ingestedComments: number; failedPosts: number }
  | { status: 'failed'; message: string };

export type InboxSyncNoticeLine = {
  key: 'browser' | 'official_api' | 'auth';
  label: string;
  text: string;
};

export type InboxSyncNotice = {
  kind: 'checking' | 'unconfirmed' | 'browser_collection_suspended';
  title: string;
  description: string;
  lines: InboxSyncNoticeLine[];
  action: { label: string; busy: boolean; disabled: boolean } | null;
};

export const INBOX_SYNC_SUSPENDED_TITLE = 'Browser collection is suspended';
export const INBOX_SYNC_CHECKING_TITLE = 'Checking latest messages';
export const INBOX_SYNC_UNCONFIRMED_TITLE = 'Latest messages not confirmed';
export const OFFICIAL_API_CHECK_LABEL = 'Check LinkedIn post comments (official API)';
export const OFFICIAL_API_CHECK_BUSY_LABEL = 'Checking LinkedIn post comments…';

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function officialApiText(connection: LinkedInConnectionState, check: OfficialApiCheckState): string {
  if (connection === 'not_connected') return 'Not available: no LinkedIn account is connected.';
  if (connection === 'unknown') return 'Unknown: the LinkedIn connection could not be read.';
  switch (check.status) {
    case 'running':
      return 'Checking comments on your published LinkedIn posts…';
    case 'failed':
      return `Last check failed: ${check.message}`;
    case 'done': {
      if (check.processedPosts === 0) return 'Last check: no published LinkedIn posts to check.';
      const parts = [
        `${plural(check.processedPosts, 'published post', 'published posts')} checked`,
        `${plural(check.ingestedComments, 'comment', 'comments')} stored`,
      ];
      if (check.failedPosts > 0) {
        parts.push(`${plural(check.failedPosts, 'post', 'posts')} could not be read`);
      }
      return `Last check: ${parts.join(', ')}.`;
    }
    default:
      return 'Comments on posts published through Omnivyra are fetched from the official LinkedIn API. '
        + 'Direct messages are not available through it. Not checked from this page yet.';
  }
}

function authText(connection: LinkedInConnectionState): string {
  if (connection === 'connected') return 'Connected';
  if (connection === 'not_connected') return 'Not connected';
  return 'Unknown: the connected accounts could not be read.';
}

export function deriveInboxSyncNotice(input: {
  suspended: boolean;
  trust: InboxSyncTrust;
  linkedInConnection: LinkedInConnectionState;
  officialApiCheck: OfficialApiCheckState;
  officialApiCheckAvailable: boolean;
}): InboxSyncNotice {
  const { suspended, trust, linkedInConnection, officialApiCheck, officialApiCheckAvailable } = input;

  if (suspended) {
    const running = officialApiCheck.status === 'running';
    return {
      kind: 'browser_collection_suspended',
      title: INBOX_SYNC_SUSPENDED_TITLE,
      description: BROWSER_SYNC_SUSPENDED_NOTICE,
      lines: [
        {
          key: 'browser',
          label: 'Browser collection',
          text: 'Suspended. The Chrome extension collects nothing, so no new direct messages reach Needs Response.',
        },
        {
          key: 'official_api',
          label: 'Official LinkedIn API',
          text: officialApiText(linkedInConnection, officialApiCheck),
        },
        { key: 'auth', label: 'LinkedIn account', text: authText(linkedInConnection) },
      ],
      action:
        linkedInConnection === 'connected' && officialApiCheckAvailable
          ? {
              label: running ? OFFICIAL_API_CHECK_BUSY_LABEL : OFFICIAL_API_CHECK_LABEL,
              busy: running,
              disabled: running,
            }
          : null,
    };
  }

  if (trust.status === 'syncing') {
    return {
      kind: 'checking',
      title: INBOX_SYNC_CHECKING_TITLE,
      description: trust.message || 'Omnivyra is refreshing the browser inbox before showing the queue.',
      lines: [],
      action: { label: 'Checking latest messages…', busy: true, disabled: true },
    };
  }

  return {
    kind: 'unconfirmed',
    title: INBOX_SYNC_UNCONFIRMED_TITLE,
    description: trust.message || 'The browser inbox has not been checked in this session yet.',
    lines: [],
    action: { label: 'Check latest messages', busy: false, disabled: false },
  };
}
