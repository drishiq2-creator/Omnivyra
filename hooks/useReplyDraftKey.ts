/**
 * G D8 C-18 / G D9 C-22 + F5: ONE reply-draft idempotency key, shared by every reply surface (ReplyComposer, the
 * engagement inbox page, the WhatsApp page).
 *
 *  - one key per draft = (thread, text): the same draft resent after an unknown outcome or a lost response REUSES its key,
 *    so /api/engagement/reply replays the prior action instead of posting again;
 *  - a different text or a different thread is a different draft -> a different key;
 *  - renew(thread text) drops the draft's key: after a confirmed send, after the reply is known to exist
 *    (sent_unconfirmed / already_posted) or after a definite failure (nothing was sent) - the next attempt is new;
 *  - F5: the key is kept in sessionStorage per (thread, text hash), so a page reload after a lost response keeps it.
 *    Storage that throws or is unavailable (private mode, quotas) falls back to memory for this page's life.
 */
import { useCallback, useRef } from 'react';

const STORAGE_PREFIX = 'omnivyra:reply-draft-key:';
const KEY_SHAPE = /^[A-Za-z0-9_-]{8,128}$/;

/** A fresh key: letters, digits and '-' (the route's accepted format). */
export function mintReplyKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(bytes); else for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** FNV-1a 32-bit of the trimmed text: the storage slot names the draft without storing its text. */
export function replyDraftTextHash(text: string): string {
  let h = 0x811c9dc5;
  const t = text.trim();
  for (let i = 0; i < t.length; i += 1) {
    h ^= t.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function replyDraftStorageKey(threadId: string, text: string): string {
  return `${STORAGE_PREFIX}${threadId}:${replyDraftTextHash(text)}`;
}

function storage(): Storage | null {
  try { return typeof window !== 'undefined' && window.sessionStorage ? window.sessionStorage : null; } catch { return null; }
}

export function useReplyDraftKey(threadId: string) {
  const memory = useRef(new Map<string, string>());
  const keyFor = useCallback((text: string): string => {
    const slot = replyDraftStorageKey(threadId, text);
    let key = memory.current.get(slot) ?? null;
    if (!key) {
      try { key = storage()?.getItem(slot) ?? null; } catch { key = null; }
    }
    if (!key || !KEY_SHAPE.test(key)) key = mintReplyKey();
    memory.current.set(slot, key);
    try { storage()?.setItem(slot, key); } catch { /* memory keeps it */ }
    return key;
  }, [threadId]);
  const renew = useCallback((text: string): void => {
    const slot = replyDraftStorageKey(threadId, text);
    memory.current.delete(slot);
    try { storage()?.removeItem(slot); } catch { /* nothing stored */ }
  }, [threadId]);
  return { keyFor, renew };
}
