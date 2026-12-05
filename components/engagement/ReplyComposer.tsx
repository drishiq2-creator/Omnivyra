/**
 * ReplyComposer — compose and send replies.
 */

import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import ChatVoiceButton from '../ChatVoiceButton';
import { recordEngagementEvent } from '@/lib/engagementTelemetry';
import { resolveEngagementCapability } from '@/lib/engagementCapabilities';
import { isDmMessageType } from '@/lib/engagement/messageRoles';
import { REPLY_ALREADY_POSTED_MESSAGE, REPLY_MAY_HAVE_BEEN_SENT_MESSAGE, REPLY_SENT_UNCONFIRMED_MESSAGE, sendReplyRequest } from '@/lib/engagement/replyOutcome';

export interface ReplyComposerProps {
  threadId: string;
  messageId: string;
  platform: string;
  organizationId: string;
  /** The target message's type — drives capability lookup ('dm' vs 'reply'). */
  messageType?: string | null;
  value?: string;
  onChange?: (value: string) => void;
  onReplySent?: () => void;
  onExecuteReply?: (input: {
    threadId: string;
    messageId: string;
    platform: string;
    replyText: string;
    messageType?: string | null;
    /** G D8 C-18: the draft's idempotency key. */
    idempotencyKey?: string;
  }) => Promise<{ mode?: string; platform?: string; message?: string } | void>;
  onRequestSuggestions?: () => void;
  disabled?: boolean;
  className?: string;
}

/**
 * G D3 C-7: an outcome is SUCCESS only when it says so. A known failure throws (the error branch); anything else -
 * 'browser_unknown', a missing or an unrecognised mode - is UNKNOWN and is never shown or counted as sent.
 */
const REPLY_SUCCESS_MODES = new Set(['api_confirmed', 'api_sent', 'browser_dispatched']);
// G D4 C-10: browser_unverified (ran in the tab - most likely SENT) and browser_pending (claimed, in flight) are NOT
// failures: a red error with the text kept invited a resend. They take the unknown branch with their own wording.
const REPLY_FAILURE_MODES = new Set(['browser_failed', 'browser_queued']);
const UNVERIFIED_SUFFIX = 'It may have been sent - check the conversation (and the queue) before sending it again.';
const IN_FLIGHT_SUFFIX = 'It is in flight - check the queue before sending it again.';
/** G D8 C-18: a fresh idempotency key (letters, digits, '-'; matches the route's format). */
function mintReplyKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(bytes); else for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const UNKNOWN_OUTCOME_FALLBACK =
  "Omnivyra couldn't confirm whether this reply was sent or is still queued. Check the queue before sending it again.";

export const ReplyComposer = React.memo(function ReplyComposer({
  threadId,
  messageId,
  platform,
  organizationId,
  messageType,
  value: controlledValue,
  onChange,
  onReplySent,
  onExecuteReply,
  onRequestSuggestions,
  disabled = false,
  className = '',
}: ReplyComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [internalValue, setInternalValue] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  // G D3 C-7: an unknown outcome stays on screen (no auto-clear) until the next send attempt, a Dismiss, or a thread
  // change (G D4 C-11: the composer instance is reused across threads, so a warning must not follow the user)
  const [unknownOutcome, setUnknownOutcome] = useState<string | null>(null);
  // G D8 C-18: ONE idempotency key per draft (thread + text). Reused on every resend of the same draft - above all after
  // an unknown outcome or a lost response, so the server replays the prior action instead of posting again. A new key
  // when the text or the thread changes, after a confirmed send, after the reply is known to exist, or after a definite
  // failure (nothing was sent).
  const draftKeyRef = useRef<{ key: string; threadId: string; text: string } | null>(null);
  const draftKeyFor = (draftText: string): string => {
    const cur = draftKeyRef.current;
    if (cur && cur.threadId === threadId && cur.text === draftText) return cur.key;
    const next = { key: mintReplyKey(), threadId, text: draftText };
    draftKeyRef.current = next;
    return next.key;
  };
  const outcomeThreadRef = useRef(threadId);
  useEffect(() => {
    if (outcomeThreadRef.current === threadId) return;
    outcomeThreadRef.current = threadId;
    setUnknownOutcome(null);
    setError(null);
    setSuccessMessage(null);
  }, [threadId]);

  useEffect(() => {
    const handler = () => textareaRef.current?.focus();
    window.addEventListener('engagement:focus-reply', handler);
    return () => window.removeEventListener('engagement:focus-reply', handler);
  }, []);

  useEffect(() => {
    if (!successMessage) return;
    const timer = window.setTimeout(() => setSuccessMessage(null), 5000);
    return () => window.clearTimeout(timer);
  }, [successMessage]);

  const isControlled = controlledValue !== undefined;
  const text = isControlled ? controlledValue : internalValue;
  const setText = isControlled ? (onChange ?? (() => {})) : setInternalValue;

  // For DMs the capability key is 'dm', not 'reply' — they have separate
  // matrix entries and different dispatch modes (browser vs api).
  const isDmMessage = isDmMessageType(messageType);
  const capabilityAction = isDmMessage ? 'dm' : 'reply';
  const capability = useMemo(
    () => resolveEngagementCapability(platform, capabilityAction),
    [platform, capabilityAction],
  );
  const unsupportedReason =
    capability.status === 'api_verified'
      ? null
      : capability.reason ?? `${capabilityAction === 'dm' ? 'DM' : 'Reply'} is not supported on this platform.`;

  const handleSend = useCallback(async () => {
    const trimmed = text.trim();
    if (!trimmed || sending || disabled) return;
    if (unsupportedReason) {
      setError(unsupportedReason);
      return;
    }

    setSending(true);
    setError(null);
    setSuccessMessage(null);
    setUnknownOutcome(null);
    const idempotencyKey = draftKeyFor(trimmed);
    let definiteFailure = true;

    try {
      let executionMessage: string | null = null;

      if (onExecuteReply) {
        const executionResult = await onExecuteReply({
          threadId,
          messageId,
          platform,
          replyText: trimmed,
          messageType,
          idempotencyKey,
        });
        const mode = executionResult && typeof executionResult === 'object' ? String(executionResult.mode || '') : '';
        if (REPLY_FAILURE_MODES.has(mode)) {
          // a queued-but-not-delivered action exists: keep its key for the resend
          if (mode === 'browser_queued') definiteFailure = false;
          throw new Error((executionResult as { message?: string }).message || 'Browser delivery was not confirmed.');
        }
        if (!REPLY_SUCCESS_MODES.has(mode)) {
          // UNKNOWN: keep the text, record nothing, keep the thread, keep the message visible, point to the queue
          const msg = executionResult && typeof executionResult === 'object' ? executionResult.message : null;
          const lead = msg ? `${msg} ` : '';
          // G D7 C-16: the reply EXISTS (mirrored / already posted): clear the text so one more click cannot re-send it
          if (mode === 'sent_unconfirmed' || mode === 'already_posted') { setText(''); if (!isControlled) setInternalValue(''); draftKeyRef.current = null; }
          setUnknownOutcome((mode === 'sent_unconfirmed' || mode === 'already_posted') && msg ? msg
            : mode === 'browser_unverified' ? `${lead}${UNVERIFIED_SUFFIX}`
            : mode === 'browser_pending' ? `${lead}${IN_FLIGHT_SUFFIX}`
              : msg && /queue/i.test(msg) ? msg : `${lead}${UNKNOWN_OUTCOME_FALLBACK}`);
          return;
        }
        if (executionResult && typeof executionResult === 'object' && executionResult.message) {
          executionMessage = executionResult.message;
        }
      } else {
        // ONE request + classification (lib/engagement/replyOutcome): queued and outcome-unknown answers - including a
        // dropped request, an unparsable body and an unnamed 5xx (G D5 C-13) - are UNKNOWN (C-7 / G D4 C-9): keep the
        // text, record nothing, keep the thread; only real failures are red.
        const sent = await sendReplyRequest({
          organization_id: organizationId,
          thread_id: threadId,
          message_id: messageId,
          reply_text: trimmed,
          platform,
          idempotency_key: idempotencyKey,
        });
        const json = (sent.json ?? {}) as { error?: string; confirmed?: boolean; platform_id?: string | null };
        if (sent.kind === 'failed') {
          throw new Error(json.error || 'Failed to send reply');
        }
        if (sent.kind === 'queued') {
          setUnknownOutcome(`Your reply was queued for delivery on ${platform}, and the platform has not confirmed it yet. ${UNKNOWN_OUTCOME_FALLBACK}`);
          return;
        }
        if (sent.kind === 'outcome_unknown') {
          setUnknownOutcome(REPLY_MAY_HAVE_BEEN_SENT_MESSAGE);
          return;
        }
        if (sent.kind === 'sent_unconfirmed' || sent.kind === 'already_posted') {
          // G D7 C-16: the reply exists - clear the text (no second click re-sends it); keep the amber notice
          setText('');
          if (!isControlled) setInternalValue('');
          draftKeyRef.current = null;
          setUnknownOutcome(sent.kind === 'sent_unconfirmed' ? REPLY_SENT_UNCONFIRMED_MESSAGE : REPLY_ALREADY_POSTED_MESSAGE);
          return;
        }
        // Three visible states:
        //   confirmed=true  → "Confirmed by X (id: ...)" — platform returned a verifiable id.
        //   confirmed=false → "Sent to X" — platform ack'd the write but no id to verify against.
        // We never say "confirmed" without a platform_id.
        if (json.confirmed && json.platform_id) {
          executionMessage = `Reply confirmed by ${platform} (id: ${json.platform_id}).`;
        } else {
          executionMessage = `Reply sent to ${platform}. Awaiting platform confirmation.`;
        }
      }

      setText('');
      if (!isControlled) setInternalValue('');
      draftKeyRef.current = null;   // confirmed: the next draft gets a new key
      void recordEngagementEvent('reply_sent', {
        organization_id: organizationId,
        thread_id: threadId,
        metadata: { platform },
      });
      setSuccessMessage(executionMessage || 'Reply confirmed by the platform.');
      onReplySent?.();
    } catch (err) {
      // a definite failure sent nothing: the retry is a new attempt with a new key
      if (definiteFailure) draftKeyRef.current = null;
      setError(err instanceof Error ? err.message : 'Failed to send reply');
    } finally {
      setSending(false);
    }
  }, [text, sending, disabled, unsupportedReason, onExecuteReply, threadId, messageId, platform, organizationId, messageType, isControlled, setText, onReplySent]);

  const composerDisabled = disabled || Boolean(unsupportedReason);

  return (
    <div className={`space-y-2 ${className}`}>
      <div className="flex gap-2">
        <textarea
          ref={textareaRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={unsupportedReason ? 'Replies are not available for this platform.' : 'Write a reply...'}
          rows={3}
          disabled={composerDisabled}
          className="flex-1 rounded border border-slate-300 p-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:bg-slate-100 disabled:cursor-not-allowed"
        />
        <ChatVoiceButton
          onTranscription={(t) => setText(text.trim() ? `${text.trim()} ${t}` : t)}
          disabled={composerDisabled}
          title="Speak your reply"
        />
      </div>
      <div className="flex items-center justify-between gap-2">
        <div>
          <button
            type="button"
            onClick={onRequestSuggestions}
            disabled={composerDisabled}
            className="text-sm text-blue-600 hover:text-blue-800 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            AI suggestions
          </button>
        </div>
        <button
          type="button"
          onClick={handleSend}
          disabled={composerDisabled || !text.trim() || sending}
          className="rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {sending ? 'Sending…' : 'Send'}
        </button>
      </div>
      {unsupportedReason && (
        <p className="text-xs text-slate-500" role="note">
          {unsupportedReason}
        </p>
      )}
      {error && (
        <p className="text-sm text-red-600" role="alert">
          {error}
        </p>
      )}
      {unknownOutcome && !error && (
        <div className="flex items-start gap-2 text-sm text-amber-700" role="alert" data-testid="reply-outcome-unknown">
          <p className="flex-1">{unknownOutcome}</p>
          <button type="button" onClick={() => setUnknownOutcome(null)} className="shrink-0 text-xs text-amber-800 underline">
            Dismiss
          </button>
        </div>
      )}
      {successMessage && !error && !unknownOutcome && (
        <p className="text-sm text-emerald-700" role="status">
          {successMessage}
        </p>
      )}
    </div>
  );
});
