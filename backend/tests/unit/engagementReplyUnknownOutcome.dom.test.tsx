/**
 * @jest-environment jsdom
 *
 * G D3 C-7 (status collapse): ReplyComposer treated only four browser modes as non-success, so 'browser_unknown'
 * ("may still be queued - check the queue before sending again") took the SUCCESS path: the text was cleared,
 * reply_sent was recorded, onReplySent hid the thread, and the warning showed as green status text that auto-cleared.
 * Rule: an unknown outcome is never shown or counted as sent. Only the explicit success modes (api_confirmed, api_sent,
 * browser_dispatched) are success; an unknown, missing or unrecognised mode gets the unknown branch: text kept, the
 * message kept visible (not auto-cleared), no reply_sent, the thread not hidden, the user pointed to the queue.
 * Controls: browser_failed (the error branch) and an executed success (the success branch).
 */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockRecord = jest.fn();
jest.mock('@/lib/engagementTelemetry', () => ({ recordEngagementEvent: (...a: unknown[]) => mockRecord(...a) }));
jest.mock('../../../components/ChatVoiceButton', () => ({ __esModule: true, default: () => null }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ReplyComposer } = require('../../../components/engagement/ReplyComposer');

function setup(result: unknown) {
  const onReplySent = jest.fn();
  const onExecuteReply = jest.fn(async () => result);
  render(<ReplyComposer threadId="t1" messageId="m1" platform="linkedin" organizationId="org-1" messageType="dm"
    onExecuteReply={onExecuteReply} onReplySent={onReplySent} />);
  fireEvent.change(screen.getByPlaceholderText('Write a reply...'), { target: { value: 'hello there' } });
  return { onReplySent, onExecuteReply };
}
const send = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send' })); });

beforeEach(() => { mockRecord.mockReset(); jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }); });
afterEach(() => { jest.useRealTimers(); });

const UNKNOWN_MSG = 'DM may still be queued or in flight for delivery on Linkedin (x). Check the queue before sending it again.';

describe('an UNKNOWN outcome is never shown or counted as sent', () => {
  it.each([
    ['browser_unknown', { mode: 'browser_unknown', platform: 'linkedin', message: UNKNOWN_MSG }],
    ['an unrecognised mode', { mode: 'something_new', platform: 'linkedin', message: 'odd' }],
    ['no result at all', undefined],
  ])('%s: text kept, no reply_sent, thread not hidden, a warning that points to the queue and does not auto-clear', async (_n, result) => {
    const { onReplySent } = setup(result);
    await send();
    expect(screen.getByPlaceholderText('Write a reply...')).toHaveValue('hello there');
    expect(mockRecord).not.toHaveBeenCalled();
    expect(onReplySent).not.toHaveBeenCalled();
    const warning = screen.getByTestId('reply-outcome-unknown');
    expect(warning).toHaveTextContent(/queue/i);
    expect(screen.queryByRole('status')).toBeNull();               // never the green "sent" status line
    await act(async () => { jest.advanceTimersByTime(6000); });
    expect(screen.getByTestId('reply-outcome-unknown')).toBeInTheDocument();
  });
});

describe('controls', () => {
  it('browser_failed -> the error branch: text kept, no reply_sent, thread not hidden', async () => {
    const { onReplySent } = setup({ mode: 'browser_failed', platform: 'linkedin', message: 'Reply was queued, but delivery could not start: x' });
    await send();
    expect(screen.getByRole('alert')).toHaveTextContent('delivery could not start');
    expect(screen.getByPlaceholderText('Write a reply...')).toHaveValue('hello there');
    expect(mockRecord).not.toHaveBeenCalled();
    expect(onReplySent).not.toHaveBeenCalled();
    expect(screen.queryByTestId('reply-outcome-unknown')).toBeNull();
  });
  it.each(['api_confirmed', 'api_sent', 'browser_dispatched'])('%s -> the success branch: text cleared, reply_sent, thread hidden', async (mode) => {
    const { onReplySent } = setup({ mode, platform: 'linkedin', message: 'Reply confirmed by Linkedin.' });
    await send();
    expect(screen.getByPlaceholderText('Write a reply...')).toHaveValue('');
    expect(mockRecord).toHaveBeenCalledWith('reply_sent', expect.anything());
    expect(onReplySent).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('Reply confirmed');
    expect(screen.queryByTestId('reply-outcome-unknown')).toBeNull();
  });
});

// G D3 follow-up (same defect class): the composer's OWN fetch path (no onExecuteReply) turned a 202 "queued" answer
// into an error ("Platform did not confirm"), inviting a resend of a reply that is queued. A queued answer is UNKNOWN.
describe('the fallback fetch path (no onExecuteReply)', () => {
  function setupFetch(status: number, body: unknown) {
    (global as any).fetch = jest.fn(async () => ({ ok: status >= 200 && status < 300, status, statusText: 'x', json: async () => body }));
    const onReplySent = jest.fn();
    render(<ReplyComposer threadId="t1" messageId="m1" platform="linkedin" organizationId="org-1" messageType="comment" onReplySent={onReplySent} />);
    fireEvent.change(screen.getByPlaceholderText('Write a reply...'), { target: { value: 'hello there' } });
    return { onReplySent };
  }
  it('202 queued -> the UNKNOWN branch: text kept, amber queue message, no reply_sent, thread not hidden, no error', async () => {
    const { onReplySent } = setupFetch(202, { success: true, status: 'queued', mode: 'browser', action_id: 'a1' });
    await send();
    expect(screen.getByTestId('reply-outcome-unknown')).toHaveTextContent(/queue/i);
    expect(screen.getByPlaceholderText('Write a reply...')).toHaveValue('hello there');
    expect(mockRecord).not.toHaveBeenCalled();
    expect(onReplySent).not.toHaveBeenCalled();
    expect(screen.queryByText(/Platform did not confirm/)).toBeNull();
  });
  it('CONTROL: 200 executed -> success (text cleared, reply_sent, thread hidden)', async () => {
    const { onReplySent } = setupFetch(200, { success: true, status: 'executed', confirmed: true, platform_id: 'p1' });
    await send();
    expect(screen.getByPlaceholderText('Write a reply...')).toHaveValue('');
    expect(mockRecord).toHaveBeenCalledWith('reply_sent', expect.anything());
    expect(onReplySent).toHaveBeenCalledTimes(1);
  });
  // G D5 C-13: an UNNAMED 500 is no longer a failure (the route's catch-all can fire after the provider call) - it is
  // pinned as unknown below; a 4xx and a named pre-execution 5xx stay the error branch.
  it.each([[400, 'Bad request'], [503, 'SIGNAL_LOOKUP_FAILED']])('CONTROL: %s -> the error branch, nothing recorded', async (status, error) => {
    const { onReplySent } = setupFetch(status, { error });
    await send();
    expect(screen.getByRole('alert')).toHaveTextContent(error);
    expect(screen.queryByTestId('reply-outcome-unknown')).toBeNull();
    expect(mockRecord).not.toHaveBeenCalled();
    expect(onReplySent).not.toHaveBeenCalled();
  });
});

// G D4 C-10: browser_unverified (ran in the tab; the DM was most likely SENT) and browser_pending (claimed, in flight)
// are NOT failures - a red error with the text kept invited a resend. They take the unknown / in-flight branch.
describe('C-10: browser_unverified and browser_pending are never a failure (and never a success)', () => {
  it('browser_unverified -> amber "may have been sent - check the conversation / queue before sending again"; nothing recorded', async () => {
    const { onReplySent } = setup({ mode: 'browser_unverified', platform: 'linkedin', message: 'DM ran in the Linkedin tab, but Linkedin did not confirm delivery.' });
    await send();
    const w = screen.getByTestId('reply-outcome-unknown');
    expect(w).toHaveTextContent(/may have been sent/i);
    expect(w).toHaveTextContent(/check the conversation/i);
    expect(screen.queryByText(/did not confirm delivery\.$/)).toBeNull();
    expect(screen.getByPlaceholderText('Write a reply...')).toHaveValue('hello there');
    expect(mockRecord).not.toHaveBeenCalled();
    expect(onReplySent).not.toHaveBeenCalled();
  });
  it('browser_pending -> amber "in flight - check the queue"; nothing recorded', async () => {
    const { onReplySent } = setup({ mode: 'browser_pending', platform: 'linkedin', message: 'DM was claimed by Omnivyra and is still waiting for Linkedin to report delivery.' });
    await send();
    expect(screen.getByTestId('reply-outcome-unknown')).toHaveTextContent(/in flight/i);
    expect(screen.getByTestId('reply-outcome-unknown')).toHaveTextContent(/queue/i);
    expect(mockRecord).not.toHaveBeenCalled();
    expect(onReplySent).not.toHaveBeenCalled();
  });
  it('CONTROL: browser_failed stays the red error branch (no unknown warning)', async () => {
    setup({ mode: 'browser_failed', platform: 'linkedin', message: 'Reply was queued, but delivery could not start: x' });
    await send();
    expect(screen.queryByTestId('reply-outcome-unknown')).toBeNull();
    expect(screen.getByText(/delivery could not start/)).toHaveClass('text-red-600');
  });
});

// G D4 C-9 (composer fallback): the route's OUTCOME_UNKNOWN answer is unknown, not a red failure
describe('C-9: the fallback fetch path routes code OUTCOME_UNKNOWN to the unknown branch', () => {
  function setupFetch(status: number, body: unknown) {
    (global as any).fetch = jest.fn(async () => ({ ok: status >= 200 && status < 300, status, statusText: 'x', json: async () => body }));
    const onReplySent = jest.fn();
    render(<ReplyComposer threadId="t1" messageId="m1" platform="linkedin" organizationId="org-1" messageType="comment" onReplySent={onReplySent} />);
    fireEvent.change(screen.getByPlaceholderText('Write a reply...'), { target: { value: 'hello there' } });
    return { onReplySent };
  }
  it('502 OUTCOME_UNKNOWN -> "may already have been sent", text kept, nothing recorded, no red error', async () => {
    const { onReplySent } = setupFetch(502, { error: 'OUTCOME_UNKNOWN', code: 'OUTCOME_UNKNOWN', outcome_unknown: true });
    await send();
    expect(screen.getByTestId('reply-outcome-unknown')).toHaveTextContent(/may already have been sent/i);
    expect(screen.queryByText('OUTCOME_UNKNOWN')).toBeNull();
    expect(screen.getByPlaceholderText('Write a reply...')).toHaveValue('hello there');
    expect(mockRecord).not.toHaveBeenCalled();
    expect(onReplySent).not.toHaveBeenCalled();
  });
  it('CONTROL: 502 PLATFORM_EXECUTION_FAILED -> the red error branch', async () => {
    setupFetch(502, { error: 'PROVIDER_REJECTED', code: 'PLATFORM_EXECUTION_FAILED' });
    await send();
    expect(screen.getByText('PROVIDER_REJECTED')).toHaveClass('text-red-600');
    expect(screen.queryByTestId('reply-outcome-unknown')).toBeNull();
  });
});

// G D4 C-11: the warning belongs to the thread it was raised on, and can be dismissed
describe('C-11: the unknown warning never goes stale', () => {
  it('a warning raised on t1 is not shown after the composer moves to t2', async () => {
    const onExecuteReply = jest.fn(async () => ({ mode: 'browser_unknown', message: UNKNOWN_MSG }));
    const { rerender } = render(<ReplyComposer threadId="t1" messageId="m1" platform="linkedin" organizationId="org-1" messageType="dm" onExecuteReply={onExecuteReply} />);
    fireEvent.change(screen.getByPlaceholderText('Write a reply...'), { target: { value: 'hello there' } });
    await send();
    expect(screen.getByTestId('reply-outcome-unknown')).toBeInTheDocument();
    rerender(<ReplyComposer threadId="t2" messageId="m9" platform="linkedin" organizationId="org-1" messageType="dm" onExecuteReply={onExecuteReply} />);
    expect(screen.queryByTestId('reply-outcome-unknown')).toBeNull();
  });
  it('CONTROL: the same thread re-rendering keeps the warning; Dismiss clears it', async () => {
    const onExecuteReply = jest.fn(async () => ({ mode: 'browser_unknown', message: UNKNOWN_MSG }));
    const { rerender } = render(<ReplyComposer threadId="t1" messageId="m1" platform="linkedin" organizationId="org-1" messageType="dm" onExecuteReply={onExecuteReply} />);
    fireEvent.change(screen.getByPlaceholderText('Write a reply...'), { target: { value: 'hello there' } });
    await send();
    rerender(<ReplyComposer threadId="t1" messageId="m1" platform="linkedin" organizationId="org-1" messageType="dm" onExecuteReply={onExecuteReply} />);
    expect(screen.getByTestId('reply-outcome-unknown')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('reply-outcome-unknown')).toBeNull();
  });
});

// G D5 C-13 (composer fallback): lost responses are unknown, not red
describe('C-13: the fallback fetch path - lost responses are the unknown branch', () => {
  function renderFallback() {
    const onReplySent = jest.fn();
    render(<ReplyComposer threadId="t1" messageId="m1" platform="linkedin" organizationId="org-1" messageType="comment" onReplySent={onReplySent} />);
    fireEvent.change(screen.getByPlaceholderText('Write a reply...'), { target: { value: 'hello there' } });
    return { onReplySent };
  }
  it.each([
    ['a dropped network request', () => { throw new TypeError('Failed to fetch'); }],
    ['a 504 with an empty / HTML body', () => ({ ok: false, status: 504, statusText: 'Gateway Timeout', json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } })],
    ['the route catch-all 500', () => ({ ok: false, status: 500, statusText: 'x', json: async () => ({ error: 'boom' }) })],
  ] as Array<[string, () => unknown]>)('%s -> amber "may already have been sent", text kept, nothing recorded', async (_n, answer) => {
    (global as any).fetch = jest.fn(async () => answer());
    const { onReplySent } = renderFallback();
    await send();
    expect(screen.getByTestId('reply-outcome-unknown')).toHaveTextContent(/may already have been sent/i);
    expect(screen.getByPlaceholderText('Write a reply...')).toHaveValue('hello there');
    expect(mockRecord).not.toHaveBeenCalled();
    expect(onReplySent).not.toHaveBeenCalled();
  });
  it('CONTROL: 403 CONTACT_SUPPRESSED -> the red error branch', async () => {
    (global as any).fetch = jest.fn(async () => ({ ok: false, status: 403, statusText: 'x', json: async () => ({ error: 'CONTACT_SUPPRESSED', code: 'CONTACT_SUPPRESSED' }) }));
    renderFallback();
    await send();
    expect(screen.getByText('CONTACT_SUPPRESSED')).toHaveClass('text-red-600');
    expect(screen.queryByTestId('reply-outcome-unknown')).toBeNull();
  });
});
