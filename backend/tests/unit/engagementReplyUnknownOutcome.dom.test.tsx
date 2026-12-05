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
