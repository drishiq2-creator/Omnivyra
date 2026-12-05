/**
 * @jest-environment jsdom
 *
 * G D7 C-16 (client half) + C-17 / P8.
 *  - After sent_unverified the server MIRRORED the reply, but useReply returned before refreshMessages and the composer
 *    kept the text - so the reply was invisible and one more click re-sent it. Now: sent_unconfirmed refreshes the
 *    messages (the mirrored reply shows) and clears the composer, keeping the amber notice.
 *  - The server's 409 DUPLICATE_REPLY_PENDING_CONFIRMATION is its own kind ('already_posted'): amber "already posted -
 *    check the conversation", text cleared, messages refreshed; never a red failure.
 *  - CONTROL: outcome_unknown (502 OUTCOME_UNKNOWN: the server wrote NO mirror) keeps the text (nothing to show; the
 *    server-side 409 now blocks an identical resend while the prior row is unconfirmed).
 *  - P8: the composer's own fetch path with a 200 sent_unverified is amber (never the green "sent"), text cleared,
 *    no reply_sent.
 */
import React from 'react';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockRecord = jest.fn();
jest.mock('@/lib/engagementTelemetry', () => ({ recordEngagementEvent: (...a: unknown[]) => mockRecord(...a) }));
jest.mock('../../../components/ChatVoiceButton', () => ({ __esModule: true, default: () => null }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useReply } = require('../../../hooks/useReply');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ReplyComposer } = require('../../../components/engagement/ReplyComposer');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const outcome = require('../../../lib/engagement/replyOutcome');

const COMMENT = { threadId: 't1', messageId: 'm1', platform: 'linkedin', replyText: 'hello', messageType: 'comment' };
function mockReplyAnswer(status: number, body: unknown) {
  (global as any).fetch = jest.fn(async () => ({ ok: status >= 200 && status < 300, status, json: async () => body }));
}
function hook() {
  const deps = {
    organizationId: 'org-1', getBrowserPlatformState: () => ({ browserEnabled: true }), hideThreadAfterResponse: jest.fn(),
    bootstrapExtensionAuth: jest.fn(async () => undefined), ensureExtensionForThisCompany: jest.fn(),
    pollExtensionCommandsNow: jest.fn(async () => ({})), refresh: jest.fn(), refreshMessages: jest.fn(), refreshCounts: jest.fn(), refreshWorkQueue: jest.fn(),
  };
  return { ...renderHook(() => useReply(deps)), deps };
}

beforeEach(() => { mockRecord.mockReset(); });

describe('classifier: the server\'s duplicate refusal and the pre-send read failure', () => {
  it('409 DUPLICATE_REPLY_PENDING_CONFIRMATION -> already_posted -> amber "already posted - check the conversation"', () => {
    expect(outcome.classifyReplyResponse(409, { code: 'DUPLICATE_REPLY_PENDING_CONFIRMATION' })).toBe('already_posted');
    const o = outcome.replyPageOutcome({ kind: 'already_posted', status: 409, json: {} });
    expect(o.kind).toBe('notice');
    expect(o.message).toMatch(/already posted/i);
    expect(o.message).toMatch(/check the conversation/i);
  });
  it('CONTROLS: another 409 stays failed; 503 PRIOR_SEND_STATE_UNREADABLE is a pre-send failure (nothing sent)', () => {
    expect(outcome.classifyReplyResponse(409, { code: 'THREAD_NOT_ACTIONABLE' })).toBe('failed');
    expect(outcome.classifyReplyResponse(503, { code: 'PRIOR_SEND_STATE_UNREADABLE' })).toBe('failed');
  });
});

describe('useReply refreshes the conversation when the reply exists but is unconfirmed', () => {
  it('200 sent_unverified -> mode sent_unconfirmed AND the messages are refreshed (the mirrored reply shows)', async () => {
    mockReplyAnswer(200, { success: true, status: 'sent_unverified', confirmed: false });
    const { result, deps } = hook();
    let out: any;
    await act(async () => { out = await result.current.executeReply(COMMENT); });
    expect(out.mode).toBe('sent_unconfirmed');
    expect(deps.refreshMessages).toHaveBeenCalled();
    expect(deps.refresh).toHaveBeenCalled();
  });
  it('409 DUPLICATE_REPLY_PENDING_CONFIRMATION -> mode already_posted (no throw) and the messages are refreshed', async () => {
    mockReplyAnswer(409, { error: 'dup', code: 'DUPLICATE_REPLY_PENDING_CONFIRMATION' });
    const { result, deps } = hook();
    let out: any;
    await act(async () => { out = await result.current.executeReply(COMMENT); });
    expect(out.mode).toBe('already_posted');
    expect(out.message).toMatch(/already posted/i);
    expect(deps.refreshMessages).toHaveBeenCalled();
  });
});

function composer(result: unknown) {
  const onReplySent = jest.fn();
  render(<ReplyComposer threadId="t1" messageId="m1" platform="linkedin" organizationId="org-1" messageType="comment"
    onExecuteReply={jest.fn(async () => result)} onReplySent={onReplySent} />);
  fireEvent.change(screen.getByPlaceholderText('Write a reply...'), { target: { value: 'hello there' } });
  return { onReplySent };
}
const send = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send' })); });

describe('the composer clears the text when the reply exists (and keeps the amber notice)', () => {
  it.each([
    ['sent_unconfirmed', { mode: 'sent_unconfirmed', message: outcome.REPLY_SENT_UNCONFIRMED_MESSAGE }],
    ['already_posted', { mode: 'already_posted', message: 'This reply was already posted and is waiting for confirmation. Check the conversation.' }],
  ])('%s -> text cleared, amber notice kept, no reply_sent, thread not hidden', async (_n, r) => {
    const { onReplySent } = composer(r);
    await send();
    expect(screen.getByPlaceholderText('Write a reply...')).toHaveValue('');
    expect(screen.getByTestId('reply-outcome-unknown')).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
    expect(mockRecord).not.toHaveBeenCalled();
    expect(onReplySent).not.toHaveBeenCalled();
  });
  it('CONTROL: outcome_unknown (no mirror was written) keeps the text', async () => {
    composer({ mode: 'outcome_unknown', message: outcome.REPLY_MAY_HAVE_BEEN_SENT_MESSAGE });
    await send();
    expect(screen.getByPlaceholderText('Write a reply...')).toHaveValue('hello there');
  });
});

describe('C-17 / P8: the composer\'s own fetch path with 200 sent_unverified', () => {
  it('-> amber "posted but not confirmed" (never the green sent line), text cleared, no reply_sent', async () => {
    mockReplyAnswer(200, { success: true, status: 'sent_unverified', confirmed: false });
    const onReplySent = jest.fn();
    render(<ReplyComposer threadId="t1" messageId="m1" platform="linkedin" organizationId="org-1" messageType="comment" onReplySent={onReplySent} />);
    fireEvent.change(screen.getByPlaceholderText('Write a reply...'), { target: { value: 'hello there' } });
    await send();
    expect(screen.getByTestId('reply-outcome-unknown')).toHaveTextContent(/posted but not confirmed/i);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByPlaceholderText('Write a reply...')).toHaveValue('');
    expect(mockRecord).not.toHaveBeenCalled();
    expect(onReplySent).not.toHaveBeenCalled();
  });
  it('CONTROL: 200 executed on the same path -> the green sent line', async () => {
    mockReplyAnswer(200, { success: true, status: 'executed', confirmed: true, platform_id: 'urn:x' });
    render(<ReplyComposer threadId="t1" messageId="m1" platform="linkedin" organizationId="org-1" messageType="comment" />);
    fireEvent.change(screen.getByPlaceholderText('Write a reply...'), { target: { value: 'hello there' } });
    await send();
    expect(screen.getByRole('status')).toBeInTheDocument();
  });
});
