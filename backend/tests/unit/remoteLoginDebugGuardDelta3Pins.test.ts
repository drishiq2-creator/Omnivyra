/**
 * PERMANENT pins adopted from the G-SEC delta-3 review of 9df71975a (gsec-9df71975a-zzGSecDelta3Probes.test.ts, sha
 * 49e2bad5...; assertions unchanged except that the jest wall-clock CONTROL "a 100 kB plain value is fast" (N3) was
 * DROPPED as flaky). The guard is compared with Playwright's own bundled debug (playwright-core/lib/utilsBundle):
 * under-refusal = regression. The remaining timing pin passes deterministically: the guard refuses that value by its
 * wildcard bound before any regex is compiled (remoteLoginDebugGuard.test.ts counts the compiles).
 */
import { debugEnablesPlaywrightLogging, PLAYWRIGHT_LOGGING_NAMESPACES, revokeRequestedSince } from '../../workers/remoteLoginWiring';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { debug } = require('playwright-core/lib/utilsBundle');
afterAll(() => debug.enable(''));

const star = '*'; const colon = ':';
const VARIANTS: string[] = [
  // escape styles (all contain a backslash -> belt-and-braces refuse)
  'pw\\x3aprotocol', 'pw:\\x2a', '\\x2a', 'pw:prot\\u006fcol', 'pw\\:protocol',
  // unicode look-alikes for '*' and ':' (literal in both)
  'pw:＊', 'pw：protocol', 'pw∶protocol', 'pw:∗', '⁎',
  // unicode whitespace / line separators as separators
  'foo pw:protocol', 'foo pw:*', 'foo　pw:api', 'foo﻿pw:protocol', 'foo​pw:protocol',
  // exclusions only
  '-pw:protocol', '-pw:*', '-*', '-pw:protocol,-pw:api', '--pw:protocol',
  // other non-metacharacters the guard does not treat as special
  'pw:protocol/', 'pw:protocol!', '`pw:protocol`', '"pw:protocol"', "'pw:*'", 'pw=protocol', 'pw:protocol;',
  // star / colon combos
  `pw${colon}${star}`, `${star}${colon}protocol`, `${star}protocol`, `pw${star}api`, `${star}${star}`, `p${star}l`, `${star}w${star}`,
];

describe('R1: the CURRENT guard vs the REAL Playwright debug module', () => {
  it.each(VARIANTS)('DEBUG=%j', (v) => {
    let logs: boolean | 'throws';
    try { debug.enable(v); logs = PLAYWRIGHT_LOGGING_NAMESPACES.some((n) => debug.enabled(n)); } catch { logs = 'throws'; }
    const refuses = debugEnablesPlaywrightLogging(v);
    expect({ v, logs, underRefused: (logs === true || logs === 'throws') && !refuses }).toEqual({ v, logs, underRefused: false });
  });
});

describe('R2: the guard\'s own cost on long / pathological DEBUG values (no length cap)', () => {
  const time = (v: string) => { const t = Date.now(); debugEnablesPlaywrightLogging(v); return Date.now() - t; };
  it('PROBE: many lazy stars against the short targets stay bounded (< 2 s)', () => {
    const v = ('*o').repeat(14) + '*X';      // no metacharacter, so it reaches the compiled-regex path
    expect(time(v)).toBeLessThan(2_000);
  });
});

describe('R3: the legitimate-null company path is scoped by organization in metadata', () => {
  const P = (org: string): any => ({ organization_id: org, user_id: 'user-g', login_session_id: 'l', issued_at: Date.now(), expires_at: Date.now() + 60_000 });
  /** no companies row (read OK, empty); one null-company revoke row for org A */
  const db = (name: string) => {
    const q: any = {}; const f: any[] = [];
    for (const m of ['select', 'gte', 'order', 'limit']) q[m] = () => q;
    q.eq = (c: string, v: unknown) => { f.push(['eq', c, v]); return q; };
    q.is = (c: string, v: unknown) => { f.push(['is', c, v]); return q; };
    q.then = (res: any) => {
      if (name === 'companies') return res({ data: [], error: null, status: 200 });
      const nullBucket = f.some((x) => x[0] === 'is' && x[1] === 'company_id' && x[2] === null);
      return res({ data: nullBucket ? [{ metadata: { organization_id: 'org-A' } }] : [], error: null, status: 200 });
    };
    return q;
  };
  it('org A (the signalled org) sees the revoke', async () => { expect(await revokeRequestedSince(P('org-A'), db)).toBe(true); });
  it('org B (same user, also not a companies row) does NOT', async () => { expect(await revokeRequestedSince(P('org-B'), db)).toBe(false); });
});
