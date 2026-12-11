/**
 * G-SEC S1 (review of fe68a5f8b): the worker must never mount the sign-in WebSocket when DEBUG would make Playwright
 * log CDP traffic (Input.insertText carries the password). The guard is compared against Playwright's OWN bundled debug
 * module (playwright-core/lib/utilsBundle - the code that actually turns logging on), for every case of the G-SEC
 * comparison script gsec-fe68a5f8b-debugprobe.js plus more. The guard may over-refuse; it must never under-refuse.
 */
import { debugEnablesPlaywrightLogging, mountRemoteLoginGateway, PLAYWRIGHT_LOGGING_NAMESPACES } from '../../workers/remoteLoginWiring';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { debug } = require('playwright-core/lib/utilsBundle');

const VARIANTS = [
  // the G-SEC comparison script's cases
  'express:*', 'pw:protocol', 'pw*', 'pw:proto*', 'p*', 'foo *', '-pw:protocol,*', '*,-pw:*', 'PW:*',
  'foo\tpw:protocol', 'foo\npw:*', '   ', '', 'pw:*,-pw:api', 'pw:*,-pw:protocol',
  'pw.protocol', 'pw:.+', '.+', 'pw:(protocol)', 'pw:[p]rotocol', 'x|pw:protocol', 'pw:protocol|x', 'pw:proto.ol', '.*',
  // more: other metacharacters, anchors, classes, a non-compiling pattern, channel / api, exclusions
  'pw:proto[a-z]ol', 'pw:protoco\\w', '(pw:protocol)', 'pw:protocol$', '^pw:protocol', 'pw:(', 'pw:[', 'pw:chan*',
  'pw:api', '*,-pw:protocol', 'pw:*,-pw:*', 'foo,bar', 'pw', 'pw:', 'pw:browser', 'pw:browser*',
];

afterAll(() => debug.enable(''));

describe('S1: the guard never under-refuses against the REAL Playwright debug module', () => {
  it.each(VARIANTS)('DEBUG=%j', (v) => {
    let logs: boolean | 'throws';
    try { debug.enable(v); logs = PLAYWRIGHT_LOGGING_NAMESPACES.some((n) => debug.enabled(n)); } catch { logs = 'throws'; }
    const refuses = debugEnablesPlaywrightLogging(v);
    if (logs === true || logs === 'throws') expect(refuses).toBe(true);           // never mounted while logging is on
  });
  it('the cases G-SEC found under-refused at fe68a5f8b now refuse', () => {
    for (const v of ['pw.protocol', 'pw:.+', '.+', 'pw:(protocol)', 'pw:[p]rotocol', 'x|pw:protocol', 'pw:protocol|x', 'pw:proto.ol', '.*']) {
      expect([v, debugEnablesPlaywrightLogging(v)]).toEqual([v, true]);
    }
  });
  it('CONTROL: unrelated or empty DEBUG does not refuse (the endpoint can mount)', () => {
    for (const v of ['', '   ', 'express:*', 'foo,bar', 'pw:browser', 'PW:*']) expect([v, debugEnablesPlaywrightLogging(v)]).toEqual([v, false]);
    const ON = { SALESNAV_REMOTE_LOGIN_WS_ENABLED: 'true', OMNIVYRA_BROWSER_RUNTIME: 'worker' };
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(mountRemoteLoginGateway({ on: jest.fn() } as never, undefined, { ...ON, DEBUG: 'express:*' })).not.toBeNull();
    expect(mountRemoteLoginGateway({ on: jest.fn() } as never, undefined, { ...ON, DEBUG: 'pw:proto.ol' })).toBeNull();
  });
});

describe('G-SEC N1 (review of 9df71975a): the guard\'s own work is bounded (deterministic: counts regex compiles)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const W = require('../../workers/remoteLoginWiring');
  const run = (v: string) => { const stats = { compiled: 0 }; const refuses = W.debugEnablesPlaywrightLogging(v, stats); return { refuses, compiled: stats.compiled }; };
  it('a DEBUG longer than the cap is refused with NO regex compiled; CONTROL: at the cap it is evaluated', () => {
    expect(run('a'.repeat(W.DEBUG_GUARD_MAX_LENGTH + 1))).toEqual({ refuses: true, compiled: 0 });
    expect(run('a'.repeat(W.DEBUG_GUARD_MAX_LENGTH))).toEqual({ refuses: false, compiled: 1 });
  });
  it('many lazy wildcards in one pattern are refused before compiling; CONTROL: up to the bound they are compiled and judged exactly', () => {
    expect(run(('*o').repeat(14) + '*X')).toEqual({ refuses: true, compiled: 0 });
    expect(run(('*o').repeat(W.DEBUG_GUARD_MAX_WILDCARDS_PER_PATTERN - 1) + '*X')).toEqual({ refuses: false, compiled: 1 });
  });
  it('runs of "*" collapse (identical meaning): 40 stars = "*" (refuses, one compile); "pw***:pro**" = "pw*:pro*"', () => {
    expect(run('*'.repeat(40))).toEqual({ refuses: true, compiled: 1 });
    expect(run('pw***:pro**')).toEqual(run('pw*:pro*'));
    for (const v of ['*'.repeat(40), 'pw***:pro**', 'express***:*']) {
      debug.enable(v);
      const logs = PLAYWRIGHT_LOGGING_NAMESPACES.some((n: string) => debug.enabled(n));
      if (logs) expect(debugEnablesPlaywrightLogging(v)).toBe(true);
    }
  });
});

describe('G-SEC N2 (review of 9df71975a): the null-company revoke read filters the org in SQL, before limit(50)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { revokeRequestedSince } = require('../../workers/remoteLoginWiring');
  it('60 other-org rows plus the real one in the null-company bucket -> the real one is still found; CONTROL: without it -> false', async () => {
    const rows = (withReal: boolean) => [
      ...Array.from({ length: 60 }, (_, i) => ({ metadata: { organization_id: `org-other-${i}` } })),
      ...(withReal ? [{ metadata: { organization_id: 'org-real' } }] : []),
    ];
    const db = (withReal: boolean) => (name: string) => {
      const f: Array<[string, string, unknown]> = []; let lim = Infinity;
      const q: any = {};
      for (const m of ['select', 'gte', 'order']) q[m] = () => q;
      q.eq = (c: string, v: unknown) => { f.push(['eq', c, v]); return q; };
      q.is = (c: string, v: unknown) => { f.push(['is', c, v]); return q; };
      q.limit = (n: number) => { lim = n; return q; };
      q.then = (res: any) => {
        if (name === 'companies') return res({ data: [], error: null });                      // read OK, not a companies row
        const org = f.find((x) => x[1] === 'metadata->>organization_id')?.[2];
        const data = rows(withReal).filter((r) => org === undefined || r.metadata.organization_id === org).slice(0, lim);
        return res({ data, error: null });
      };
      return q;
    };
    const p = { organization_id: 'org-real', user_id: 'user-x', login_session_id: 'l', issued_at: Date.now() };
    expect(await revokeRequestedSince(p, db(true))).toBe(true);
    expect(await revokeRequestedSince(p, db(false))).toBe(false);
  });
});
