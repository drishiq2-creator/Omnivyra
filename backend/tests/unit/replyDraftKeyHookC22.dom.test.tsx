/**
 * @jest-environment jsdom
 *
 * G D9 C-22 + F5: the SHARED reply-draft key (hooks/useReplyDraftKey.ts) used by ReplyComposer and both reply pages,
 * and the shared disposition (lib/engagement/replyOutcome.replyDraftDisposition) saying when a surface renews the key and
 * clears the text. F5: the key lives in sessionStorage per (thread, text hash), so a reload after a lost response keeps
 * it; renewal (confirmed send, reply known to exist, definite failure) removes it.
 */
import { act, renderHook } from '@testing-library/react';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const draft = require('../../../hooks/useReplyDraftKey');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const outcome = require('../../../lib/engagement/replyOutcome');

beforeEach(() => { window.sessionStorage.clear(); });

describe('useReplyDraftKey', () => {
  it('the same draft (thread + text) keeps ONE key; a different text or thread is a different key', () => {
    const { result } = renderHook(({ t }) => draft.useReplyDraftKey(t), { initialProps: { t: 'th-1' } });
    const k1 = result.current.keyFor('hello there');
    expect(k1).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(result.current.keyFor('  hello there  ')).toBe(k1);            // surrounding whitespace is the same draft
    expect(result.current.keyFor('hello there, edited')).not.toBe(k1);
    const { result: other } = renderHook(() => draft.useReplyDraftKey('th-2'));
    expect(other.current.keyFor('hello there')).not.toBe(k1);
  });
  it('F5: a RELOAD (a new hook instance) after a lost response keeps the key (sessionStorage per thread + text hash)', () => {
    const first = renderHook(() => draft.useReplyDraftKey('th-1'));
    const k1 = first.result.current.keyFor('hello there');
    first.unmount();
    const second = renderHook(() => draft.useReplyDraftKey('th-1'));
    expect(second.result.current.keyFor('hello there')).toBe(k1);
    // the slot names the draft by a HASH - the text itself is not stored
    expect(Object.keys(window.sessionStorage).some((k) => k.includes('hello there'))).toBe(false);
  });
  it('renew(text) drops the key: the same text then gets a NEW key, also after a reload', () => {
    const { result } = renderHook(() => draft.useReplyDraftKey('th-1'));
    const k1 = result.current.keyFor('hello there');
    act(() => { result.current.renew('hello there'); });
    const k2 = result.current.keyFor('hello there');
    expect(k2).not.toBe(k1);
    const reload = renderHook(() => draft.useReplyDraftKey('th-1'));
    expect(reload.result.current.keyFor('hello there')).toBe(k2);
  });
  it('a storage that throws falls back to memory (the key is still reused within the page)', () => {
    const spy = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    const spy2 = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    try {
      const { result } = renderHook(() => draft.useReplyDraftKey('th-1'));
      const k1 = result.current.keyFor('hello there');
      expect(result.current.keyFor('hello there')).toBe(k1);
    } finally { spy.mockRestore(); spy2.mockRestore(); }
  });
});

describe('replyDraftDisposition: when a surface renews the key and clears the text', () => {
  it.each([
    ['sent', { renewKey: true, clearText: true }],
    ['sent_unconfirmed', { renewKey: true, clearText: true }],
    ['already_posted', { renewKey: true, clearText: true }],
    ['failed', { renewKey: true, clearText: false }],
    ['queued', { renewKey: false, clearText: false }],
    ['outcome_unknown', { renewKey: false, clearText: false }],
  ])('%s -> %p', (kind, expected) => {
    expect(outcome.replyDraftDisposition(kind)).toEqual(expected);
  });
});

// G D10 J13: a stored value that is not a valid key (tampered / truncated) is never sent - a fresh key replaces it
describe('J13: the stored key shape is checked', () => {
  it.each(['bad key!', 'short', ''])('a stored %p is replaced by a fresh, valid key', (stored) => {
    window.sessionStorage.setItem(draft.replyDraftStorageKey('th-1', 'hello there'), stored);
    const { result } = renderHook(() => draft.useReplyDraftKey('th-1'));
    const k = result.current.keyFor('hello there');
    expect(k).not.toBe(stored);
    expect(k).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
  });
  it('CONTROL: a stored VALID key is reused', () => {
    window.sessionStorage.setItem(draft.replyDraftStorageKey('th-1', 'hello there'), 'k-TESTONLY-c18-route');
    const { result } = renderHook(() => draft.useReplyDraftKey('th-1'));
    expect(result.current.keyFor('hello there')).toBe('k-TESTONLY-c18-route');
  });
});

// G D10 C-24: the pages' send step is ONE helper (sendDraftReply) - key for the draft, POST it, apply the disposition
describe('C-24: sendDraftReply (the send step of both reply pages)', () => {
  const ok = { kind: 'sent', status: 200, json: { success: true, status: 'executed' } };
  const lost = { kind: 'outcome_unknown', status: null, json: null };
  it('a lost response, then Send again (same text) -> the SAME key; after a confirmed send the same text gets a NEW key', async () => {
    const { result } = renderHook(() => draft.useReplyDraftKey('sig-1'));
    const send = jest.fn().mockResolvedValueOnce(lost).mockResolvedValueOnce(ok).mockResolvedValueOnce(ok);
    await act(async () => { await outcome.sendDraftReply({ draftKey: result.current, text: 'hello there', body: { a: 1 }, send }); });
    await act(async () => { await outcome.sendDraftReply({ draftKey: result.current, text: 'hello there', body: { a: 1 }, send }); });
    await act(async () => { await outcome.sendDraftReply({ draftKey: result.current, text: 'hello there', body: { a: 1 }, send }); });
    const keys = send.mock.calls.map((c: any[]) => c[0].idempotency_key);
    expect(keys[0]).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(keys[1]).toBe(keys[0]);          // J5 / J5b: a renew before the send or an extra renew breaks this
    expect(keys[2]).not.toBe(keys[1]);
    expect(send.mock.calls[0][0]).toMatchObject({ a: 1 });
  });
  it('returns the answer and the disposition (clear the text on a confirmed send; keep it after a lost response)', async () => {
    const { result } = renderHook(() => draft.useReplyDraftKey('sig-2'));
    const r1 = await outcome.sendDraftReply({ draftKey: result.current, text: 'x text', body: {}, send: jest.fn().mockResolvedValue(lost) });
    expect(r1.disposition).toEqual({ renewKey: false, clearText: false });
    const r2 = await outcome.sendDraftReply({ draftKey: result.current, text: 'x text', body: {}, send: jest.fn().mockResolvedValue(ok) });
    expect(r2.sent.kind).toBe('sent');
    expect(r2.disposition).toEqual({ renewKey: true, clearText: true });
  });
});
