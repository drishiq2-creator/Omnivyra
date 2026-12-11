/**
 * PR #515 CI (SEC91-W2E adoption pin): the remote-login gateway's per-IP key now comes from the shared resolver
 * lib/security/clientIp (getTrustedClientIp) with an EXPLICIT trust decision, instead of reading X-Forwarded-For itself.
 *
 * Designed before the run. The worker's trust model is kept:
 *   - SALESNAV_REMOTE_LOGIN_TRUST_PROXY exactly 'true' trusts ONE hop: the LAST X-Forwarded-For entry;
 *   - anything else: the socket peer, whatever the forwarding headers say;
 *   - the worker's switch is the ONLY trust source: VERCEL and TRUSTED_PROXY_HOPS in the process env change nothing.
 * One deliberate tightening: a last hop that is not an IP falls back to the socket peer (it was used verbatim before).
 * The helper's own option is pinned too, and its default path (no option) stays the platform rule.
 */
import fs from 'fs';
import path from 'path';
import { clientAddress, REMOTE_LOGIN_TRUST_PROXY_ENV } from '../../workers/remoteLoginGateway';
import { getTrustedClientIp } from '../../../lib/security/clientIp';

const PEER = '203.0.113.7';
/** remoteAddress null = no socket at all (an explicit undefined would hit the default). */
const req = (headers: Record<string, string | string[] | undefined>, remoteAddress: string | null = PEER) =>
  ({ headers, socket: remoteAddress === null ? undefined : { remoteAddress } }) as never;
const ON = { [REMOTE_LOGIN_TRUST_PROXY_ENV]: 'true' };
/** Any quoted x-forwarded-for literal: a bracket read AND a headers.get(...) read (G NB4). Prose comments are not quoted. */
const XFF_LITERAL = /['"`]x-forwarded-for['"`]/i;

describe('remote-login clientAddress through the shared resolver', () => {
  const saved = { VERCEL: process.env.VERCEL, HOPS: process.env.TRUSTED_PROXY_HOPS };
  afterEach(() => {
    if (saved.VERCEL === undefined) delete process.env.VERCEL; else process.env.VERCEL = saved.VERCEL;
    if (saved.HOPS === undefined) delete process.env.TRUSTED_PROXY_HOPS; else process.env.TRUSTED_PROXY_HOPS = saved.HOPS;
  });

  it('switch off: the socket peer, never a forwarding header', () => {
    expect(clientAddress(req({ 'x-forwarded-for': '9.9.9.9' }), {})).toBe(PEER);
    expect(clientAddress(req({ 'x-forwarded-for': '9.9.9.9' }), { [REMOTE_LOGIN_TRUST_PROXY_ENV]: 'TRUE' })).toBe(PEER);
    expect(clientAddress(req({ 'x-forwarded-for': '9.9.9.9' }), { [REMOTE_LOGIN_TRUST_PROXY_ENV]: '1' })).toBe(PEER);
  });

  it('switch on: the LAST hop (the one the trusted proxy appended), never a client-set left entry', () => {
    expect(clientAddress(req({ 'x-forwarded-for': '6.6.6.6, 198.51.100.4' }), ON)).toBe('198.51.100.4');
    expect(clientAddress(req({ 'x-forwarded-for': '198.51.100.9' }), ON)).toBe('198.51.100.9');
  });

  it('an XFF given as an array: the FIRST element is used (Node joins duplicate XFF headers into one string)', () => {
    expect(clientAddress(req({ 'x-forwarded-for': ['6.6.6.6, 198.51.100.4', '198.51.100.99'] }), ON)).toBe('198.51.100.4');
    expect(clientAddress(req({ 'x-forwarded-for': ['198.51.100.4'] }), {})).toBe(PEER);
  });

  it('switch on, no header or a last hop that is not an IP: the socket peer', () => {
    expect(clientAddress(req({}), ON)).toBe(PEER);
    expect(clientAddress(req({ 'x-forwarded-for': '6.6.6.6, not-an-ip' }), ON)).toBe(PEER);
  });

  it('the process-wide platform settings never widen the worker trust (VERCEL, TRUSTED_PROXY_HOPS)', () => {
    process.env.VERCEL = '1';
    process.env.TRUSTED_PROXY_HOPS = '2';
    const h = { 'x-real-ip': '9.9.9.9', 'x-vercel-forwarded-for': '9.9.9.8', 'x-forwarded-for': '6.6.6.6, 198.51.100.4' };
    expect(clientAddress(req(h), {})).toBe(PEER);
    expect(clientAddress(req(h), ON)).toBe('198.51.100.4');
  });

  it('the socket peer is normalised; no address at all is "unknown"', () => {
    expect(clientAddress(req({}, '::ffff:203.0.113.8'), {})).toBe('203.0.113.8');
    expect(clientAddress(req({}, null), {})).toBe('unknown');
  });

  it('source: the gateway uses the shared resolver and reads no forwarding header itself', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../workers/remoteLoginGateway.ts'), 'utf8');
    expect(src).toMatch(/import \{ getTrustedClientIp \} from '\.\.\/\.\.\/lib\/security\/clientIp';/);
    expect(src).toMatch(/getTrustedClientIp\(req, \{ trustedProxyHops: trusted \? 1 : 0 \}\)/);
    expect(src).not.toMatch(XFF_LITERAL);
  });

  it('control: the source-pin pattern catches both read styles (bracket and headers.get)', () => {
    expect(`const v = req.headers['x-forwarded-for'];`).toMatch(XFF_LITERAL);
    expect(`const v = req.headers.get("X-Forwarded-For");`).toMatch(XFF_LITERAL);
    expect('const v = req.headers[`x-forwarded-for`];').toMatch(XFF_LITERAL);
    expect('// the last X-Forwarded-For entry (prose)').not.toMatch(XFF_LITERAL);
  });
});

describe('getTrustedClientIp explicit trustedProxyHops option', () => {
  const saved = { VERCEL: process.env.VERCEL, HOPS: process.env.TRUSTED_PROXY_HOPS };
  afterEach(() => {
    if (saved.VERCEL === undefined) delete process.env.VERCEL; else process.env.VERCEL = saved.VERCEL;
    if (saved.HOPS === undefined) delete process.env.TRUSTED_PROXY_HOPS; else process.env.TRUSTED_PROXY_HOPS = saved.HOPS;
  });
  const h = { 'x-real-ip': '9.9.9.9', 'x-forwarded-for': '6.6.6.6, 198.51.100.3, 198.51.100.4' };

  it('0 = the socket peer only, even on Vercel', () => {
    process.env.VERCEL = '1';
    expect(getTrustedClientIp(req(h), { trustedProxyHops: 0 })).toBe(PEER);
  });
  it('n = the n-th entry from the right, the env ignored', () => {
    process.env.VERCEL = '1';
    process.env.TRUSTED_PROXY_HOPS = '3';
    expect(getTrustedClientIp(req(h), { trustedProxyHops: 1 })).toBe('198.51.100.4');
    expect(getTrustedClientIp(req(h), { trustedProxyHops: 2 })).toBe('198.51.100.3');
  });
  /** 20 hops: 10.0.0.1 (leftmost) .. 10.0.0.20 (rightmost), so every hop count up to 20 points at a real IP (G NB1). */
  const LONG = { 'x-forwarded-for': Array.from({ length: 20 }, (_, i) => `10.0.0.${i + 1}`).join(', ') };
  it('upper bound: 15 hops is trusted, 16 is refused (socket peer) even though entry 16 is a valid IP', () => {
    expect(getTrustedClientIp(req(LONG), { trustedProxyHops: 15 })).toBe('10.0.0.6');
    expect(getTrustedClientIp(req(LONG), { trustedProxyHops: 16 })).toBe(PEER);
  });
  it('a non-integer hop count trusts nothing: the runtime string "1" and 1.5', () => {
    expect(getTrustedClientIp(req(LONG), { trustedProxyHops: '1' as unknown as number })).toBe(PEER);
    expect(getTrustedClientIp(req(LONG), { trustedProxyHops: 1.5 })).toBe(PEER);
  });
  it('a negative or NaN hop count trusts nothing', () => {
    for (const n of [-1, Number.NaN]) expect(getTrustedClientIp(req(LONG), { trustedProxyHops: n })).toBe(PEER);
  });
  it('more hops than entries: the socket peer (2 hops, 1 entry)', () => {
    expect(getTrustedClientIp(req({ 'x-forwarded-for': '198.51.100.4' }), { trustedProxyHops: 2 })).toBe(PEER);
  });
  it('an XFF array: its first element is the list', () => {
    expect(getTrustedClientIp(req({ 'x-forwarded-for': ['6.6.6.6, 198.51.100.4', '198.51.100.99'] }), { trustedProxyHops: 1 }))
      .toBe('198.51.100.4');
  });
  it('control: without the option the platform rule is unchanged (Vercel trusts x-real-ip)', () => {
    process.env.VERCEL = '1';
    expect(getTrustedClientIp(req(h))).toBe('9.9.9.9');
    delete process.env.VERCEL;
    delete process.env.TRUSTED_PROXY_HOPS;
    expect(getTrustedClientIp(req(h))).toBe(PEER);
  });
});
