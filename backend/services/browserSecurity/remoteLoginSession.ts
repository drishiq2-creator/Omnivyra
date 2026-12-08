import { launchBrowser, releaseBrowserResources, type PlaywrightLike } from '../browserRuntime/browserLauncher';
import { settleWithin } from '../browserRuntime/settleWithin';
import { canonicalMemberId } from '../salesNav/contract';
import { loadSalesNavReaderScript } from '../rpaWorker/salesNavReaderScript';
import { observeRpaPageIdentity } from '../rpaWorker/rpaSessionIdentity';
import type { PlaywrightStorageState, RpaSessionActor, RpaSessionKey, RpaSessionMetadata } from '../rpaWorker/rpaSessionStore';
import { RPA_LINKEDIN_PLATFORM } from '../rpaWorker/rpaProviderAccountResolver';
import { isLinkedinAuthPage, LINKEDIN_LOGIN_FLOW_PATH, LINKEDIN_LOGIN_START_URL, SALESNAV_IDENTITY_PAGE } from './navigationPolicy';
import { createSecureContext, navigationVerdict, secureLaunchOptions, type SecureContextHandle, type SecureLaunch } from './secureBrowserContext';
import { memberFromServerBytes, reconcileMember } from './serverIdentity';
import type { EgressProxyOptions } from './egressProxy';

/**
 * C5 (SALESNAV-PLAYWRIGHT-READINESS 2 option A; owner 2026-12-07): the user signs in to LinkedIn ONCE, themselves, in
 * a browser Omnivyra runs on the worker. No cookie / session is ever handed over by the client (the hand-over routes
 * rpa/auth/start, save-session, complete stay 410).
 *
 *   1. launch through the gated launcher + the egress allow-list proxy (purpose linkedin_login), ONE secure context
 *      with NO storageState, goto THE login page (LINKEDIN_LOGIN_START_URL) - the only URL this module commands
 *      besides the identity page in step 4;
 *   2. CDP screencast: JPEG frames go to `onFrame` (the transport, C6) - never logged, never stored;
 *   3. the client's input is WHITELISTED (validateLoginInput): mouse, key (named keys only), insertText (the password
 *      and the 2FA code). There is no navigation, URL, eval, script or raw-CDP command; the main frame can only go
 *      where the user's clicks take it AND the linkedin_login navigation allow-list permits (route guard + proxy);
 *   4. when the page has left every sign-in / checkpoint page, ONE navigation to the neutral Sales Navigator page:
 *      success ONLY when the SERVER's bytes name exactly one member (memberFromServerBytes; the DOM can only refuse);
 *   5. success -> context.storageState() -> beforeSave (C7 binding check) -> saveRpaSession(purpose salesnav_read,
 *      sealed) -> afterSave (C7 bind) -> close. Any other end (TTL, idle, identity unreadable, user cancel, a save
 *      refusal, a crash) closes the browser and saves NOTHING.
 * Bounds: absolute TTL (default 10 min), idle timeout (default 3 min without input), ONE session per (organization,
 * user) and at most `maxConcurrent` per process; the whole lifetime runs inside the heavy slot when one is given.
 * Never logs frames, keystrokes, text, cookies, URLs' queries or the storage state; events carry codes only.
 */

export const REMOTE_LOGIN_TTL_MS = 10 * 60_000;
export const REMOTE_LOGIN_IDLE_MS = 3 * 60_000;
export const REMOTE_LOGIN_POLL_MS = 2_000;
export const REMOTE_LOGIN_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
export const REMOTE_LOGIN_MAX_TEXT = 256;
/**
 * B-3: the bound on EACH teardown step (stop screencast, CDP detach, the secure context close, the egress proxy close).
 * A hung step never keeps finish() from release(): with maxConcurrent 1 that would refuse every later sign-in
 * (REMOTE_LOGIN_CAPACITY) until a restart. The browser itself is bounded (and force-killed) by releaseBrowserResources.
 */
export const REMOTE_LOGIN_CLOSE_STEP_MS = 5_000;
/**
 * G-4: the longest a sign-in waits for the shared heavy slot (HEAVY_JOB_CONCURRENCY, shared with rendering, planning,
 * RPA and dispatch) BEFORE anything launches. Past it the start is refused REMOTE_LOGIN_BUSY and the registry entry is
 * released (a retry works); a slot granted after that is handed back at once.
 */
export const REMOTE_LOGIN_SLOT_WAIT_MS = 20_000;
/** Named keys only (characters arrive as insertText). No modifier other than Shift: no shortcuts. */
export const REMOTE_LOGIN_KEYS: ReadonlySet<string> = new Set([
  'Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Shift',
]);
const KEY_CODES: Readonly<Record<string, number>> = {
  Enter: 13, Tab: 9, Backspace: 8, Delete: 46, Escape: 27, ArrowLeft: 37, ArrowRight: 39, ArrowUp: 38, ArrowDown: 40, Home: 36, End: 35, Shift: 16,
};
const SHIFT = 8;

export type RemoteLoginInput =
  | { readonly t: 'mouse'; readonly type: 'mousePressed' | 'mouseReleased' | 'mouseMoved'; readonly x: number; readonly y: number; readonly button: 'left' | 'none'; readonly clickCount: number }
  | { readonly t: 'wheel'; readonly x: number; readonly y: number; readonly deltaX: number; readonly deltaY: number }
  | { readonly t: 'key'; readonly type: 'keyDown' | 'keyUp'; readonly key: string; readonly modifiers: number }
  | { readonly t: 'text'; readonly text: string };

const num = (v: unknown, min: number, max: number): number | null =>
  (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null);

/**
 * PURE: the ONLY client messages that reach the browser. Anything else (a navigation, a URL, an eval, a CDP method,
 * an unknown key, a modifier shortcut, control characters, an oversize text, extra fields) is null = refused.
 */
export function validateLoginInput(raw: unknown): RemoteLoginInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const only = (keys: string[]) => Object.keys(m).every((k) => keys.includes(k));
  const { width, height } = REMOTE_LOGIN_VIEWPORT;
  if (m.t === 'mouse') {
    if (!only(['t', 'type', 'x', 'y', 'button', 'clickCount'])) return null;
    const type = m.type === 'mousePressed' || m.type === 'mouseReleased' || m.type === 'mouseMoved' ? m.type : null;
    const x = num(m.x, 0, width); const y = num(m.y, 0, height);
    const button = m.button === 'left' || m.button === 'none' ? m.button : null;
    const clickCount = num(m.clickCount, 0, 3);
    if (!type || x === null || y === null || !button || clickCount === null || !Number.isInteger(clickCount)) return null;
    return { t: 'mouse', type, x, y, button, clickCount };
  }
  if (m.t === 'wheel') {
    if (!only(['t', 'x', 'y', 'deltaX', 'deltaY'])) return null;
    const x = num(m.x, 0, width); const y = num(m.y, 0, height);
    const deltaX = num(m.deltaX, -2000, 2000); const deltaY = num(m.deltaY, -2000, 2000);
    if (x === null || y === null || deltaX === null || deltaY === null) return null;
    return { t: 'wheel', x, y, deltaX, deltaY };
  }
  if (m.t === 'key') {
    if (!only(['t', 'type', 'key', 'modifiers'])) return null;
    const type = m.type === 'keyDown' || m.type === 'keyUp' ? m.type : null;
    const key = typeof m.key === 'string' && REMOTE_LOGIN_KEYS.has(m.key) ? m.key : null;
    const modifiers = m.modifiers === undefined ? 0 : m.modifiers;
    if (!type || !key || (modifiers !== 0 && modifiers !== SHIFT)) return null;
    return { t: 'key', type, key, modifiers: modifiers as number };
  }
  if (m.t === 'text') {
    if (!only(['t', 'text'])) return null;
    const text = typeof m.text === 'string' ? m.text : null;
    // printable only: no control characters (no Enter / Tab smuggled through insertText), bounded
    if (text === null || text.length === 0 || text.length > REMOTE_LOGIN_MAX_TEXT || /[\u0000-\u001f\u007f-\u009f]/.test(text)) return null;
    return { t: 'text', text };
  }
  return null;
}

/** The CDP call for one validated input (the only methods this module ever sends on behalf of the client). */
export function cdpCallFor(i: RemoteLoginInput): { method: 'Input.dispatchMouseEvent' | 'Input.dispatchKeyEvent' | 'Input.insertText'; params: Record<string, unknown> } {
  if (i.t === 'mouse') return { method: 'Input.dispatchMouseEvent', params: { type: i.type, x: i.x, y: i.y, button: i.button, clickCount: i.clickCount } };
  if (i.t === 'wheel') return { method: 'Input.dispatchMouseEvent', params: { type: 'mouseWheel', x: i.x, y: i.y, deltaX: i.deltaX, deltaY: i.deltaY } };
  if (i.t === 'key') {
    // B-5: Enter's keyDown carries text '\r' (type 'keyDown' = rawKeyDown + char in Chromium) so a form submits; a
    // rawKeyDown without text raises no keypress and no implicit submit. The text is fixed here, never the client's.
    if (i.key === 'Enter' && i.type === 'keyDown') {
      return { method: 'Input.dispatchKeyEvent', params: {
        type: 'keyDown', key: 'Enter', code: 'Enter', modifiers: i.modifiers, text: '\r', unmodifiedText: '\r',
        windowsVirtualKeyCode: KEY_CODES.Enter, nativeVirtualKeyCode: KEY_CODES.Enter,
      } };
    }
    return { method: 'Input.dispatchKeyEvent', params: {
      type: i.type === 'keyDown' ? 'rawKeyDown' : 'keyUp', key: i.key, code: i.key, modifiers: i.modifiers,
      windowsVirtualKeyCode: KEY_CODES[i.key], nativeVirtualKeyCode: KEY_CODES[i.key],
    } };
  }
  return { method: 'Input.insertText', params: { text: i.text } };
}

export type RemoteLoginState = 'starting' | 'awaiting_user' | 'verifying' | 'succeeded' | 'failed' | 'closed';
export type RemoteLoginEndCode =
  | 'saved' | 'ttl_expired' | 'idle_timeout' | 'closed_by_user' | 'revoked' | 'identity_unreadable'
  | 'identity_page_unconfirmed' | 'binding_refused' | 'save_failed' | 'browser_lost' | 'start_failed'
  /** G-SEC N2: the session was saved and its revoke could not be PROVEN - it may still be usable; disconnect again. */
  | 'revoke_not_proven';
export type RemoteLoginRefusal =
  | 'REMOTE_LOGIN_ALREADY_OPEN' | 'REMOTE_LOGIN_CAPACITY' | 'RPA_EGRESS_GUARD_UNAVAILABLE' | 'RPA_BROWSER_LAUNCH_FAILED'
  | 'RPA_ISOLATION_UNAVAILABLE' | 'REMOTE_LOGIN_SCREENCAST_UNAVAILABLE' | 'REMOTE_LOGIN_INPUT_INVALID'
  /** G-4: no heavy slot within REMOTE_LOGIN_SLOT_WAIT_MS - nothing launched; try again shortly. */
  | 'REMOTE_LOGIN_BUSY';

/**
 * G-SEC F9: only LinkedIn's own cookies and origins are sealed (a challenge host's cookies - Arkose - or anything else
 * the sign-in touched is never kept). PURE.
 */
export function linkedinOnlyStorageState(state: unknown): PlaywrightStorageState {
  const s = (state && typeof state === 'object' ? state : {}) as { cookies?: unknown; origins?: unknown };
  const isLinkedinHost = (h: string) => { const x = h.replace(/^\./, '').toLowerCase(); return x === 'linkedin.com' || x.endsWith('.linkedin.com'); };
  const cookies = Array.isArray(s.cookies)
    ? (s.cookies as Array<Record<string, unknown>>).filter((c) => typeof c?.domain === 'string' && isLinkedinHost(c.domain as string)) : [];
  const origins = Array.isArray(s.origins)
    ? (s.origins as Array<Record<string, unknown>>).filter((o) => {
      try { const u = new URL(String(o?.origin ?? '')); return u.protocol === 'https:' && isLinkedinHost(u.hostname); } catch { return false; }
    }) : [];
  return { cookies, origins };
}

/**
 * PURE: is the page still inside the sign-in flow (sign-in, submit, checkpoint, two-step, challenge)? Only when it is
 * NOT does the session verify the identity (which navigates away). /feed/ - where a finished sign-in lands - is done.
 */
export function stillSigningIn(url: string): boolean {
  if (!url || url === 'about:blank') return true;
  if (isLinkedinAuthPage(url)) return true;
  let u: URL;
  try { u = new URL(url); } catch { return true; }
  if (u.hostname.toLowerCase() !== 'www.linkedin.com' && u.hostname.toLowerCase() !== 'linkedin.com') return true;
  return LINKEDIN_LOGIN_FLOW_PATH.test(u.pathname) && !/^\/feed\/?$/i.test(u.pathname);
}

export interface RemoteLoginFrame { readonly data: string; readonly width: number; readonly height: number }
export interface RemoteLoginOutcome { readonly code: RemoteLoginEndCode; readonly memberId: string | null; readonly detail?: string }

/** C8: one sign-in lifecycle step (codes and the member id only - never a secret). */
export interface RemoteLoginAuditEvent {
  readonly action: 'started' | 'succeeded' | 'failed' | 'revoked';
  readonly code: string;
  readonly memberId: string | null;
}

/** C7 / C8 hooks: never given a secret (the member id and codes only). */
export interface RemoteLoginHooks {
  /** C7: may this member be bound by this user in this company? Called BEFORE anything is saved. */
  readonly beforeSave?: (memberId: string) => Promise<{ ok: true } | { ok: false; code: string }>;
  /** C7: record the binding after the session is sealed (a failure is reported, the session stays sealed). */
  /**
   * C7 + G-SEC F4 / G-FLOW N-3: after the session is sealed - re-check a disconnect and record the binding. A refusal
   * means the hook already REVOKED the sealed row; the session then finishes 'revoked' / 'binding_refused'.
   */
  readonly afterSave?: (memberId: string) => Promise<{ ok: true } | { ok: false; code: string } | void>;
  /**
   * B-2b: the session ended WHILE afterSave (the bind) was in flight and the bind went through: revoke the sealed row and
   * undo ONLY what this session's bind wrote. ok only when that is proven. Absent: the sealed row is revoked (B-2 path).
   */
  readonly undoAfterSave?: (memberId: string) => Promise<{ ok: true } | { ok: false; code: string }>;
  /** C8: one audit event per lifecycle step (started, succeeded, failed). */
  readonly audit?: (event: RemoteLoginAuditEvent) => Promise<void> | void;
}

export interface StartRemoteLoginInput {
  readonly organizationId: string;
  readonly userId: string;
  readonly loginSessionId: string;
  readonly onFrame: (frame: RemoteLoginFrame) => void;
  readonly onState?: (state: RemoteLoginState, code?: string) => void;
  readonly hooks?: RemoteLoginHooks;
  readonly ttlMs?: number;
  readonly idleMs?: number;
  readonly pollMs?: number;
  readonly navTimeoutMs?: number;
  /** B-3: per-step teardown bound (default REMOTE_LOGIN_CLOSE_STEP_MS). Tests only. */
  readonly closeStepMs?: number;
  readonly playwright?: PlaywrightLike;
  /** The process-wide heavy slot (bullmqClient.withHeavyJobSlot): held from before the launch until the end. */
  readonly heavySlot?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** G-4: the bound on the heavy-slot wait (default REMOTE_LOGIN_SLOT_WAIT_MS). Tests only. */
  readonly slotWaitMs?: number;
  /** Tests only. */
  readonly deps?: {
    readonly launch?: typeof launchBrowser;
    readonly proxy?: Partial<EgressProxyOptions>;
    readonly readerScript?: () => string | null;
    readonly save?: (key: RpaSessionKey, state: PlaywrightStorageState, metadata: RpaSessionMetadata, actor: RpaSessionActor) => Promise<unknown>;
    /** B-2: the revoke used to undo a save that completed after the session ended (default rpaSessionStore.revokeRpaSession). */
    readonly revoke?: (key: RpaSessionKey, actor: RpaSessionActor) => Promise<unknown>;
    readonly onContext?: (handle: SecureContextHandle) => Promise<void> | void;
  };
}

export interface RemoteLoginHandle {
  readonly loginSessionId: string;
  /** A client message: validated, then dispatched. Refused input never reaches the browser. */
  input(raw: unknown): Promise<'accepted' | 'refused' | 'closed'>;
  close(code?: 'closed_by_user' | 'revoked'): Promise<void>;
  readonly done: Promise<RemoteLoginOutcome>;
}

export interface RemoteLoginRegistry {
  readonly maxConcurrent: number;
  readonly open: Map<string, RemoteLoginHandle>;
  /** G-FLOW N-9: the LinkedIn member a live sign-in has verified -> its login-session id (one live sign-in per member). */
  readonly liveMembers: Map<string, string>;
}
export function createRemoteLoginRegistry(maxConcurrent = 1): RemoteLoginRegistry {
  return { maxConcurrent: Math.max(1, Math.floor(maxConcurrent)), open: new Map(), liveMembers: new Map() };
}
/** The process registry (the worker). */
export const REMOTE_LOGIN_REGISTRY = createRemoteLoginRegistry(1);
const userKey = (org: string, user: string) => `${org}:${user}`;

const defaultSave = async (key: RpaSessionKey, state: PlaywrightStorageState, metadata: RpaSessionMetadata, actor: RpaSessionActor) =>
  (await import('../rpaWorker/rpaSessionStore')).saveRpaSession(key, state, metadata, actor);
const defaultRevoke = async (key: RpaSessionKey, actor: RpaSessionActor) =>
  (await import('../rpaWorker/rpaSessionStore')).revokeRpaSession(key, actor);

/**
 * Start one sign-in. Refused (nothing launched) when the user already has one open or the process is at capacity.
 * Resolves once the login page is open and the screencast runs; `done` resolves when the session ends.
 */
export async function startRemoteLogin(
  input: StartRemoteLoginInput, registry: RemoteLoginRegistry = REMOTE_LOGIN_REGISTRY,
): Promise<{ ok: true; handle: RemoteLoginHandle } | { ok: false; code: RemoteLoginRefusal }> {
  const org = typeof input.organizationId === 'string' ? input.organizationId.trim() : '';
  const user = typeof input.userId === 'string' ? input.userId.trim() : '';
  const loginId = typeof input.loginSessionId === 'string' ? input.loginSessionId.trim() : '';
  if (!org || !user || !loginId) return { ok: false, code: 'REMOTE_LOGIN_INPUT_INVALID' };
  const uk = userKey(org, user);
  if (registry.open.has(uk)) return { ok: false, code: 'REMOTE_LOGIN_ALREADY_OPEN' };
  if (registry.open.size >= registry.maxConcurrent) return { ok: false, code: 'REMOTE_LOGIN_CAPACITY' };
  // reserve the slot synchronously (two concurrent starts for one user: the second is refused)
  const placeholder = { loginSessionId: loginId } as RemoteLoginHandle;
  registry.open.set(uk, placeholder);
  // the heavy slot is taken BEFORE the launch and held for the whole lifetime (released by release())
  let endLifetime: () => void = () => undefined;
  const lifetime = new Promise<void>((r) => { endLifetime = r; });
  /** B-1: drop every liveMembers entry this sign-in holds (release() and every early return after the claim). */
  const dropLiveMember = () => { for (const [m, ls] of registry.liveMembers) if (ls === loginId) registry.liveMembers.delete(m); };
  const release = () => {
    if (registry.open.get(uk) === placeholder || registry.open.get(uk)?.loginSessionId === loginId) registry.open.delete(uk);
    dropLiveMember();
    endLifetime();
  };
  const hooks = input.hooks ?? {};
  const audit = async (action: RemoteLoginAuditEvent['action'], code: string, memberId: string | null = null) => {
    try { await hooks.audit?.({ action, code, memberId }); } catch { /* an audit failure never changes the outcome */ }
  };
  const state = (s: RemoteLoginState, code?: string) => { try { input.onState?.(s, code); } catch { /* client gone */ } };
  state('starting');
  if (input.heavySlot) {
    // G-4: BOUNDED wait. 'timeout' -> refused BUSY, the registry entry released; a slot granted later is returned at
    // once (its fn resolves immediately), so nothing is ever held for a sign-in that is no longer waiting.
    const waitMs = typeof input.slotWaitMs === 'number' && input.slotWaitMs > 0 ? input.slotWaitMs : REMOTE_LOGIN_SLOT_WAIT_MS;
    const got = await new Promise<boolean>((resolve) => {
      let decided = false;
      const timer = setTimeout(() => { if (!decided) { decided = true; resolve(false); } }, waitMs);
      if (typeof (timer as any).unref === 'function') (timer as any).unref();
      void input.heavySlot!(async () => {
        if (decided) return;                                     // late grant: hand the slot straight back
        decided = true; clearTimeout(timer); resolve(true);
        await lifetime;
        // G N-7: a slot acquisition that REJECTS (queue store down) fails CLOSED - no slot, no launch (BUSY), never a
        // launch without the slot. A rejection after the grant (the lifetime ended) changes nothing: decided is set.
      }).catch(() => { if (!decided) { decided = true; clearTimeout(timer); resolve(false); } });
    });
    if (!got) { release(); return { ok: false, code: 'REMOTE_LOGIN_BUSY' }; }
  }

  let secure: SecureLaunch;
  try { secure = await secureLaunchOptions('linkedin_login', input.deps?.proxy ?? {}); } catch {
    release(); return { ok: false, code: 'RPA_EGRESS_GUARD_UNAVAILABLE' };
  }
  let browser: any = null;
  let handle: SecureContextHandle | null = null;
  let cdp: any = null;
  // B-3: every step bounded (settleWithin never throws); the browser close is bounded + force-killed by the launcher
  const stepMs = typeof input.closeStepMs === 'number' && input.closeStepMs > 0 ? input.closeStepMs : REMOTE_LOGIN_CLOSE_STEP_MS;
  const closeBrowser = async () => {
    await settleWithin(() => cdp?.send?.('Page.stopScreencast'), stepMs);
    await settleWithin(() => cdp?.detach?.(), stepMs);
    // the secure context close is itself 3 bounded steps (detach, page, context): room for all three, then cut
    await settleWithin(() => handle?.close(), 3 * stepMs);
    try { await releaseBrowserResources({ browser }); } catch { /* never throws */ }
    await settleWithin(() => secure.egress.close(), stepMs);
  };
  try {
    browser = await (input.deps?.launch ?? launchBrowser)({
      purpose: 'salesnav-login', playwright: input.playwright, proxy: secure.proxy, extraArgs: [...secure.extraArgs],
    });
  } catch {
    await closeBrowser(); release(); return { ok: false, code: 'RPA_BROWSER_LAUNCH_FAILED' };
  }
  try {
    // a FRESH context: no storageState is ever loaded into a sign-in browser
    handle = await createSecureContext(browser, { purpose: 'linkedin_login' });
    if (input.deps?.onContext) await input.deps.onContext(handle);
    try { await handle.page.setViewportSize?.(REMOTE_LOGIN_VIEWPORT); } catch { /* the double / default viewport */ }
    cdp = await handle.context.newCDPSession(handle.page);
  } catch {
    await closeBrowser(); release(); return { ok: false, code: 'RPA_ISOLATION_UNAVAILABLE' };
  }
  const h = handle;

  // the login page (the one commanded URL of the interactive phase)
  const first = await h.target.navigate(LINKEDIN_LOGIN_START_URL, input.navTimeoutMs ?? 30_000);
  if (navigationVerdict('linkedin_login', first).verdict === 'off_allowlist') {
    await closeBrowser(); release(); return { ok: false, code: 'RPA_ISOLATION_UNAVAILABLE' };
  }
  try {
    cdp.on('Page.screencastFrame', (ev: any) => {
      const sessionId = ev?.sessionId;
      try {
        if (typeof ev?.data === 'string') {
          input.onFrame({ data: ev.data, width: Number(ev?.metadata?.deviceWidth) || REMOTE_LOGIN_VIEWPORT.width, height: Number(ev?.metadata?.deviceHeight) || REMOTE_LOGIN_VIEWPORT.height });
        }
      } catch { /* a slow / gone viewer never stops the ack */ }
      cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined);
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: REMOTE_LOGIN_VIEWPORT.width, maxHeight: REMOTE_LOGIN_VIEWPORT.height, everyNthFrame: 1 });
  } catch {
    await closeBrowser(); release(); return { ok: false, code: 'REMOTE_LOGIN_SCREENCAST_UNAVAILABLE' };
  }

  let ended: RemoteLoginOutcome | null = null;
  let resolveDone!: (o: RemoteLoginOutcome) => void;
  const done = new Promise<RemoteLoginOutcome>((r) => { resolveDone = r; });
  let lastInput = Date.now();
  let verifying = false;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  // B-4: ONE poll timer at a time (re-armed after each tick), unref'd - never an array that grows ~300 per session
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  const finish = async (o: RemoteLoginOutcome) => {
    if (ended) return;
    ended = o;
    for (const t of timers) clearTimeout(t);
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    await closeBrowser();
    release();
    if (o.code === 'saved') { state('succeeded'); await audit('succeeded', o.code, o.memberId); } else {
      state(o.code === 'closed_by_user' ? 'closed' : 'failed', o.code);
      await audit(o.code === 'revoked' ? 'revoked' : 'failed', o.code, o.memberId);
    }
    resolveDone(o);
  };

  const verifyAndSave = async () => {
    verifying = true;
    state('verifying');
    const readerScript = input.deps?.readerScript ?? loadSalesNavReaderScript;
    const nav = await h.target.navigate(SALESNAV_IDENTITY_PAGE, input.navTimeoutMs ?? 30_000);
    if (ended) return;
    const v = navigationVerdict('linkedin_login', nav);
    if (v.verdict !== 'ok' || nav.serverBytes?.readFailed === true) return finish({ code: 'identity_page_unconfirmed', memberId: null });
    // the SERVER's bytes decide; the DOM can only refuse (serverIdentity.reconcileMember)
    const serverMember = memberFromServerBytes(nav.serverBytes, readerScript);
    const dom = await observeRpaPageIdentity(RPA_LINKEDIN_PLATFORM, h.target.evaluator, readerScript);
    // B-1: a close / TTL that landed during the DOM read: release() has already run - never claim the member after it
    if (ended) return;
    const { member } = reconcileMember(serverMember, dom.kind === 'linkedin_member' ? dom.memberUrn : null);
    const memberId = canonicalMemberId(member ?? '');
    if (!memberId) return finish({ code: 'identity_unreadable', memberId: null });
    // N-9: one live sign-in per LinkedIn member (another admin of the company signing in as the same account is refused)
    const holder = registry.liveMembers.get(memberId);
    if (holder && holder !== loginId) return finish({ code: 'binding_refused', memberId, detail: 'member_signin_in_progress' });
    // synchronous with the `ended` check above (no await between): set only while the session is live, so release()
    // (which drops every entry of this login id) always runs AFTER it
    registry.liveMembers.set(memberId, loginId);
    const allowed = hooks.beforeSave ? await hooks.beforeSave(memberId).catch(() => ({ ok: false as const, code: 'binding_unreadable' })) : { ok: true as const };
    if (ended) { dropLiveMember(); return; }
    if (allowed.ok !== true) {
      const code = (allowed as { code: string }).code;
      return finish({ code: code === 'revoke_requested' ? 'revoked' : 'binding_refused', memberId, detail: code });
    }
    let storage: PlaywrightStorageState;
    try { storage = linkedinOnlyStorageState(await h.context.storageState()); } catch { return finish({ code: 'save_failed', memberId, detail: 'storage_state_unreadable' }); }
    // F4: a close / revoke that landed while the state was read: nothing is saved
    if (ended) { dropLiveMember(); return; }
    const sessionKey: RpaSessionKey = { organizationId: org, platform: RPA_LINKEDIN_PLATFORM, providerAccountId: memberId, purpose: 'salesnav_read' };
    try {
      await (input.deps?.save ?? defaultSave)(
        sessionKey, storage, { last_login_at: new Date().toISOString() }, { actorUserId: user, source: 'salesnav_server_login' },
      );
    } catch (e) {
      // the store's fixed codes only (never a value)
      return finish({ code: 'save_failed', memberId, detail: String((e as Error)?.message ?? 'error').split(':')[0].slice(0, 60) });
    }
    // B-2 (the G-SEC F4 class): a close / TTL / revoke that landed DURING the save. The user was already told the sign-in
    // ended without saving, so the just-sealed row is revoked at once and the member is NOT bound (afterSave skipped).
    // The outcome stays the one finish() already reported; a wipe that cannot be PROVEN is audited as revoke_not_proven.
    const revokeSealed = async (reason: string): Promise<boolean> => {
      try {
        const out = await (input.deps?.revoke ?? defaultRevoke)(sessionKey, { actorUserId: user, source: `salesnav_server_login:${reason}` });
        return (out as { credentials_deleted?: unknown } | null)?.credentials_deleted === true;
      } catch { return false; }
    };
    if (ended) {
      const proven = await revokeSealed('ended_during_save');
      dropLiveMember();
      await audit('revoked', proven ? 'ended_during_save' : 'revoke_not_proven', memberId);
      return;
    }
    let after: { ok: true } | { ok: false; code: string } | void;
    try { after = await hooks.afterSave?.(memberId); } catch { after = { ok: false, code: 'after_save_threw' }; }
    // B-2b (the B-2 class, one step later): a close / TTL that landed DURING afterSave. finish() already reported the end,
    // so the end wins: a bind that went through is undone (only what this session wrote) with the sealed row; a refusal
    // from afterSave has already revoked - it is audited. Never "saved" after the end.
    if (ended) {
      dropLiveMember();
      if (after && after.ok === false) { await audit('revoked', after.code, memberId); return; }
      let proven = false;
      if (hooks.undoAfterSave) {
        try { proven = (await hooks.undoAfterSave(memberId)).ok === true; } catch { proven = false; }
      } else {
        proven = await revokeSealed('ended_during_bind');
      }
      await audit('revoked', proven ? 'ended_during_bind' : 'revoke_not_proven', memberId);
      return;
    }
    if (after && after.ok === false) {
      // G-SEC N2: a wipe that could not be PROVEN is its own outcome - the sealed row may still be live
      const code = after.code === 'revoke_requested' ? 'revoked' : after.code === 'revoke_not_proven' ? 'revoke_not_proven' : 'binding_refused';
      return finish({ code, memberId, detail: after.code });
    }
    return finish({ code: 'saved', memberId });
  };

  const poll = () => {
    if (ended) return;
    const t = setTimeout(async () => {
      pollTimer = null;
      if (ended || verifying) return;
      let closed = false;
      try { closed = h.target.isClosed(); } catch { closed = true; }
      if (closed) { await finish({ code: 'browser_lost', memberId: null }); return; }
      if (Date.now() - lastInput >= (input.idleMs ?? REMOTE_LOGIN_IDLE_MS)) { await finish({ code: 'idle_timeout', memberId: null }); return; }
      let url = '';
      try { url = String(h.page.url()); } catch { url = ''; }
      // still on a sign-in / checkpoint / 2FA page (or nowhere yet): the user is not done
      if (stillSigningIn(url)) { poll(); return; }
      try { await verifyAndSave(); } catch { await finish({ code: 'save_failed', memberId: null, detail: 'verify_threw' }); }
    }, input.pollMs ?? REMOTE_LOGIN_POLL_MS);
    if (typeof (t as any).unref === 'function') (t as any).unref();
    pollTimer = t;
  };
  const ttl = setTimeout(() => { void finish({ code: 'ttl_expired', memberId: null }); }, input.ttlMs ?? REMOTE_LOGIN_TTL_MS);
  timers.push(ttl);
  for (const t of timers) if (typeof (t as any).unref === 'function') (t as any).unref();

  const handleObj: RemoteLoginHandle = {
    loginSessionId: loginId,
    async input(raw: unknown) {
      if (ended || verifying) return 'closed';
      const i = validateLoginInput(raw);
      if (!i) return 'refused';
      lastInput = Date.now();
      const call = cdpCallFor(i);
      try { await cdp.send(call.method, call.params); } catch { return 'refused'; }
      return 'accepted';
    },
    async close(code = 'closed_by_user') { await finish({ code, memberId: null }); },
    done,
  };
  registry.open.set(uk, handleObj);
  await audit('started', 'started');
  state('awaiting_user');
  poll();
  return { ok: true, handle: handleObj };
}
