/**
 * @jest-environment jsdom
 *
 * G D11 C-27: pages/engagement-inbox.tsx's send path, RENDERED (it was guarded only by a source pin). Signals,
 * campaigns, intelligence and the reply route are mocked; a signal is selected, a reply typed and sent.
 *  - a lost response, then Send again with the same text -> the SAME idempotency_key; after a confirmed send the same
 *    text gets a NEW key (J5c: an aliased renew; J15: an unstable hook id, e.g. useReplyDraftKey(String(Math.random())));
 *  - the key follows the TEXT the body sends (J16: the page keying a different text than body.reply_text): draft A
 *    (lost), draft B (lost), draft A again -> A's key comes back, B's differs;
 *  - the lost response is an amber notice with the text kept; the confirmed send is the green line.
 */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';

jest.mock('@/components/CompanyContext', () => ({ useCompanyContext: () => ({ selectedCompanyId: 'org-1' }) }));
jest.mock('next/head', () => ({ __esModule: true, default: () => null }));
jest.mock('../../../components/ChatVoiceButton', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/ui/PlatformIcon', () => ({ __esModule: true, default: () => null }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { default: EngagementInboxPage } = require('../../../pages/engagement-inbox');

const SIGNAL = {
  id: 'sig-1', campaign_id: 'c-1', activity_id: 'a-1', platform: 'linkedin', author: 'Ada Author', content: 'Great post',
  signal_type: 'comment', engagement_score: 0.5, detected_at: '2026-12-05T00:00:00Z',
};
type Answer = { reject?: true; status?: number; body?: unknown };
let replyAnswers: Answer[] = [];
const replyBodies: Array<Record<string, unknown>> = [];
beforeEach(() => {
  window.sessionStorage.clear();
  replyAnswers = []; replyBodies.length = 0;
  (global as any).fetch = jest.fn(async (url: string, init?: { body?: string }) => {
    const u = String(url);
    if (u.startsWith('/api/engagement/campaign-signals')) return { ok: true, status: 200, json: async () => ({ signals: [SIGNAL] }) };
    if (u.startsWith('/api/campaigns/list')) return { ok: true, status: 200, json: async () => ({ campaigns: [] }) };
    if (u.startsWith('/api/engagement/reply')) {
      replyBodies.push(JSON.parse(String(init?.body)));
      const a = replyAnswers.shift() ?? { status: 200, body: { success: true, status: 'executed', confirmed: true, platform_id: 'urn:x' } };
      if (a.reject) throw new TypeError('Failed to fetch');
      const status = a.status ?? 200;
      return { ok: status >= 200 && status < 300, status, json: async () => a.body };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });
});

async function openSignal() {
  render(<EngagementInboxPage />);
  fireEvent.click(await screen.findByText('Ada Author'));
  return screen.findByPlaceholderText('Type your reply...');
}
const sendNow = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: /Send Reply/ })); });
const LOST: Answer = { reject: true };

it('a lost response, then Send again (same text) -> the SAME key; a confirmed send -> the next same-text draft gets a NEW key', async () => {
  replyAnswers = [LOST, { status: 200, body: { success: true, status: 'executed', confirmed: true, platform_id: 'urn:x' } }];
  const box = await openSignal();
  fireEvent.change(box, { target: { value: 'hello there' } });
  await sendNow();
  expect(await screen.findByTestId('reply-notice')).toHaveTextContent(/may already have been sent/i);
  expect(box).toHaveValue('hello there');
  await sendNow();
  expect(await screen.findByText('Reply sent successfully.')).toBeInTheDocument();
  fireEvent.change(box, { target: { value: 'hello there' } });
  await sendNow();
  expect(replyBodies).toHaveLength(3);
  expect(String(replyBodies[0].idempotency_key)).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
  expect(replyBodies[1].idempotency_key).toBe(replyBodies[0].idempotency_key);     // J5c / J15
  expect(replyBodies[2].idempotency_key).not.toBe(replyBodies[1].idempotency_key);
});

it('the key follows the text the body sends: draft A (lost), draft B (lost), draft A again -> A\'s key returns, B\'s differs (J16)', async () => {
  replyAnswers = [LOST, LOST, LOST];
  const box = await openSignal();
  fireEvent.change(box, { target: { value: 'draft A' } });
  await sendNow();
  fireEvent.change(box, { target: { value: 'draft B' } });
  await sendNow();
  fireEvent.change(box, { target: { value: 'draft A' } });
  await sendNow();
  expect(replyBodies.map((b) => b.reply_text)).toEqual(['draft A', 'draft B', 'draft A']);
  expect(replyBodies[1].idempotency_key).not.toBe(replyBodies[0].idempotency_key);
  expect(replyBodies[2].idempotency_key).toBe(replyBodies[0].idempotency_key);
});

it('CONTROL: a 409 already-posted answer is amber and clears the text (the reply exists)', async () => {
  replyAnswers = [{ status: 409, body: { code: 'DUPLICATE_REPLY_PENDING_CONFIRMATION', error: 'x' } }];
  const box = await openSignal();
  fireEvent.change(box, { target: { value: 'hello there' } });
  await sendNow();
  expect(await screen.findByTestId('reply-notice')).toHaveTextContent(/already posted/i);
  expect(box).toHaveValue('');
});
