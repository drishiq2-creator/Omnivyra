/**
 * C5: the server-browser sign-in (browserSecurity/remoteLoginSession). No real browser, no network, no LinkedIn: the
 * secureBrowserDouble (CDP screencast / input / storageState answered by the double) and a local egress proxy.
 * Every refusal is paired with a control.
 */
import {
  cdpCallFor, createRemoteLoginRegistry, startRemoteLogin, stillSigningIn, validateLoginInput, type StartRemoteLoginInput,
} from '../../services/browserSecurity/remoteLoginSession';
import { LINKEDIN_LOGIN_START_URL, SALESNAV_IDENTITY_PAGE } from '../../services/browserSecurity/navigationPolicy';
import { secureBrowserDouble } from '../helpers/secureBrowserDouble';

const ORG = '00000000-0000-0000-0000-0000000000c5';
const USER = 'user-c5';
const M = 'ACoAAAc5remoteLogin01';
const URN = `urn:li:fsd_profile:${M}`;
const SECRET_PW = 'SYNTHETIC-PASSWORD-DO-NOT-LOG-77';
const SECRET_COOKIE = 'SYNTHETIC-LI-AT-DO-NOT-LOG-55';
const FRAME = 'SYNTHETICJPEGFRAMEBYTES';
const meCode = (u: string) => `<code style="display:none">${JSON.stringify({ data: { $type: 'com.linkedin.voyager.common.Me', dashEntityUrn: u, plainId: 1 }, included: [] })}</code>`;

function world(opts: { identityHtml?: string } = {}) {
  let url = 'about:blank';
  const page = {
    url: () => url,
    goto: jest.fn(async (u: string) => { url = u; }),
    content: async () => (url === SALESNAV_IDENTITY_PAGE ? (opts.identityHtml ?? `<html><body>${meCode(URN)}</body></html>`) : '<html></html>'),
  };
  const contexts: unknown[] = [];
  const d = secureBrowserDouble(page, {
    onNewContext: (o) => contexts.push(o),
    storageState: () => ({ cookies: [{ name: 'li_at', value: SECRET_COOKIE, domain: '.linkedin.com', path: '/' }], origins: [] }),
    cdpMethods: {
      'Page.startScreencast': () => ({}), 'Page.stopScreencast': () => ({}), 'Page.screencastFrameAck': () => ({}),
      'Input.dispatchMouseEvent': () => ({}), 'Input.dispatchKeyEvent': () => ({}), 'Input.insertText': () => ({}),
    },
  });
  const launch = jest.fn(async () => d.browser as never);
  const save = jest.fn(async () => ({ keyId: '0123abcd' }));
  const frames: unknown[] = [];
  const states: Array<[string, string | undefined]> = [];
  const audit = jest.fn();
  const input = (over: Partial<StartRemoteLoginInput> = {}): StartRemoteLoginInput => ({
    organizationId: ORG, userId: USER, loginSessionId: 'login-1',
    onFrame: (f) => frames.push(f), onState: (s, c) => states.push([s, c]),
    hooks: { audit, beforeSave: async () => ({ ok: true }), afterSave: jest.fn(async () => undefined) },
    pollMs: 5, deps: { launch: launch as never, save: save as never }, ...over,
  });
  return { d, page, launch, save, frames, states, audit, contexts, input, finish: () => { url = 'https://www.linkedin.com/feed/'; } };
}

let spies: jest.SpyInstance[] = [];
const logged = () => spies.flatMap((s) => s.mock.calls).map((a) => a.map((x: unknown) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')).join('\n');
beforeEach(() => { spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined)); });
afterEach(() => spies.forEach((s) => s.mockRestore()));

describe('C5: the sign-in session', () => {
  it('SUCCESS: fresh context, login page, screencast -> the user signs in -> server-byte member -> sealed salesnav_read session', async () => {
    const w = world();
    const reg = createRemoteLoginRegistry(1);
    const r = await startRemoteLogin(w.input(), reg);
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    expect(w.page.goto).toHaveBeenCalledWith(LINKEDIN_LOGIN_START_URL, expect.anything());
    expect(w.contexts).toHaveLength(1);
    expect(w.contexts[0]).not.toHaveProperty('storageState');                 // never a restored session
    expect(w.d.cdpCalls.map((c) => c.method)).toContain('Page.startScreencast');
    w.d.emitCdp('Page.screencastFrame', { data: FRAME, sessionId: 1, metadata: { deviceWidth: 1280, deviceHeight: 800 } });
    expect(w.frames).toEqual([{ data: FRAME, width: 1280, height: 800 }]);
    expect(await r.handle.input({ t: 'text', text: SECRET_PW })).toBe('accepted');
    w.finish();
    const out = await r.handle.done;
    expect(out).toEqual({ code: 'saved', memberId: M });
    expect(w.save).toHaveBeenCalledWith(
      { organizationId: ORG, platform: 'linkedin', providerAccountId: M, purpose: 'salesnav_read' },
      expect.objectContaining({ cookies: expect.any(Array) }), expect.anything(), { actorUserId: USER, source: 'salesnav_server_login' },
    );
    expect(w.audit.mock.calls.map((c) => c[0].action)).toEqual(['started', 'succeeded']);
    expect(reg.open.size).toBe(0);                                             // slot freed
    expect(logged()).not.toContain(SECRET_PW);
    expect(logged()).not.toContain(SECRET_COOKIE);
    expect(logged()).not.toContain(FRAME);
    expect(JSON.stringify(w.audit.mock.calls)).not.toContain(SECRET_COOKIE);
  });

  it('identity UNREADABLE on the Sales Navigator page -> nothing saved (control: the success case above saves)', async () => {
    const w = world({ identityHtml: '<html><body>no identity here</body></html>' });
    const r = await startRemoteLogin(w.input(), createRemoteLoginRegistry(1));
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    w.finish();
    expect(await r.handle.done).toEqual({ code: 'identity_unreadable', memberId: null });
    expect(w.save).not.toHaveBeenCalled();
    expect(w.audit.mock.calls.map((c) => c[0])).toContainEqual({ action: 'failed', code: 'identity_unreadable', memberId: null });
  });

  it('still on a sign-in / checkpoint page -> no verification, nothing saved, TTL closes it', async () => {
    const w = world();
    const r = await startRemoteLogin(w.input({ ttlMs: 60 }), createRemoteLoginRegistry(1));
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    expect(await r.handle.done).toEqual({ code: 'ttl_expired', memberId: null });
    expect(w.page.goto).not.toHaveBeenCalledWith(SALESNAV_IDENTITY_PAGE, expect.anything());
    expect(w.save).not.toHaveBeenCalled();
    expect(w.d.cdpCalls.map((c) => c.method)).toContain('Page.stopScreencast');
  });

  it('idle (no input) -> idle_timeout; nothing saved', async () => {
    const w = world();
    const r = await startRemoteLogin(w.input({ idleMs: 20 }), createRemoteLoginRegistry(1));
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    expect(await r.handle.done).toMatchObject({ code: 'idle_timeout' });
    expect(w.save).not.toHaveBeenCalled();
  });

  it('a binding refusal (C7 beforeSave) -> nothing saved', async () => {
    const w = world();
    const r = await startRemoteLogin(w.input({ hooks: { beforeSave: async () => ({ ok: false, code: 'member_mismatch' }) } }), createRemoteLoginRegistry(1));
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    w.finish();
    expect(await r.handle.done).toEqual({ code: 'binding_refused', memberId: M, detail: 'member_mismatch' });
    expect(w.save).not.toHaveBeenCalled();
  });

  it('ONE session per user: a second start is refused before any launch; control: another user may start (capacity 2)', async () => {
    const w = world();
    const reg = createRemoteLoginRegistry(2);
    const a = await startRemoteLogin(w.input(), reg);
    expect(a.ok).toBe(true);
    expect(await startRemoteLogin(w.input({ loginSessionId: 'login-2' }), reg)).toEqual({ ok: false, code: 'REMOTE_LOGIN_ALREADY_OPEN' });
    expect(w.launch).toHaveBeenCalledTimes(1);
    const w2 = world();
    const b = await startRemoteLogin(w2.input({ userId: 'user-other', loginSessionId: 'login-3' }), reg);
    expect(b.ok).toBe(true);
    expect(await startRemoteLogin(world().input({ userId: 'user-third', loginSessionId: 'login-4' }), reg)).toEqual({ ok: false, code: 'REMOTE_LOGIN_CAPACITY' });
    if (a.ok) await a.handle.close();
    if (b.ok) await b.handle.close();
    expect(reg.open.size).toBe(0);
  });

  it('close() (user / revoke) ends it, nothing saved, later input is refused as closed', async () => {
    const w = world();
    const r = await startRemoteLogin(w.input(), createRemoteLoginRegistry(1));
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    await r.handle.close('revoked');
    expect(await r.handle.done).toEqual({ code: 'revoked', memberId: null });
    expect(w.audit.mock.calls.map((c) => c[0])).toContainEqual({ action: 'revoked', code: 'revoked', memberId: null });   // C8
    expect(await r.handle.input({ t: 'text', text: 'x' })).toBe('closed');
    expect(w.save).not.toHaveBeenCalled();
  });
});

describe('C5: the input whitelist (only mouse, wheel, named keys, insertText)', () => {
  it.each([
    [{ t: 'navigate', url: 'https://evil.example' }],
    [{ t: 'eval', code: 'location.href="x"' }],
    [{ method: 'Page.navigate', params: { url: 'https://evil.example' } }],
    [{ t: 'cdp', method: 'Runtime.evaluate' }],
    [{ t: 'key', type: 'keyDown', key: 'l', modifiers: 2 }],                    // Ctrl+L
    [{ t: 'key', type: 'keyDown', key: 'F5', modifiers: 0 }],
    [{ t: 'key', type: 'keyDown', key: 'Enter', modifiers: 4 }],                // Meta+Enter
    [{ t: 'text', text: 'line\nbreak' }],
    [{ t: 'text', text: 'x'.repeat(257) }],
    [{ t: 'text', text: '' }],
    [{ t: 'mouse', type: 'mousePressed', x: 5000, y: 1, button: 'left', clickCount: 1 }],
    [{ t: 'mouse', type: 'mousePressed', x: 1, y: 1, button: 'middle', clickCount: 1 }],
    [{ t: 'mouse', type: 'mousePressed', x: 1, y: 1, button: 'left', clickCount: 1, url: 'x' }],   // extra field
    [null], ['text'], [[1, 2]],
  ])('refused: %j', (m) => {
    expect(validateLoginInput(m)).toBeNull();
  });
  it('CONTROL: accepted messages map only to Input.* CDP methods', () => {
    const ok = [
      { t: 'mouse', type: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 1 },
      { t: 'wheel', x: 10, y: 20, deltaX: 0, deltaY: 120 },
      { t: 'key', type: 'keyDown', key: 'Enter', modifiers: 0 },
      { t: 'key', type: 'keyUp', key: 'Tab', modifiers: 8 },
      { t: 'text', text: 'abc 123 @.' },
    ];
    for (const m of ok) {
      const v = validateLoginInput(m);
      expect(v).not.toBeNull();
      expect(cdpCallFor(v!).method).toMatch(/^Input\.(dispatchMouseEvent|dispatchKeyEvent|insertText)$/);
    }
  });
  it('a refused message never reaches the browser; an accepted one does', async () => {
    const w = world();
    const r = await startRemoteLogin(w.input(), createRemoteLoginRegistry(1));
    if (!r.ok) throw new Error(String((r as { code?: unknown }).code));
    const before = w.d.cdpCalls.length;
    expect(await r.handle.input({ method: 'Page.navigate', params: { url: 'https://evil.example' } })).toBe('refused');
    expect(w.d.cdpCalls.length).toBe(before);
    expect(await r.handle.input({ t: 'key', type: 'keyDown', key: 'Enter', modifiers: 0 })).toBe('accepted');
    expect(w.d.cdpCalls.at(-1)?.method).toBe('Input.dispatchKeyEvent');
    await r.handle.close();
  });
});

describe('C5: the session verifies the identity only once the sign-in flow is left', () => {
  it.each([
    ['about:blank', true], ['https://www.linkedin.com/login', true], ['https://www.linkedin.com/uas/login-submit', true],
    ['https://www.linkedin.com/checkpoint/challenge/AgF1', true], ['https://www.linkedin.com/checkpoint/lg/login-submit', true],
    ['https://client-api.arkoselabs.com/fc/gc/', true],
    ['https://www.linkedin.com/feed/', false], ['https://www.linkedin.com/feed', false],
  ])('%s -> still signing in: %p', (u, want) => {
    expect(stillSigningIn(u)).toBe(want);
  });
});
