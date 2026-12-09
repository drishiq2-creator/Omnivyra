/**
 * @jest-environment jsdom
 *
 * G D5 C-12 / C-13 / F-3, RENDERED: pages/whatsapp/inbox.tsx reads the reply answer through the shared helpers.
 *   - 202 queued, a dropped network request and a 504 with an HTML body are NOT "Reply sent." and NOT a red failure:
 *     an amber notice, the text kept (K11: the page ignoring the kind would show "Reply sent.").
 *   - CONTROLS: 200 executed -> "Reply sent." (text cleared); 400 ACTION_NOT_SUPPORTED -> the red error.
 * (Owner info, unchanged: in production every WhatsApp reply is refused 400 ACTION_NOT_SUPPORTED - there is no WhatsApp
 * row in the engagement capability matrix. This suite mocks the route's answers.)
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('@/components/CompanyContext', () => ({ useCompanyContext: () => ({ selectedCompanyId: 'org-1' }) }));
jest.mock('next/head', () => ({ __esModule: true, default: () => null }));
jest.mock('next/link', () => ({ __esModule: true, default: ({ children }: { children: React.ReactNode }) => children }));
jest.mock('../../../components/ChatVoiceButton', () => ({ __esModule: true, default: () => null }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: WhatsAppInboxPage } = require('../../../pages/whatsapp/inbox');

const THREAD = { id: 'th-1', platform: 'whatsapp', platform_thread_id: '+15550001', created_at: '2026-12-05T00:00:00Z',
  updated_at: '2026-12-05T00:00:00Z', window_open: true, window_expires_at: new Date(Date.now() + 3_600_000).toISOString() };
const INBOUND = { id: 'msg-1', thread_id: 'th-1', platform_message_id: 'wamid.1', direction: 'inbound', content: 'Hi', created_at: '2026-12-05T00:00:00Z' };

type ReplyAnswer = { reject?: true; status?: number; body?: unknown; html?: true };
function mockFetch(answer: ReplyAnswer) {
  (global as any).fetch = jest.fn(async (url: string) => {
    const u = String(url);
    if (u.startsWith('/api/engagement/threads')) return { ok: true, status: 200, json: async () => ({ threads: [THREAD] }) };
    if (u.startsWith('/api/engagement/messages')) return { ok: true, status: 200, json: async () => ({ messages: [INBOUND] }) };
    if (u.startsWith('/api/engagement/reply')) {
      if (answer.reject) throw new TypeError('Failed to fetch');
      const status = answer.status ?? 200;
      return { ok: status >= 200 && status < 300, status, json: async () => { if (answer.html) throw new SyntaxError('Unexpected token <'); return answer.body; } };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });
}
async function typeAndSend() {
  render(<WhatsAppInboxPage />);
  fireEvent.click(await screen.findByText('+15550001'));
  const box = await screen.findByPlaceholderText(/Type a reply/);
  fireEvent.change(box, { target: { value: 'hello there' } });
  await act(async () => { fireEvent.click(screen.getByTitle('Send reply')); });
  return box;
}

describe('the WhatsApp page never shows an unknown or queued reply as sent, nor as a red failure', () => {
  it.each([
    ['202 queued', { status: 202, body: { success: true, status: 'queued', mode: 'browser' } }, /queued/i],
    ['a dropped network request', { reject: true }, /may already have been sent/i],
    ['a 504 with an HTML body', { status: 504, html: true }, /may already have been sent/i],
    ['the route catch-all 500', { status: 500, body: { error: 'boom' } }, /may already have been sent/i],
  ] as Array<[string, ReplyAnswer, RegExp]>)('%s -> amber notice, text kept, not "Reply sent."', async (_n, answer, words) => {
    mockFetch(answer);
    const box = await typeAndSend();
    const notice = await screen.findByTestId('reply-notice');
    expect(notice).toHaveTextContent(words);
    expect(notice.className).toMatch(/amber/);
    expect(screen.queryByText('Reply sent.')).toBeNull();
    expect(box).toHaveValue('hello there');
  });
  it('CONTROL: 200 executed -> "Reply sent." and the text is cleared', async () => {
    mockFetch({ status: 200, body: { success: true, status: 'executed', confirmed: true, platform_id: 'wamid.2' } });
    const box = await typeAndSend();
    expect(await screen.findByText('Reply sent.')).toBeInTheDocument();
    await waitFor(() => expect(box).toHaveValue(''));
    expect(screen.queryByTestId('reply-notice')).toBeNull();
  });
  it('CONTROL: 400 ACTION_NOT_SUPPORTED -> the red error with the server\'s words', async () => {
    mockFetch({ status: 400, body: { error: 'Reply is not supported on whatsapp.', code: 'ACTION_NOT_SUPPORTED' } });
    await typeAndSend();
    const err = await screen.findByText('Reply is not supported on whatsapp.');
    expect(err.className).toMatch(/red/);
    expect(screen.queryByTestId('reply-notice')).toBeNull();
  });
});

// G D9 C-22: the page carries the shared draft key (hooks/useReplyDraftKey) - reused after a lost response, renewed after
// a confirmed send
describe('C-22: the WhatsApp page sends a draft idempotency key', () => {
  beforeEach(() => { window.sessionStorage.clear(); });
  it('a lost response, then Send again (same text) -> the SAME key; after a confirmed send the same text gets a NEW key', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let n = 0;
    (global as any).fetch = jest.fn(async (url: string, init?: { body?: string }) => {
      const u = String(url);
      if (u.startsWith('/api/engagement/threads')) return { ok: true, status: 200, json: async () => ({ threads: [THREAD] }) };
      if (u.startsWith('/api/engagement/messages')) return { ok: true, status: 200, json: async () => ({ messages: [INBOUND] }) };
      if (u.startsWith('/api/engagement/reply')) {
        bodies.push(JSON.parse(String(init?.body)));
        n += 1;
        if (n === 1) throw new TypeError('Failed to fetch');
        return { ok: true, status: 200, json: async () => ({ success: true, status: 'executed', confirmed: true, platform_id: 'wamid.2' }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });
    const box = await typeAndSend();                                   // attempt 1: lost
    await screen.findByTestId('reply-notice');
    await act(async () => { fireEvent.click(screen.getByTitle('Send reply')); });   // attempt 2: same text
    await screen.findByText('Reply sent.');
    fireEvent.change(box, { target: { value: 'hello there' } });
    await act(async () => { fireEvent.click(screen.getByTitle('Send reply')); });   // attempt 3: a NEW draft
    expect(bodies).toHaveLength(3);
    expect(typeof bodies[0].idempotency_key).toBe('string');
    expect(bodies[1].idempotency_key).toBe(bodies[0].idempotency_key);
    expect(bodies[2].idempotency_key).not.toBe(bodies[1].idempotency_key);
  });
});
