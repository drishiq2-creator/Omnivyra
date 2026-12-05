/**
 * @jest-environment jsdom
 *
 * G D8 C-18, client half: the composer mints ONE idempotency key per draft (per thread + text), sends it with every
 * attempt, and REUSES it on a resend after an unknown outcome / a lost response - so the server can replay the prior
 * action instead of posting again. A NEW key only when the text changes, the thread changes, after a confirmed send, or
 * after a definite failure (nothing was sent). useReply and the composer's own fetch path both put it in the POST body.
 */
import React from 'react';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('@/lib/engagementTelemetry', () => ({ recordEngagementEvent: jest.fn() }));
jest.mock('../../../components/ChatVoiceButton', () => ({ __esModule: true, default: () => null }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ReplyComposer } = require('../../../components/engagement/ReplyComposer');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useReply } = require('../../../hooks/useReply');

const box = () => screen.getByPlaceholderText('Write a reply...');
const send = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send' })); });
const keyOf = (m: jest.Mock, i: number) => (m.mock.calls[i][0] as { idempotencyKey?: string }).idempotencyKey;

function mount(answers: unknown[], threadId = 't1') {
  const onExecuteReply = jest.fn();
  answers.forEach((a) => onExecuteReply.mockResolvedValueOnce(a));
  const utils = render(<ReplyComposer threadId={threadId} messageId="m1" platform="linkedin" organizationId="org-1" messageType="comment" onExecuteReply={onExecuteReply} />);
  return { onExecuteReply, ...utils };
}

describe('one key per draft, reused on a resend after an unknown outcome', () => {
  it('outcome_unknown, then Send again with the same text -> the SAME non-empty key both times', async () => {
    const { onExecuteReply } = mount([{ mode: 'outcome_unknown', message: 'x' }, { mode: 'outcome_unknown', message: 'x' }]);
    fireEvent.change(box(), { target: { value: 'hello there' } });
    await send();
    await send();
    expect(onExecuteReply).toHaveBeenCalledTimes(2);
    expect(keyOf(onExecuteReply, 0)).toMatch(/^[A-Za-z0-9-]{8,}$/);
    expect(keyOf(onExecuteReply, 1)).toBe(keyOf(onExecuteReply, 0));
  });
  it('a text change -> a NEW key', async () => {
    const { onExecuteReply } = mount([{ mode: 'outcome_unknown', message: 'x' }, { mode: 'outcome_unknown', message: 'x' }]);
    fireEvent.change(box(), { target: { value: 'hello there' } });
    await send();
    fireEvent.change(box(), { target: { value: 'hello there, edited' } });
    await send();
    expect(keyOf(onExecuteReply, 1)).not.toBe(keyOf(onExecuteReply, 0));
  });
  it('after a CONFIRMED send the next draft gets a NEW key', async () => {
    const { onExecuteReply } = mount([{ mode: 'api_confirmed', message: 'ok' }, { mode: 'api_confirmed', message: 'ok' }]);
    fireEvent.change(box(), { target: { value: 'hello there' } });
    await send();
    fireEvent.change(box(), { target: { value: 'hello there' } });
    await send();
    expect(keyOf(onExecuteReply, 1)).not.toBe(keyOf(onExecuteReply, 0));
  });
  it('after a DEFINITE failure (nothing was sent) the retry gets a NEW key', async () => {
    const { onExecuteReply } = mount([{ mode: 'browser_failed', message: 'could not start' }, { mode: 'api_confirmed', message: 'ok' }]);
    fireEvent.change(box(), { target: { value: 'hello there' } });
    await send();
    await send();
    expect(keyOf(onExecuteReply, 1)).not.toBe(keyOf(onExecuteReply, 0));
  });
  it('a THREAD change -> a NEW key', async () => {
    const onExecuteReply = jest.fn(async () => ({ mode: 'outcome_unknown', message: 'x' }));
    const { rerender } = render(<ReplyComposer threadId="t1" messageId="m1" platform="linkedin" organizationId="org-1" messageType="comment" onExecuteReply={onExecuteReply} />);
    fireEvent.change(box(), { target: { value: 'hello there' } });
    await send();
    rerender(<ReplyComposer threadId="t2" messageId="m2" platform="linkedin" organizationId="org-1" messageType="comment" onExecuteReply={onExecuteReply} />);
    fireEvent.change(box(), { target: { value: 'hello there' } });
    await send();
    expect(keyOf(onExecuteReply, 1)).not.toBe(keyOf(onExecuteReply, 0));
  });
});

describe('the key reaches the POST body', () => {
  it('the composer\'s own fetch path sends idempotency_key and reuses it after a lost response', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    (global as any).fetch = jest.fn(async (_u: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      if (bodies.length === 1) throw new TypeError('Failed to fetch');
      return { ok: true, status: 200, json: async () => ({ success: true, status: 'executed', confirmed: true, platform_id: 'urn:x' }) };
    });
    render(<ReplyComposer threadId="t1" messageId="m1" platform="linkedin" organizationId="org-1" messageType="comment" />);
    fireEvent.change(box(), { target: { value: 'hello there' } });
    await send();
    await send();
    expect(typeof bodies[0].idempotency_key).toBe('string');
    expect(bodies[1].idempotency_key).toBe(bodies[0].idempotency_key);
  });
  it('useReply puts the caller\'s key in the POST body', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    (global as any).fetch = jest.fn(async (_u: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ success: true, status: 'executed', confirmed: true, platform_id: 'urn:x' }) };
    });
    const { result } = renderHook(() => useReply({
      organizationId: 'org-1', getBrowserPlatformState: () => ({ browserEnabled: true }), hideThreadAfterResponse: jest.fn(),
      bootstrapExtensionAuth: jest.fn(async () => undefined), ensureExtensionForThisCompany: jest.fn(),
      pollExtensionCommandsNow: jest.fn(async () => ({})), refresh: jest.fn(), refreshMessages: jest.fn(), refreshCounts: jest.fn(), refreshWorkQueue: jest.fn(),
    }));
    await act(async () => { await result.current.executeReply({ threadId: 't1', messageId: 'm1', platform: 'linkedin', replyText: 'hi', messageType: 'comment', idempotencyKey: 'k-TESTONLY-c18-client' }); });
    expect(bodies[0]).toMatchObject({ idempotency_key: 'k-TESTONLY-c18-client' });
  });
});
