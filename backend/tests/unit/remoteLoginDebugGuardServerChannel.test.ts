/**
 * PL-251 bump hardening (CT 2026-12-11, defence in depth): `pw:server:channel` logs FULL Playwright channel messages
 * (SEND/RECV, in both 1.59.1 and 1.65.2, remote/playwrightConnection). The worker does not use the remote-server
 * connection today, but a DEBUG that turns it on must still be refused on the password-bearing remote-login path.
 * Pins: the namespace is guarded; every DEBUG form that the REAL debug bundle reads as enabling it is refused; and a
 * CONTROL that DEBUG values enabling only neighbouring namespaces (pw:server, pw:server:metadata) are not, so the test
 * discriminates.
 */
import { debugEnablesPlaywrightLogging, PLAYWRIGHT_LOGGING_NAMESPACES } from '../../workers/remoteLoginWiring';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { debug } = require('playwright-core/lib/utilsBundle');

const enablesServerChannel = (v: string): boolean => {
  const saved = debug.disable();
  try { debug.enable(v); return debug.enabled('pw:server:channel') === true; } finally { debug.enable(saved); }
};

describe('DEBUG guard: pw:server:channel (full channel messages) is a guarded namespace', () => {
  it('PLAYWRIGHT_LOGGING_NAMESPACES = protocol, channel, api AND server:channel', () => {
    expect([...PLAYWRIGHT_LOGGING_NAMESPACES].sort()).toEqual(['pw:api', 'pw:channel', 'pw:protocol', 'pw:server:channel']);
  });

  // G (pw165) F1: whitespace forms too - surrounding spaces, and a tab separator
  const ENABLING = ['pw:server:channel', 'pw:server:*', 'pw:server*', 'pw:server:chan*', 'pw:*:channel', 'x,pw:server:channel', 'pw:server:channel,-pw:api',
    '  pw:server:channel  ', 'x\tpw:server:channel'];
  it('every DEBUG the REAL bundle reads as enabling pw:server:channel is refused', () => {
    for (const v of ENABLING) {
      expect([v, enablesServerChannel(v)]).toEqual([v, true]);   // the scenario exists in the installed bundle
      expect([v, debugEnablesPlaywrightLogging(v)]).toEqual([v, true]);
    }
  });

  it('CONTROL: neighbours that do NOT enable it (and nothing else guarded) are not refused', () => {
    // G (pw165) F1: a wildcard with the channel SKIPPED enables only unguarded server namespaces
    for (const v of ['pw:server', 'pw:server:metadata', 'pw:browser', 'pw:server:channel-x', '-pw:server:channel', 'pw:server:*,-pw:server:channel']) {
      expect([v, enablesServerChannel(v)]).toEqual([v, false]);
      expect([v, debugEnablesPlaywrightLogging(v)]).toEqual([v, false]);
    }
  });
});
