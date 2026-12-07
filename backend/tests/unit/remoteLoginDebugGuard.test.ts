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
