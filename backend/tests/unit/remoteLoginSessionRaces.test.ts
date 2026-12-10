/**
 * Package D -> C rework (virality-38 routing): FAILING-FIRST tests for three races / hangs in
 * backend/services/browserSecurity/remoteLoginSession.ts found by the remote-login soak work (B-1, B-2, B-3).
 * Each bug test is RED at 60b821330 for the reason in its name; each is paired with a CONTROL that is green at
 * 60b821330 and must stay green after the fix. No real browser, no network: the same secureBrowserDouble as C5.
 *
 * Author: virality-3e (failing-first patch remote-login-races-FAILING-FIRST-tests.patch, sha256 da669f57...dd558),
 * routed via the Control Tower to virality-82 / SN Agent C, applied verbatim (only this provenance note added).
 */
import { createRemoteLoginRegistry, startRemoteLogin, type StartRemoteLoginInput } from '../../services/browserSecurity/remoteLoginSession';
import { SALESNAV_IDENTITY_PAGE } from '../../services/browserSecurity/navigationPolicy';
import { secureBrowserDouble } from '../helpers/secureBrowserDouble';

const ORG = '00000000-0000-0000-0000-0000000000d5';
const USER = 'user-d5';
const M = 'ACoAAAd5raceMember01';
const URN = `urn:li:fsd_profile:${M}`;
const meCode = (u: string) => `<code style="display:none">${JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: u, plainId: 1 }, included: [] })}</code>`;

function gate() {
  let open!: () => void;
  let reached!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  const wasReached = new Promise<void>((r) => { reached = r; });
  return { open, opened, reached, wasReached };
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function world(opts: { evaluate?: (expr: string) => Promise<unknown>; pageClose?: () => Promise<void> } = {}) {
  let url = 'about:blank';
  const page: Record<string, unknown> = {
    url: () => url,
    goto: jest.fn(async (u: string) => { url = u; }),
    content: async () => (url === SALESNAV_IDENTITY_PAGE ? `<html><body>${meCode(URN)}</body></html>` : '<html></html>'),
  };
  if (opts.evaluate) page.evaluate = opts.evaluate;
  if (opts.pageClose) page.close = opts.pageClose;
  const d = secureBrowserDouble(page, {
    storageState: () => ({ cookies: [{ name: 'li_at', value: 'SYNTHETIC', domain: '.linkedin.com', path: '/' }], origins: [] }),
    cdpMethods: {
      'Page.startScreencast': () => ({}), 'Page.stopScreencast': () => ({}), 'Page.screencastFrameAck': () => ({}),
      'Input.dispatchMouseEvent': () => ({}), 'Input.dispatchKeyEvent': () => ({}), 'Input.insertText': () => ({}),
    },
  });
  const launch = jest.fn(async () => d.browser as never);
  const save = jest.fn(async () => ({ keyId: '0123abcd' }));
  const afterSave = jest.fn(async () => ({ ok: true as const }));
  // B-2 (SN Agent C): the undo of a save that completed after the session ended
  const revoke = jest.fn(async (..._a: unknown[]) => ({ credentials_deleted: true }));
  const input = (over: Partial<StartRemoteLoginInput> = {}): StartRemoteLoginInput => ({
    organizationId: ORG, userId: USER, loginSessionId: 'login-d5-1',
    onFrame: () => undefined, onState: () => undefined,
    hooks: { audit: async () => undefined, beforeSave: async () => ({ ok: true }), afterSave },
    pollMs: 5, deps: { launch: launch as never, save: save as never, revoke: revoke as never }, ...over,
  });
  return { d, page, launch, save, afterSave, revoke, input, finish: () => { url = 'https://www.linkedin.com/feed/'; } };
}

let spies: jest.SpyInstance[] = [];
beforeEach(() => { spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined)); });
afterEach(() => spies.forEach((s) => s.mockRestore()));

describe('B-1: a close during the DOM identity read must not leave a liveMembers entry behind', () => {
  it('BUG B-1: close() lands while observeRpaPageIdentity is awaited -> liveMembers is empty afterwards and the member can sign in again', async () => {
    const g = gate();
    const w = world({
      // only the identity DOM read (R.readMemberUrn) waits on the gate; any other evaluate answers at once
      evaluate: async (expr: string) => { if (expr.includes('readMemberUrn')) { g.reached(); await g.opened; } return null; },
    });
    const reg = createRemoteLoginRegistry(1);
    const r = await startRemoteLogin(w.input(), reg);
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    w.finish();
    await g.wasReached;                                        // verifyAndSave is now inside the identity read
    await r.handle.close();                                    // the user closes (or the TTL fires) right there
    expect(await r.handle.done).toEqual({ code: 'closed_by_user', memberId: null });
    g.open();                                                  // the identity read returns after the session ended
    await tick(50);
    // RED at 60b821330: registry.liveMembers.set(memberId, loginId) runs after release() and is never removed
    expect(reg.liveMembers.size).toBe(0);
    // ... and its consequence: the next sign-in as the SAME member is refused until the worker restarts
    const w2 = world();
    const r2 = await startRemoteLogin(w2.input({ loginSessionId: 'login-d5-2' }), reg);
    if (!r2.ok) throw new Error(String((r2 as { code?: unknown }).code));
    w2.finish();
    expect(await r2.handle.done).toEqual({ code: 'saved', memberId: M });
    expect(w.save).not.toHaveBeenCalled();                     // the closed session saved nothing
  });

  it('CONTROL B-1: without the close, the same slow identity read saves, and liveMembers is empty afterwards', async () => {
    const g = gate();
    const w = world({ evaluate: async (expr: string) => { if (expr.includes('readMemberUrn')) { g.reached(); await g.opened; } return null; } });
    const reg = createRemoteLoginRegistry(1);
    const r = await startRemoteLogin(w.input(), reg);
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    w.finish();
    await g.wasReached;
    g.open();
    expect(await r.handle.done).toEqual({ code: 'saved', memberId: M });
    expect(reg.liveMembers.size).toBe(0);
    expect(reg.open.size).toBe(0);
  });
});

describe('B-2: a close during the save must not bind the member (afterSave) after the session ended', () => {
  it('BUG B-2: close() lands while save() is awaited -> afterSave (the binding) is NOT called', async () => {
    const g = gate();
    const w = world();
    w.save.mockImplementation(async () => { g.reached(); await g.opened; return { keyId: '0123abcd' }; });
    const r = await startRemoteLogin(w.input(), createRemoteLoginRegistry(1));
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    w.finish();
    await g.wasReached;                                        // the sealed write is in flight
    await r.handle.close();                                    // the user closes / the TTL fires during the save
    expect(await r.handle.done).toEqual({ code: 'closed_by_user', memberId: null });
    g.open();                                                  // the save completes after the session ended
    await tick(50);
    // RED at 60b821330: no `ended` check after the save, so the binding is recorded for a session the user was told
    // was closed. The fix must also undo (revoke) the just-sealed row - asserted by whoever adopts the fix via its hook.
    expect(w.afterSave).not.toHaveBeenCalled();
    // SN Agent C: ... AND the just-sealed row is revoked (nothing usable remains for a session reported closed)
    expect(w.revoke).toHaveBeenCalledTimes(1);
    expect(w.revoke).toHaveBeenCalledWith(
      { organizationId: ORG, platform: 'linkedin', providerAccountId: M, purpose: 'salesnav_read' },
      { actorUserId: USER, source: 'salesnav_server_login:ended_during_save' },
    );
  });

  it('B-2 (SN Agent C): the undo cannot be PROVEN -> audited revoke_not_proven (never silent); the outcome stays closed', async () => {
    const g = gate();
    const w = world();
    const audit = jest.fn();
    w.revoke.mockImplementation(async () => ({ credentials_deleted: false }));
    w.save.mockImplementation(async () => { g.reached(); await g.opened; return { keyId: '0123abcd' }; });
    const r = await startRemoteLogin(w.input({ hooks: { audit, beforeSave: async () => ({ ok: true }), afterSave: w.afterSave } }), createRemoteLoginRegistry(1));
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    w.finish();
    await g.wasReached;
    await r.handle.close();
    expect(await r.handle.done).toEqual({ code: 'closed_by_user', memberId: null });
    g.open();
    await tick(50);
    expect(w.afterSave).not.toHaveBeenCalled();
    expect(w.revoke).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls.map((c) => c[0])).toContainEqual({ action: 'revoked', code: 'revoke_not_proven', memberId: M });
  });

  it('CONTROL B-2: without the close, the same slow save completes and afterSave binds the member once', async () => {
    const g = gate();
    const w = world();
    w.save.mockImplementation(async () => { g.reached(); await g.opened; return { keyId: '0123abcd' }; });
    const r = await startRemoteLogin(w.input(), createRemoteLoginRegistry(1));
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    w.finish();
    await g.wasReached;
    g.open();
    expect(await r.handle.done).toEqual({ code: 'saved', memberId: M });
    expect(w.afterSave).toHaveBeenCalledTimes(1);
    expect(w.afterSave).toHaveBeenCalledWith(M);
    expect(w.revoke).not.toHaveBeenCalled();                   // SN Agent C: no undo of a save the session kept
  });
});

describe('B-4 (SN Agent C): the poll timers never hold the process open and stop with the session', () => {
  it('every poll timer is unref\'d; after close no poll tick runs (CONTROL: polls do run while the session is live)', async () => {
    const POLL = 7;                                            // a delay no other timer in this path uses
    const real = global.setTimeout;
    const polls: Array<{ hasRef?: () => boolean }> = [];
    const spy = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      const t = real(fn, ms, ...rest) as unknown as { hasRef?: () => boolean };
      if (ms === POLL) polls.push(t);
      return t;
    }) as never);
    try {
      const w = world();
      const urlCalls = jest.fn();
      const url0 = w.page.url as () => string;
      w.page.url = () => { urlCalls(); return url0(); };
      const r = await startRemoteLogin(w.input({ pollMs: POLL }), createRemoteLoginRegistry(1));
      if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
      // wait for the poll to re-arm a few times (bounded; a loaded machine runs fewer 7 ms ticks per wall-clock ms)
      for (let i = 0; i < 100 && polls.length <= 3; i += 1) await tick(20);
      expect(polls.length).toBeGreaterThan(3);                 // CONTROL: the poll is alive and re-armed
      for (const t of polls) expect(t.hasRef?.()).toBe(false); // RED at 60b821330: poll timers keep a ref
      await r.handle.close();
      const after = urlCalls.mock.calls.length;
      const armed = polls.length;
      await tick(60);
      expect(urlCalls.mock.calls.length).toBe(after);          // no tick after the end
      expect(polls.length).toBe(armed);                        // and no re-arm
    } finally {
      spy.mockRestore();
    }
  });
});

describe('B-3: a hung page/context close must not keep the session (and the process slot) forever', () => {
  const BOUND_MS = 12_000;                                     // generous: the launcher's own close bound is 5 s per step
  const within = <T>(p: Promise<T>, ms: number) =>
    Promise.race([p.then((v) => ({ settled: true as const, v })), new Promise<{ settled: false }>((r) => setTimeout(() => r({ settled: false }), ms))]);

  it('BUG B-3: page.close() never settles -> close() still ends the session and frees the registry within the bound', async () => {
    const w = world({ pageClose: () => new Promise<void>(() => undefined) });     // hangs forever
    const reg = createRemoteLoginRegistry(1);
    const r = await startRemoteLogin(w.input(), reg);
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    void r.handle.close();
    // RED at 60b821330: closeBrowser awaits handle.close() (page.close, context.close) with no bound, so finish() never
    // reaches release(): done never resolves and every later sign-in gets REMOTE_LOGIN_CAPACITY until a restart
    const out = await within(r.handle.done, BOUND_MS);
    expect(out.settled).toBe(true);
    expect(reg.open.size).toBe(0);
  }, BOUND_MS + 8_000);

  it('B-3 (SN Agent C): EVERY teardown step hangs (stopScreencast, cdp.detach, page close, context close) -> still ends within the per-step bounds', async () => {
    const hang = () => new Promise<never>(() => undefined);
    const w = world({ pageClose: hang });
    // the double's context close and CDP detach / stopScreencast are made to hang too
    const browser = {
      ...w.d.browser,
      newContext: async (o?: unknown) => {
        const c = await w.d.browser.newContext(o);
        return {
          ...c,
          close: hang,
          newCDPSession: async (p: unknown) => {
            const cdp = await c.newCDPSession(p);
            return { ...cdp, send: (m: string, prm?: unknown) => (m === 'Page.stopScreencast' ? hang() : cdp.send(m, prm)), detach: hang };
          },
        };
      },
    };
    const reg = createRemoteLoginRegistry(1);
    const STEP = 50;
    const r = await startRemoteLogin(w.input({
      closeStepMs: STEP,
      deps: { launch: (async () => browser) as never, save: w.save as never, onContext: () => undefined },
    }), reg);
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    // 3 hanging steps, each bounded at STEP (the secure context close is ONE bounded step for the session)
    const t0 = Date.now();
    void r.handle.close();
    const out = await within(r.handle.done, 3_000);
    expect(out.settled).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(reg.open.size).toBe(0);
  }, 15_000);

  it('CONTROL B-3: a page.close() that settles -> the session ends at once and the registry is free', async () => {
    const w = world({ pageClose: async () => undefined });
    const reg = createRemoteLoginRegistry(1);
    const r = await startRemoteLogin(w.input(), reg);
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    void r.handle.close();
    const out = await within(r.handle.done, 2_000);
    expect(out.settled).toBe(true);
    expect(reg.open.size).toBe(0);
  });
});

describe('G-4 (SN Agent C): the heavy-slot wait is bounded; BUSY frees the registry; a late slot is handed back', () => {
  /** A FIFO semaphore shaped like bullmqClient.withHeavyJobSlot. */
  function semaphore(cap: number) {
    let active = 0;
    const q: Array<() => void> = [];
    const slot = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (active >= cap) await new Promise<void>((r) => q.push(r));
      active += 1;
      try { return await fn(); } finally { active -= 1; q.shift()?.(); }
    };
    return { slot, active: () => active, waiting: () => q.length };
  }
  const settleIn = <T>(p: Promise<T>, ms: number) =>
    Promise.race([p.then((v) => ({ settled: true as const, v })), new Promise<{ settled: false }>((r) => setTimeout(() => r({ settled: false }), ms))]);
  const WAIT = 60;

  it('slots exhausted -> REMOTE_LOGIN_BUSY within the bound, nothing launched, the registry free; a retry after a slot frees succeeds', async () => {
    const sem = semaphore(1);
    const busy = gate();
    void sem.slot(() => busy.opened);                          // another heavy job holds the only slot
    const w = world();
    const reg = createRemoteLoginRegistry(1);
    const t0 = Date.now();
    // RED at 60b821330: the wait is unbounded - start() never settles while the slot is held
    const first = await settleIn(startRemoteLogin(w.input({ heavySlot: sem.slot, slotWaitMs: WAIT }), reg), WAIT + 1_500);
    expect(first.settled).toBe(true);
    expect(first.settled && first.v).toEqual({ ok: false, code: 'REMOTE_LOGIN_BUSY' });
    expect(Date.now() - t0).toBeLessThan(WAIT + 1_500);
    expect(reg.open.size).toBe(0);                             // a retry is not refused ALREADY_OPEN
    expect(w.launch).not.toHaveBeenCalled();
    // retry: queued behind the timed-out waiter; the slot frees -> the late grant is handed straight back -> retry runs
    const retry = startRemoteLogin(w.input({ heavySlot: sem.slot, slotWaitMs: 5_000, loginSessionId: 'login-d5-retry' }), reg);
    await tick(10);
    busy.open();
    const r = await retry;
    expect(r.ok).toBe(true);
    expect(w.launch).toHaveBeenCalledTimes(1);
    expect(sem.active()).toBe(1);                              // held by the retry's lifetime only
    if (r.ok) await r.handle.close();
    await tick(10);
    expect(sem.active()).toBe(0);
    expect(reg.open.size).toBe(0);
  });

  it('a slot granted AFTER the timeout is released at once (never held for a sign-in that stopped waiting)', async () => {
    const sem = semaphore(1);
    const busy = gate();
    void sem.slot(() => busy.opened);
    const w = world();
    const r = await settleIn(startRemoteLogin(w.input({ heavySlot: sem.slot, slotWaitMs: WAIT }), createRemoteLoginRegistry(1)), WAIT + 1_500);
    expect(r.settled && r.v).toEqual({ ok: false, code: 'REMOTE_LOGIN_BUSY' });
    expect(sem.waiting()).toBe(1);                             // the timed-out request is still queued
    busy.open();                                               // ... and now gets the slot
    await tick(20);
    expect(sem.waiting()).toBe(0);
    expect(sem.active()).toBe(0);                              // handed straight back
    expect(w.launch).not.toHaveBeenCalled();
  });

  it('G N-7 RED-FIRST: a heavy-slot acquisition that REJECTS (queue/Redis down) fails CLOSED - no slot, no launch, BUSY, the registry free', async () => {
    const w = world();
    const reg = createRemoteLoginRegistry(1);
    const rejecting = jest.fn(async () => { throw new Error('slot store unavailable'); }) as unknown as <T>(fn: () => Promise<T>) => Promise<T>;
    const r = await settleIn(startRemoteLogin(w.input({ heavySlot: rejecting, slotWaitMs: WAIT }), reg), WAIT + 1_500);
    expect(rejecting).toHaveBeenCalledTimes(1);                // the scenario exists: the slot was asked for and refused
    expect(r.settled && r.v).toEqual({ ok: false, code: 'REMOTE_LOGIN_BUSY' });
    expect(w.launch).not.toHaveBeenCalled();
    expect(reg.open.size).toBe(0);
  });

  it('CONTROL G-4: a slot that is free -> the sign-in starts normally and holds the slot for its lifetime', async () => {
    const sem = semaphore(1);
    const w = world();
    const reg = createRemoteLoginRegistry(1);
    const r = await startRemoteLogin(w.input({ heavySlot: sem.slot, slotWaitMs: WAIT }), reg);
    expect(r.ok).toBe(true);
    await tick(WAIT * 2);                                      // past the wait bound: no effect once acquired
    expect(sem.active()).toBe(1);
    if (r.ok) await r.handle.close();
    await tick(10);
    expect(sem.active()).toBe(0);
  });
});

describe('B-2b (SN Agent C): a close DURING afterSave (the bind) - the end state wins, only this session\'s writes are undone', () => {
  it('BUG B-2b: close() lands while afterSave is awaited -> outcome closed; the hook undoes the bind + the sealed row; audited', async () => {
    const g = gate();
    const w = world();
    const audit = jest.fn();
    const undoAfterSave = jest.fn(async () => ({ ok: true as const }));
    w.afterSave.mockImplementation(async () => { g.reached(); await g.opened; return { ok: true as const }; });
    const r = await startRemoteLogin(w.input({ hooks: { audit, beforeSave: async () => ({ ok: true }), afterSave: w.afterSave, undoAfterSave } as never }), createRemoteLoginRegistry(1));
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    w.finish();
    await g.wasReached;                                        // the bind is in flight
    await r.handle.close();                                    // the user closes / the TTL fires during the bind
    expect(await r.handle.done).toEqual({ code: 'closed_by_user', memberId: null });
    g.open();                                                  // the bind completes after the session ended
    await tick(50);
    expect(undoAfterSave).toHaveBeenCalledTimes(1);
    expect(undoAfterSave).toHaveBeenCalledWith(M);
    expect(audit.mock.calls.map((c) => c[0])).toContainEqual({ action: 'revoked', code: 'ended_during_bind', memberId: M });
    expect(audit.mock.calls.map((c) => c[0])).not.toContainEqual(expect.objectContaining({ action: 'succeeded' }));
  });

  it('B-2b: the undo cannot be PROVEN -> audited revoke_not_proven', async () => {
    const g = gate();
    const w = world();
    const audit = jest.fn();
    const undoAfterSave = jest.fn(async () => ({ ok: false as const, code: 'revoke_not_proven' }));
    w.afterSave.mockImplementation(async () => { g.reached(); await g.opened; return { ok: true as const }; });
    const r = await startRemoteLogin(w.input({ hooks: { audit, beforeSave: async () => ({ ok: true }), afterSave: w.afterSave, undoAfterSave } as never }), createRemoteLoginRegistry(1));
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    w.finish();
    await g.wasReached;
    await r.handle.close();
    g.open();
    await tick(50);
    expect(audit.mock.calls.map((c) => c[0])).toContainEqual({ action: 'revoked', code: 'revoke_not_proven', memberId: M });
  });

  it('B-2b: without an undo hook the sealed row is still revoked (the B-2 path)', async () => {
    const g = gate();
    const w = world();
    w.afterSave.mockImplementation(async () => { g.reached(); await g.opened; return { ok: true as const }; });
    const r = await startRemoteLogin(w.input(), createRemoteLoginRegistry(1));
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    w.finish();
    await g.wasReached;
    await r.handle.close();
    g.open();
    await tick(50);
    expect(w.revoke).toHaveBeenCalledTimes(1);
    expect(w.revoke).toHaveBeenCalledWith(
      { organizationId: ORG, platform: 'linkedin', providerAccountId: M, purpose: 'salesnav_read' },
      { actorUserId: USER, source: 'salesnav_server_login:ended_during_bind' },
    );
  });

  it('CONTROL B-2b: no close -> the slow bind completes, saved, nothing undone', async () => {
    const g = gate();
    const w = world();
    const undoAfterSave = jest.fn(async () => ({ ok: true as const }));
    w.afterSave.mockImplementation(async () => { g.reached(); await g.opened; return { ok: true as const }; });
    const r = await startRemoteLogin(w.input({ hooks: { audit: async () => undefined, beforeSave: async () => ({ ok: true }), afterSave: w.afterSave, undoAfterSave } as never }), createRemoteLoginRegistry(1));
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    w.finish();
    await g.wasReached;
    g.open();
    expect(await r.handle.done).toEqual({ code: 'saved', memberId: M });
    expect(undoAfterSave).not.toHaveBeenCalled();
    expect(w.revoke).not.toHaveBeenCalled();
  });
});
