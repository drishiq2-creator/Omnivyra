import { useCallback, useRef, useState } from 'react';
import useSWR from 'swr';
import { apiFetch } from '@/lib/apiFetch';
import { ApiFetchError } from '@/lib/swr/swrClient';
import { LinkedInSyncError } from '@/lib/engagement/inboxSyncNotice';

export type LinkedInEngagementOverview = {
  platform: 'linkedin';
  connected: boolean;
  activeAccountCount: number;
  publishedPosts: number;
  syncCandidates: number;
  rawComments: number;
  inboxThreads: number;
  inboxMessages: number;
  dmThreads: number;
  dmMessages: number;
  latestPublishedAt: string | null;
  latestInboxActivityAt: string | null;
  blockers: string[];
  coverage: {
    inboxScope: 'published-post-comments';
    backendReplyMode: 'partial';
    browserFallbackSupported: true;
  };
};

export type LinkedInSyncResult = {
  platform: 'linkedin';
  success: boolean;
  processedPosts: number;
  ingestedComments: number;
  failedPosts: number;
  latestPublishedAt: string | null;
  threadsAfterSync: number;
  messagesAfterSync: number;
  syncedAt: string;
};

export function useLinkedInEngagementWorkspace(organizationId: string, enabled = true) {
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [lastSyncResult, setLastSyncResult] = useState<LinkedInSyncResult | null>(null);

  // OPT-005 Phase 2B: overview is an SWR entry; enabled=false → null key.
  // `loading` maps to isValidating — the previous implementation flipped
  // loading on refresh() too. Public signature unchanged.
  const key =
    enabled && organizationId?.trim()
      ? `/api/engagement/linkedin/overview?${new URLSearchParams({
          organization_id: organizationId,
          organizationId,
        }).toString()}`
      : null;

  const { data, error: swrError, isValidating, mutate } = useSWR<{ overview?: LinkedInEngagementOverview | null }>(key);

  const overview: LinkedInEngagementOverview | null =
    !key || swrError ? null : (data?.overview ?? null);

  const refresh = useCallback(async () => {
    await mutate();
  }, [mutate]);

  const fetchErrorMessage = swrError
    ? swrError instanceof ApiFetchError && typeof (swrError.info as { error?: unknown })?.error === 'string'
      ? swrError.message
      : 'Failed to load LinkedIn engagement workspace'
    : null;

  // One in-flight check per org, shared by every caller (the inbox notice and the LinkedIn panel button): a second
  // call while one runs gets the same promise instead of a second POST.
  const inFlightRef = useRef<{ organizationId: string; promise: Promise<LinkedInSyncResult | null> } | null>(null);

  const syncNow = useCallback(async (): Promise<LinkedInSyncResult | null> => {
    if (!enabled || !organizationId?.trim()) {
      return null;
    }
    if (inFlightRef.current?.organizationId === organizationId) {
      return inFlightRef.current.promise;
    }

    const run = async (): Promise<LinkedInSyncResult | null> => {
      setSyncing(true);
      setSyncError(null);

      try {
        let response: Response;
        try {
          response = await apiFetch('/api/engagement/linkedin/sync', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              organization_id: organizationId,
            }),
          });
        } catch (networkError) {
          // The request may have reached the server: the result is unknown, not a failure.
          throw new LinkedInSyncError(
            networkError instanceof Error ? networkError.message : 'LinkedIn sync response was lost',
            'unknown',
            null,
          );
        }
        const body = await response.json().catch(() => null);
        if (!response.ok) {
          // 4xx: refused before any work (validation / access). 5xx: thrown partway, so comments may be stored.
          throw new LinkedInSyncError(
            body?.error || body?.message || 'LinkedIn sync failed',
            response.status >= 500 ? 'unknown' : 'refused',
            response.status,
          );
        }
        if (!body?.success) {
          throw new LinkedInSyncError('LinkedIn sync answered without a result', 'unknown', response.status);
        }

        const result = (body.result ?? null) as LinkedInSyncResult | null;
        setLastSyncResult(result);
        // Same post-sync reload as the old `await refresh()` — a revalidation
        // of the shared overview entry.
        await mutate();
        return result;
      } catch (err) {
        setSyncError(err instanceof Error ? err.message : 'LinkedIn sync failed');
        throw err;
      } finally {
        setSyncing(false);
      }
    };

    const promise = run().finally(() => {
      if (inFlightRef.current?.promise === promise) inFlightRef.current = null;
    });
    inFlightRef.current = { organizationId, promise };
    return promise;
  }, [enabled, organizationId, mutate]);

  return {
    overview,
    loading: isValidating,
    syncing,
    error: syncError ?? fetchErrorMessage,
    lastSyncResult,
    refresh,
    syncNow,
  };
}
