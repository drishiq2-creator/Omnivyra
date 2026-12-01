/**
 * Agent E - the egress allow-list proxy (backend/services/browserSecurity/egressProxy.ts; RESULT-REPORTING.md 3.1).
 * Real sockets on 127.0.0.1 only; no browser, no DNS (the resolver is injected), no external host.
 *
 * The "internal service" is a local TCP listener; every refusal asserts it received ZERO connections, and the CONTROL
 * (an allowed host whose checked address is that listener, with the address rule relaxed for that one address in
 * this test only) proves the same listener IS reachable through the proxy - so a refusal cannot pass by accident.
 */
import net from 'net';
import { isBlockedEgressAddress, splitConnectTarget, startEgressProxy, type EgressProxyHandle } from '../../services/browserSecurity/egressProxy';
import { PassThrough } from 'stream';
import { isBlockedIp } from '../../../lib/security/ssrfGuard';

function listener(): Promise<{ port: number; connections: () => number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    let n = 0;
    const sockets = new Set<net.Socket>();
    const srv = net.createServer((s) => { n += 1; sockets.add(s); s.on('data', (d) => s.write(d)); s.on('error', () => undefined); });
    srv.listen(0, '127.0.0.1', () => resolve({
      port: (srv.address() as net.AddressInfo).port,
      connections: () => n,
      close: () => new Promise((r) => { for (const s of sockets) s.destroy(); srv.close(() => r()); }),
    }));
  });
}

/** Send a CONNECT through the proxy and return the status line (and the socket for the control). */
function connectVia(proxy: EgressProxyHandle, target: string): Promise<{ status: string; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxy.port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let buf = '';
    s.on('data', (d) => {
      buf += d.toString('latin1');
      if (buf.includes('\r\n\r\n')) { s.removeAllListeners('data'); resolve({ status: buf.split('\r\n')[0], socket: s }); }
    });
    s.on('error', reject);
    setTimeout(() => reject(new Error('timeout')), 5_000);
  });
}

describe('egress proxy', () => {
  let internal: Awaited<ReturnType<typeof listener>>;
  let proxies: EgressProxyHandle[] = [];
  const start = async (o: Parameters<typeof startEgressProxy>[0]) => { const p = await startEgressProxy(o); proxies.push(p); return p; };
  beforeEach(async () => { internal = await listener(); });
  afterEach(async () => {
    for (const p of proxies) await p.close();
    proxies = [];
    await internal.close();
  });

  const allowLinkedin = (h: string) => h === 'www.linkedin.com';

  it('CONTROL: an allowed host whose checked address is the listener IS tunnelled (the listener is reachable)', async () => {
    let connected = '';
    const p = await start({
      allowHost: allowLinkedin, lookup: async () => ['127.0.0.1'],
      // this test only: treat the one listener address as public so the tunnel can be proven end to end
      isBlockedIp: (ip) => (ip === '127.0.0.1' ? false : isBlockedIp(ip)),
      connect: (_port, address) => { connected = address; return net.connect({ port: internal.port, host: address }); },
    });
    const { status, socket } = await connectVia(p, 'www.linkedin.com:443');
    expect(status).toBe('HTTP/1.1 200 Connection Established');
    const echo = await new Promise<string>((r) => { socket.once('data', (d) => r(d.toString())); socket.write('ping'); });
    expect(echo).toBe('ping');
    socket.destroy();
    expect(connected).toBe('127.0.0.1');
    expect(internal.connections()).toBe(1);
    expect(p.stats()).toMatchObject({ allowed: 1, refused: 0 });
  });

  it.each([
    ['an IP literal (the internal listener itself)', () => `127.0.0.1:443`, 'refused_ip_literal'],
    ['an IPv6 literal', () => '[::1]:443', 'refused_ip_literal'],
    ['the cloud metadata address', () => '169.254.169.254:443', 'refused_ip_literal'],
    ['a host off the allow-list', () => 'evil.example:443', 'refused_host'],
    ['an allowed host on another port', () => 'www.linkedin.com:8443', 'refused_port'],
  ])('%s is refused 403 and the internal listener gets ZERO connections', async (_n, target, verdict) => {
    const connect = jest.fn(() => net.connect({ port: internal.port, host: '127.0.0.1' }));
    const p = await start({ allowHost: allowLinkedin, lookup: async () => ['127.0.0.1'], connect });
    const { status, socket } = await connectVia(p, target());
    socket.destroy();
    expect(status).toBe('HTTP/1.1 403 Forbidden');
    expect(connect).not.toHaveBeenCalled();
    expect(internal.connections()).toBe(0);
    expect(p.stats().log[0]).toMatchObject({ verdict });
  });

  it.each([
    ['resolves to RFC1918 (DNS rebinding of an allowed name)', ['10.0.0.1']],
    ['resolves to loopback', ['127.0.0.1']],
    ['resolves partly internal (one public, one ULA)', ['93.184.216.34', 'fd12::1']],
    ['resolves to the metadata address', ['169.254.169.254']],
    ['does not resolve', []],
  ])('an ALLOWED host that %s is refused before any connect', async (_n, addresses) => {
    const connect = jest.fn(() => net.connect({ port: internal.port, host: '127.0.0.1' }));
    const p = await start({ allowHost: allowLinkedin, lookup: async () => addresses as string[], connect });
    const { status, socket } = await connectVia(p, 'www.linkedin.com:443');
    socket.destroy();
    expect(status).toBe('HTTP/1.1 403 Forbidden');
    expect(connect).not.toHaveBeenCalled();
    expect(internal.connections()).toBe(0);
  });

  it('a plain-HTTP proxy request (absolute-form GET) is refused; the proxy logs host + verdict only', async () => {
    const p = await start({ allowHost: () => true, lookup: async () => ['127.0.0.1'] });
    const status = await new Promise<string>((resolve) => {
      const s = net.connect(p.port, '127.0.0.1', () => s.write(`GET http://127.0.0.1:${internal.port}/secret?token=abc HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`));
      s.once('data', (d) => { resolve(d.toString('latin1').split('\r\n')[0]); s.destroy(); });
    });
    expect(status).toBe('HTTP/1.1 403 Forbidden');
    expect(internal.connections()).toBe(0);
    expect(JSON.stringify(p.stats())).not.toContain('token');
  });

  it('review LOW 9: every resolved address is tried in order; control: the first fails, the second (also checked) connects', async () => {
    const tried: string[] = [];
    const p = await start({
      allowHost: allowLinkedin, lookup: async () => ['93.184.216.34', '93.184.216.35'],
      connect: (_port, address) => {
        tried.push(address);
        if (address === '93.184.216.34') { const s = new net.Socket(); setImmediate(() => s.emit('error', new Error('ECONNREFUSED'))); return s; }
        return net.connect({ port: internal.port, host: '127.0.0.1' });
      },
    });
    const { status, socket } = await connectVia(p, 'www.linkedin.com:443');
    socket.destroy();
    expect(status).toBe('HTTP/1.1 200 Connection Established');
    expect(tried).toEqual(['93.184.216.34', '93.184.216.35']);
  });
  it('review LOW 9: an upstream that never connects times out AND closes the client (502); control: a connecting upstream is tunnelled (above)', async () => {
    const hung = () => Object.assign(new PassThrough(), { setTimeout(ms: number, cb?: () => void) { if (ms > 0 && cb) setTimeout(cb, ms); return this; } });
    const p = await start({ allowHost: allowLinkedin, lookup: async () => ['93.184.216.34'], connect: () => hung() as never, connectTimeoutMs: 200 });
    const t = Date.now();
    const { status, socket } = await connectVia(p, 'www.linkedin.com:443');
    expect(status).toBe('HTTP/1.1 502 Bad Gateway');
    await new Promise<void>((r) => { if (socket.destroyed) r(); else socket.once('close', () => r()); });
    expect(Date.now() - t).toBeLessThan(4_000);
    expect(p.stats().log.map((l) => l.verdict)).toContain('upstream_failed');
  });
  it.each([
    ['NAT64 of an RFC1918 address', '64:ff9b::a00:1'],
    ['NAT64 local-use prefix', '64:ff9b:1::a9fe:a9fe'],
    ['6to4 of loopback', '2002:7f00:1::1'],
    ['Teredo', '2001:0:4136:e378::1'],
    ['documentation', '2001:db8::1'],
    ['discard', '100::1'],
    ['site-local', 'fec0::1'],
  ])('review LOW 9: %s (%s) is a blocked egress address, and an allowed host resolving to it is refused', async (_n, ip) => {
    expect(isBlockedEgressAddress(ip)).toBe(true);
    const connect = jest.fn(() => net.connect({ port: internal.port, host: '127.0.0.1' }));
    const p = await start({ allowHost: allowLinkedin, lookup: async () => [ip], connect });
    const { status, socket } = await connectVia(p, 'www.linkedin.com:443');
    socket.destroy();
    expect(status).toBe('HTTP/1.1 403 Forbidden');
    expect(connect).not.toHaveBeenCalled();
  });
  it('review LOW 9 CONTROLS: public IPv4 / IPv6 addresses are not blocked by the extra ranges', () => {
    expect(isBlockedEgressAddress('93.184.216.34')).toBe(false);
    expect(isBlockedEgressAddress('2a00:1450:4001:82b::200e')).toBe(false);
    expect(isBlockedEgressAddress('not-an-ip')).toBe(true);
  });

  it('splitConnectTarget', () => {
    expect(splitConnectTarget('www.linkedin.com:443')).toEqual({ host: 'www.linkedin.com', port: '443' });
    expect(splitConnectTarget('[fd12::1]:443')).toEqual({ host: 'fd12::1', port: '443' });
    expect(splitConnectTarget('no-port')).toBeNull();
  });
});
