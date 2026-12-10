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

export type LinkedInConnectionState = 'connected' | 'not_connected' | 'unknown' | 'loading';

/** useCompanyIntegrations.listState: only a list that was actually read ('ready') can say "not connected". */
export type IntegrationsListState = 'loading' | 'ready' | 'unknown';

export function linkedInConnectionFromList(
  listState: IntegrationsListState,
  hasLinkedInConnection: boolean,
): LinkedInConnectionState {
  if (listState !== 'ready') return listState;
  return hasLinkedInConnection ? 'connected' : 'not_connected';
}

export type OfficialApiCheckState =
  | { status: 'not_run' }
  | { status: 'running' }
  | {
      status: 'done'; processedPosts: number; ingestedComments: number; failedPosts: number;
      /** The sync result's posts[0].published_at over the same window: null = nothing published; undefined = not known. */
      latestPublishedAt?: string | null;
    }
  | { status: 'failed'; message: string }
  /** Lost response, network drop or a 5xx partway: the server may have stored comments. */
  | { status: 'unknown' };

/**
 * Thrown by useLinkedInEngagementWorkspace.syncNow. 'refused' = the server answered 4xx before doing any work;
 * 'unknown' = network drop, 5xx or an unreadable answer, so comments may already have been stored.
 */
export class LinkedInSyncError extends Error {
  readonly outcome: 'refused' | 'unknown';
  readonly status: number | null;

  constructor(message: string, outcome: 'refused' | 'unknown', status: number | null) {
    super(message);
    this.name = 'LinkedInSyncError';
    this.outcome = outcome;
    this.status = status;
  }
}

/**
 * The outcome of one official-API check, from what syncNow answered. ONE classification for every caller (the inbox
 * notice and the LinkedIn settings page): null = nothing was sent (LinkedIn not enabled / no company) -> failed;
 * a 4xx refusal before any work -> failed; anything else thrown (lost response, 5xx partway, timeout) -> unknown,
 * because comments may already be stored.
 */
export function officialCheckOutcomeFromResult(result: {
  processedPosts: number; ingestedComments: number; failedPosts: number; latestPublishedAt?: string | null;
} | null): OfficialApiCheckState {
  if (!result) return { status: 'failed', message: 'The LinkedIn check did not run.' };
  return {
    status: 'done',
    processedPosts: result.processedPosts,
    ingestedComments: result.ingestedComments,
    failedPosts: result.failedPosts,
    // C6: tells "nothing published" from "published, none checkable"; a response without the field = not known
    latestPublishedAt: result.latestPublishedAt,
  };
}

export function officialCheckOutcomeFromError(error: unknown): OfficialApiCheckState {
  return error instanceof LinkedInSyncError && error.outcome === 'refused'
    ? { status: 'failed', message: error.message }
    : { status: 'unknown' };
}

// Bounds of syncLinkedInEngagement (backend/services/linkedinEngagementWorkspaceService.ts: SYNC_LOOKBACK_DAYS,
// MAX_SYNC_POSTS). A copy because that module is server-only; a parity test reads both.
export const OFFICIAL_CHECK_LOOKBACK_DAYS = 30;
export const OFFICIAL_CHECK_MAX_POSTS = 20;

/** Shown wherever a check's outcome is unknown (lost response, timeout, 408 / 5xx): comments may be stored. */
export const OFFICIAL_CHECK_UNKNOWN_TEXT =
  'The result of the last check is unknown; some comments may have been stored.';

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

/**
 * Engagement redesign C6 (map 1j, owner defect): the outcome of the official-API comment check, always named.
 *   (a) nothing published in the window; (b) published, but none checkable (no LinkedIn post id / linked account);
 *   (c) N checked, M stored, K unreadable; (d) failed / unknown / running. null = not run.
 * `publishedPosts` is the overview's count (optional): it names the number in (b) and decides when the sync result
 * does not carry latestPublishedAt. With neither, no reason is invented.
 */
export function officialCheckResultText(check: OfficialApiCheckState, publishedPosts?: number | null): string | null {
  switch (check.status) {
    case 'not_run':
      return null;
    case 'running':
      return 'Checking comments on your published LinkedIn posts…';
    case 'failed':
      return `Last check failed: ${check.message}`;
    case 'unknown':
      return OFFICIAL_CHECK_UNKNOWN_TEXT;
    case 'done': {
      if (check.processedPosts === 0) {
        const count = typeof publishedPosts === 'number' && Number.isFinite(publishedPosts) ? publishedPosts : null;
        const published = check.latestPublishedAt === null ? false
          : typeof check.latestPublishedAt === 'string' ? true
          : count === null ? null : count > 0;
        if (published === false) {
          return `No LinkedIn posts published from Omnivyra in the last ${OFFICIAL_CHECK_LOOKBACK_DAYS} days, so there are no comments to check.`;
        }
        if (published === true) {
          const head = count && count > 0
            ? `${plural(count, 'LinkedIn post', 'LinkedIn posts')} published`
            : 'Posts were published';
          return `${head} from Omnivyra in the last ${OFFICIAL_CHECK_LOOKBACK_DAYS} days, but none can be checked `
            + '(missing LinkedIn post id or account).';
        }
        return 'No LinkedIn posts were checked.';
      }
      const parts = [
        `${plural(check.processedPosts, 'post', 'posts')} checked`,
        `${plural(check.ingestedComments, 'comment', 'comments')} stored`,
      ];
      if (check.failedPosts > 0) {
        parts.push(`${plural(check.failedPosts, 'post', 'posts')} could not be read`);
      }
      return `${parts.join(', ')}.`;
    }
    default:
      return null;
  }
}

/** "No ..." -> "no ...", "Posts ..." -> "posts ..."; a leading digit is kept. */
function lowerFirst(text: string): string {
  return /^[A-Z][a-z]/.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

function officialApiText(connection: LinkedInConnectionState, check: OfficialApiCheckState): string {
  if (connection === 'loading') return 'Waiting for the LinkedIn connection status.';
  if (connection === 'not_connected') return 'Not available: no LinkedIn account is connected.';
  if (connection === 'unknown') return 'Unknown: the LinkedIn connection could not be read.';
  switch (check.status) {
    case 'running':
    case 'failed':
    case 'unknown':
      return officialCheckResultText(check) ?? '';
    case 'done':
      return `Last check: ${lowerFirst(officialCheckResultText(check) ?? '')}`;
    default:
      return `When you run a check, Omnivyra reads comments from the official LinkedIn API for up to ${OFFICIAL_CHECK_MAX_POSTS} posts `
        + `published through Omnivyra in the last ${OFFICIAL_CHECK_LOOKBACK_DAYS} days. It does not run continuously, and `
        + 'direct messages are not available through it. Not checked from this page yet.';
  }
}

function authText(connection: LinkedInConnectionState): string {
  if (connection === 'connected') return 'Connected';
  if (connection === 'not_connected') return 'Not connected';
  if (connection === 'loading') return 'Checking…';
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
          text: 'Suspended. The Chrome extension collects nothing, so no new LinkedIn, X, Facebook or Instagram direct '
            + 'messages reach Needs Response.',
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
