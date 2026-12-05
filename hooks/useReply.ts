/**
 * useReply — orchestration of /api/engagement/reply dispatches.
 *
 * Phase 35-B extraction of handleExecuteReply + handleRetryQueuedDelivery
 * from InboxDashboard.tsx. The orchestrator no longer owns this logic;
 * it now passes its dependencies into this hook and consumes the
 * resulting callbacks.
 *
 * IMPORTANT: state ownership did NOT move. replyText / aiDraftId /
 * sending / error live in the components that own the textarea (today
 * that's ReplyComposer). This hook only owns the dispatch flow:
 *   - branch on api vs browser-mode
 *   - handle queued/extension polling
 *   - cancel unclaimed actions on failure
 *   - call back into refresh hooks
 *
 * NO LOGIC CHANGE from the original implementation; only mechanical
 * lift into an injectable hook so the orchestrator stays small.
 */

import { useCallback } from 'react';
import { isDmMessageType } from '@/lib/engagement/messageRoles';
import { resolveEngagementCapability } from '@/lib/engagementCapabilities';
import { REPLY_ALREADY_POSTED_MESSAGE, REPLY_MAY_HAVE_BEEN_SENT_MESSAGE, REPLY_SENT_UNCONFIRMED_MESSAGE, sendReplyRequest } from '@/lib/engagement/replyOutcome';
import {
  cancelUnclaimedQueuedAction,
  waitForBrowserActionTerminalStatus,
} from '@/components/engagement/inbox/helpers';
import type {
  EngagementActionStatus,
  ExtensionCommandPollResult,
} from '@/components/engagement/inbox/helpers';

export interface ExecuteReplyArgs {
  threadId: string;
  messageId: string;
  platform: string;
  replyText: string;
  messageType?: string | null;
  /** G D8 C-18: the draft's idempotency key (reused on a resend after an unknown outcome). */
  idempotencyKey?: string;
}

export interface ExecuteReplyResult {
  mode: string;
  platform: string;
  message: string;
}

export interface UseReplyDeps {
  organizationId: string;
  getBrowserPlatformState: (platform: string) => { browserEnabled?: boolean } | null | undefined;
  hideThreadAfterResponse: (threadId: string) => void;
  bootstrapExtensionAuth: () => Promise<void>;
  /** G D2 C-6: throws when the extension's session belongs to another company (checked BEFORE anything is queued). */
  ensureExtensionForThisCompany?: () => void;
  pollExtensionCommandsNow: () => Promise<unknown>;
  refresh: () => unknown;
  refreshMessages: () => unknown;
  refreshCounts: () => unknown;
  refreshWorkQueue: () => unknown;
}

export function useReply(deps: UseReplyDeps) {
  const {
    organizationId,
    getBrowserPlatformState,
    hideThreadAfterResponse,
    bootstrapExtensionAuth,
    ensureExtensionForThisCompany,
    pollExtensionCommandsNow,
    refresh,
    refreshMessages,
    refreshCounts,
    refreshWorkQueue,
  } = deps;

  const executeReply = useCallback(
    async ({
      threadId,
      messageId,
      platform,
      replyText,
      messageType,
      idempotencyKey,
    }: ExecuteReplyArgs): Promise<ExecuteReplyResult> => {
      // DMs and comment-replies route through the same /api/engagement/reply
      // endpoint, but the capability key differs: 'dm' vs 'reply'. The
      // server picks the action_type from message_type itself; this client
      // check is just a fast-fail so we don't POST when the platform is
      // unsupported for the action.
      const isDm = isDmMessageType(messageType);
      const capabilityAction = isDm ? 'dm' : 'reply';
      const capability = resolveEngagementCapability(platform, capabilityAction);
      if (capability.status !== 'api_verified') {
        throw new Error(
          capability.reason ?? `${isDm ? 'DM' : 'Reply'} is not supported on ${platform}.`
        );
      }

      // G D2 C-6: browser delivery known UP FRONT + another company's session -> refuse before the POST, which would
      // queue an action this session can never deliver (nothing is queued, so nothing can be duplicated later)
      if (capability.mode === 'browser') ensureExtensionForThisCompany?.();

      const niceLabel = platform === 'twitter' ? 'X' : platform.charAt(0).toUpperCase() + platform.slice(1);
      const browserPlatformState = getBrowserPlatformState(platform);
      // G D2 C-6: a cancel that was not confirmed must not invite a resend (the action may still be delivered)
      const mayStillBeQueued = (why: string): ExecuteReplyResult => ({
        mode: 'browser_unknown',
        platform,
        message: `${isDm ? 'DM' : 'Reply'} may still be queued or in flight for delivery on ${niceLabel} (${why}), and Omnivyra could not confirm it was withdrawn. Check the queue before sending it again.`,
      });

      // G D5 C-13: ONE request + classification (lib/engagement/replyOutcome): a dropped request, an unparsable body,
      // the catch-all 500 / any unnamed 5xx and an odd 2xx are outcome_unknown - never a thrown "failed, try again".
      const sent = await sendReplyRequest({
        organization_id: organizationId,
        thread_id: threadId,
        message_id: messageId,
        reply_text: replyText,
        platform,
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      });
      const json = (sent.json ?? {}) as {
        error?: string;
        status?: string;
        mode?: string;
        confirmed?: boolean;
        platform_id?: string | null;
        success?: boolean;
        message?: string;
        action_id?: string | null;
      };
      if (sent.kind === 'outcome_unknown') {
        return { mode: 'outcome_unknown', platform, message: REPLY_MAY_HAVE_BEEN_SENT_MESSAGE };
      }
      if (sent.kind === 'failed') {
        throw new Error(json.error || 'Failed to send reply');
      }
      // G D6 C-14: posted, not confirmed - never success, never a failure (the server already mirrored the reply).
      // G D7 C-16: refresh so the mirrored reply is VISIBLE before the user decides anything (the composer clears).
      if (sent.kind === 'sent_unconfirmed' || sent.kind === 'already_posted') {
        await Promise.allSettled([refreshMessages(), refresh(), refreshCounts(), refreshWorkQueue()]);
        return sent.kind === 'sent_unconfirmed'
          ? { mode: 'sent_unconfirmed', platform, message: REPLY_SENT_UNCONFIRMED_MESSAGE }
          : { mode: 'already_posted', platform, message: REPLY_ALREADY_POSTED_MESSAGE };
      }
      // Server contract: 'executed' = platform confirmed (kind 'sent'); 'queued' = handed off to the Chrome extension
      // for browser-mode delivery (kind 'queued'). F-4: anything else was classified outcome_unknown above.
      const isQueued = sent.kind === 'queued';

      if (isQueued) {
        if (browserPlatformState?.browserEnabled === false) {
          const withdrawn = await cancelUnclaimedQueuedAction(organizationId, json.action_id);
          await Promise.allSettled([refreshMessages(), refresh(), refreshCounts(), refreshWorkQueue()]);
          if (!withdrawn) return mayStillBeQueued(`browser delivery is disabled for ${niceLabel}`);
          return {
            mode: 'browser_failed',
            platform,
            message: `${isDm ? 'DM' : 'Reply'} was queued, but browser delivery is disabled for ${niceLabel}.`,
          };
        }

        try {
          await bootstrapExtensionAuth();
          const firstPoll = await pollExtensionCommandsNow() as ExtensionCommandPollResult;
          await new Promise((resolve) => window.setTimeout(resolve, 1800));
          const secondPoll = await pollExtensionCommandsNow() as ExtensionCommandPollResult;
          const actionStatus: EngagementActionStatus | null = json.action_id
            ? await waitForBrowserActionTerminalStatus(organizationId, json.action_id)
            : null;
          await Promise.allSettled([refreshMessages(), refresh(), refreshCounts(), refreshWorkQueue()]);
          if (actionStatus?.status === 'executed' && actionStatus.confirmed) {
            hideThreadAfterResponse(threadId);
            return {
              mode: 'browser_dispatched',
              platform,
              message: `${isDm ? 'DM' : 'Reply'} confirmed on ${niceLabel}.`,
            };
          }
          if (actionStatus?.status === 'failed' || actionStatus?.status === 'blocked' || actionStatus?.status === 'skipped') {
            return {
              mode: 'browser_failed',
              platform,
              message: `${isDm ? 'DM' : 'Reply'} was not delivered on ${niceLabel}: ${actionStatus.error || actionStatus.status}.`,
            };
          }
          if (actionStatus?.status === 'sent_unverified') {
            return {
              mode: 'browser_unverified',
              platform,
              message: `${isDm ? 'DM' : 'Reply'} ran in the ${niceLabel} tab, but ${niceLabel} did not confirm delivery.`,
            };
          }
          const commandCount = Math.max(Number(firstPoll?.commandCount ?? 0), Number(secondPoll?.commandCount ?? 0));
          const dispatchedCount = Math.max(Number(firstPoll?.dispatchedCount ?? 0), Number(secondPoll?.dispatchedCount ?? 0));
          const claimedByExtension =
            Boolean(actionStatus?.claimed || actionStatus?.dispatch_lease_id)
            && actionStatus?.lease_expired !== true;
          if (claimedByExtension) {
            return {
              mode: 'browser_pending',
              platform,
              message: `${isDm ? 'DM' : 'Reply'} was claimed by Omnivyra and is still waiting for ${niceLabel} to report delivery. Keep ${niceLabel} Messaging open and refresh in a moment.`,
            };
          }
          // Not claimed. G D3 C-8: even when a tab already HAD the command (dispatchedCount > 0) the row may still be
          // pending - withdraw it before any resend invitation; an unconfirmed withdrawal is "may still be queued or
          // in flight", never "try Send again".
          const withdrawn = await cancelUnclaimedQueuedAction(organizationId, json.action_id);
          await Promise.allSettled([refreshMessages(), refresh(), refreshCounts(), refreshWorkQueue()]);
          if (!withdrawn) {
            return mayStillBeQueued(dispatchedCount > 0
              ? `a ${niceLabel} tab received it but the extension did not claim it`
              : 'the Omnivyra extension did not claim it');
          }
          return {
            mode: 'browser_failed',
            platform,
            message:
              commandCount > 0 && dispatchedCount === 0
                ? `Omnivyra found the queued ${isDm ? 'DM' : 'reply'}, but no ${niceLabel} tab accepted it. Open the ${niceLabel} Messaging thread and try Send again.`
                : `${isDm ? 'DM' : 'Reply'} was queued, but the Omnivyra extension did not claim it. Keep ${niceLabel} Messaging open and try Send again.`,
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unable to wake the Omnivyra extension';
          const withdrawn = await cancelUnclaimedQueuedAction(organizationId, json.action_id);
          await Promise.allSettled([refreshMessages(), refresh(), refreshCounts(), refreshWorkQueue()]);
          if (!withdrawn) return mayStillBeQueued(message);
          return {
            mode: 'browser_failed',
            platform,
            message: `${isDm ? 'DM' : 'Reply'} was queued, but delivery could not start: ${message}`,
          };
        }
      }
      hideThreadAfterResponse(threadId);
      await Promise.allSettled([refreshMessages(), refresh(), refreshCounts(), refreshWorkQueue()]);
      const message =
        json.confirmed && json.platform_id
          ? `Reply confirmed by ${niceLabel} (id: ${json.platform_id}).`
          : `Reply sent to ${niceLabel}. Awaiting platform confirmation.`;
      return {
        mode: json.confirmed ? 'api_confirmed' : 'api_sent',
        platform,
        message,
      };
    },
    [
      bootstrapExtensionAuth,
      getBrowserPlatformState,
      hideThreadAfterResponse,
      organizationId,
      ensureExtensionForThisCompany,
      pollExtensionCommandsNow,
      refresh,
      refreshCounts,
      refreshMessages,
      refreshWorkQueue,
    ]
  );

  const retryQueuedDelivery = useCallback(
    async (actionId: string): Promise<{ message: string }> => {
      await bootstrapExtensionAuth();
      const pollResult = await pollExtensionCommandsNow() as ExtensionCommandPollResult;
      await new Promise((resolve) => window.setTimeout(resolve, 1800));
      const actionStatus: EngagementActionStatus | null = await waitForBrowserActionTerminalStatus(organizationId, actionId);
      await Promise.allSettled([refreshMessages(), refresh(), refreshCounts(), refreshWorkQueue()]);

      if (actionStatus?.status === 'executed' && actionStatus.confirmed) {
        return { message: 'Queued reply delivered and confirmed on LinkedIn.' };
      }
      if (actionStatus?.status === 'failed' || actionStatus?.status === 'blocked' || actionStatus?.status === 'skipped') {
        return { message: `Queued reply was not delivered: ${actionStatus.error || actionStatus.status}.` };
      }
      if (actionStatus?.status === 'sent_unverified') {
        return { message: 'The extension ran the reply, but LinkedIn did not confirm delivery.' };
      }
      if ((actionStatus?.claimed || actionStatus?.dispatch_lease_id) && actionStatus?.lease_expired !== true) {
        return {
          message: 'The extension claimed this queued reply and is still waiting for LinkedIn to report delivery. Keep LinkedIn Messaging open and refresh in a moment.',
        };
      }

      const commandCount = Number(pollResult?.commandCount ?? 0);
      const dispatchedCount = Number(pollResult?.dispatchedCount ?? 0);
      if (pollResult?.success === false || pollResult?.error) {
        return { message: `Extension poll failed: ${pollResult.error || pollResult.message || 'unknown error'}.` };
      }
      if (commandCount > 0 && dispatchedCount === 0) {
        return {
          message: 'Omnivyra found the queued command, but no LinkedIn tab accepted it. Refresh the LinkedIn Messaging tab and try Retry delivery again.',
        };
      }
      if (commandCount === 0) {
        return {
          message: 'The extension poll completed, but it did not receive any queued commands from the backend.',
        };
      }
      return {
        message: 'Delivery was triggered and is still in progress. Wait a moment, then refresh the LinkedIn thread.',
      };
    },
    [bootstrapExtensionAuth, organizationId, pollExtensionCommandsNow, refresh, refreshCounts, refreshMessages, refreshWorkQueue]
  );

  return { executeReply, retryQueuedDelivery };
}
