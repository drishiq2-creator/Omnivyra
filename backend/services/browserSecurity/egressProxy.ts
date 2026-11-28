import http from 'http';
import net from 'net';
import { promises as dnsPromises } from 'dns';
import type { Duplex } from 'stream';
import { isBlockedIp } from '../../../lib/security/ssrfGuard';
import { isIpLiteralHost } from './navigationPolicy';

/**
 * Security review LOW 9: IPv6 transition / special ranges that lib/security/ssrfGuard.isBlockedIp does not cover
 * (that file is not E's; the same ranges are proposed to its owner in RESULT-REPORTING 12.16). Each can carry or
 * reach an IPv4 address the IPv4 rules would refuse, so the proxy refuses them outright (fail closed; LinkedIn's
 * public addresses are none of them):
 *   64:ff9b::/96 and 64:ff9b:1::/48 (NAT64), 2002::/16 (6to4), 2001::/32 (Teredo), 2001:db8::/32 (documentation),
 *   100::/64 (discard), fec0::/10 (deprecated site-local).
 */
const EXTRA_BLOCKED_V6 = new net.BlockList();
for (const [a, bits] of [['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16], ['2001::', 32], ['2001:db8::', 32], ['100::', 64], ['fec0::', 10]] as const) {
  EXTRA_BLOCKED_V6.addSubnet(a, bits, 'ipv6');
}
/** isBlockedIp plus the transition ranges above. Fail closed: anything unparseable is blocked. */
export function isBlockedEgressAddress(ip: string, base: (ip: string) => boolean = isBlockedIp): boolean {
  try {
    if (base(ip) === true) return true;
    const clean = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip;
    if (net.isIP(clean) === 6 && EXTRA_BLOCKED_V6.check(clean, 'ipv6')) return true;
    return false;
  } catch {
    return true;
  }
}

/**
 * Agent E (RESULT-REPORTING.md section 3.1; register E-Q1): the DECISIVE egress control of an automation browser.
 *
 * An in-process HTTP CONNECT proxy on 127.0.0.1:<ephemeral>. The browser is launched with it as its proxy and with
 * `<-loopback>` removed from the bypass list, so EVERY connection - main-frame navigations, every redirect hop (which
 * Playwright route handlers never see), sub-resources, WebSockets, service workers - is a CONNECT through here.
 *
 *   - CONNECT only, port 443 only; a plain-HTTP proxy request is refused (http is never allowed);
 *   - the host must pass `allowHost` (the purpose allow-list, navigationPolicy.ts); an IP literal is always refused;
 *   - the PROXY resolves the host and refuses when ANY resolved address is blocked by lib/security/ssrfGuard
 *     isBlockedIp (loopback, RFC1918, link-local + cloud metadata, CGNAT, ULA, multicast, reserved); it then connects
 *     to the address it checked, so there is no DNS-rebinding window between check and connect;
 *   - TLS is end-to-end: nothing is decrypted, no header / cookie / path is ever seen or logged (host:port + verdict
 *     only, in stats()).
 * Fails closed: a proxy that cannot listen is an error to the caller, which then launches nothing.
 */

export interface EgressProxyOptions {
  readonly allowHost: (host: string) => boolean;
  /** Tests only: the resolver (default: dns.lookup all). */
  readonly lookup?: (host: string) => Promise<string[]>;
  /** Tests only: the address rule (default: ssrfGuard.isBlockedIp). */
  readonly isBlockedIp?: (ip: string) => boolean;
  /** Tests only: open the upstream socket to the CHECKED address (default: net.connect). */
  readonly connect?: (port: number, address: string) => Duplex & { setTimeout?: (ms: number, cb?: () => void) => unknown };
  readonly connectTimeoutMs?: number;
  readonly maxConcurrent?: number;
}

export type EgressVerdict =
  | 'allowed' | 'refused_method' | 'refused_port' | 'refused_ip_literal' | 'refused_host' | 'refused_dns'
  | 'refused_blocked_address' | 'refused_capacity' | 'upstream_failed';

export interface EgressProxyHandle {
  /** e.g. http://127.0.0.1:53121 - the browser's proxy server. */
  readonly server: string;
  readonly port: number;
  stats(): { readonly allowed: number; readonly refused: number; readonly log: ReadonlyArray<{ host: string; port: string; verdict: EgressVerdict }> };
  close(): Promise<void>;
}

const LOG_MAX = 500;

async function defaultLookup(host: string): Promise<string[]> {
  const all = await dnsPromises.lookup(host, { all: true, verbatim: true });
  return all.map((a) => a.address);
}

/** Split a CONNECT target "host:port" / "[v6]:port" (never throws). */
export function splitConnectTarget(target: unknown): { host: string; port: string } | null {
  const t = String(target ?? '');
  const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(t) ?? /^([^:\s/]+):(\d{1,5})$/.exec(t);
  return m ? { host: m[1].toLowerCase(), port: m[2] } : null;
}

export async function startEgressProxy(opts: EgressProxyOptions): Promise<EgressProxyHandle> {
  const lookup = opts.lookup ?? defaultLookup;
  const blocked = opts.isBlockedIp ? opts.isBlockedIp : (ip: string) => isBlockedEgressAddress(ip);
  const connect = opts.connect ?? ((port: number, address: string) => net.connect({ port, host: address }));
  const connectTimeoutMs = opts.connectTimeoutMs ?? 15_000;
  const maxConcurrent = opts.maxConcurrent ?? 64;
  const sockets = new Set<Duplex>();
  const log: Array<{ host: string; port: string; verdict: EgressVerdict }> = [];
  let allowed = 0;
  let refused = 0;
  let active = 0;
  const record = (host: string, port: string, verdict: EgressVerdict) => {
    if (verdict === 'allowed') allowed += 1; else if (verdict !== 'upstream_failed') refused += 1;
    if (log.length < LOG_MAX) log.push({ host, port, verdict });
  };
  const track = (s: Duplex) => { sockets.add(s); s.once('close', () => sockets.delete(s)); };
  const refuse = (client: Duplex, host: string, port: string, verdict: EgressVerdict) => {
    record(host, port, verdict);
    try { client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); } catch { /* gone */ }
    setTimeout(() => { try { client.destroy(); } catch { /* gone */ } }, 1_000).unref?.();
  };

  const server = http.createServer((req, res) => {
    // a plain-HTTP proxy request (absolute-form GET http://...): never allowed
    record(String(req.headers.host ?? ''), '80', 'refused_method');
    res.writeHead(403, { Connection: 'close', 'Content-Length': '0' });
    res.end();
  });
  server.on('clientError', (_e, socket) => { try { socket.destroy(); } catch { /* gone */ } });
  server.on('connection', (s) => track(s));
  server.on('connect', (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
    client.on('error', () => undefined);
    const target = splitConnectTarget(req.url);
    if (!target) { refuse(client, '', '', 'refused_host'); return; }
    const { host, port } = target;
    if (port !== '443') { refuse(client, host, port, 'refused_port'); return; }
    if (isIpLiteralHost(host)) { refuse(client, host, port, 'refused_ip_literal'); return; }
    let hostOk = false;
    try { hostOk = opts.allowHost(host) === true; } catch { hostOk = false; }
    if (!hostOk) { refuse(client, host, port, 'refused_host'); return; }
    if (active >= maxConcurrent) { refuse(client, host, port, 'refused_capacity'); return; }
    active += 1;
    let released = false;
    const release = () => { if (!released) { released = true; active -= 1; } };
    client.once('close', release);
    void (async () => {
      let addresses: string[] = [];
      try { addresses = await lookup(host); } catch { addresses = []; }
      if (!Array.isArray(addresses) || addresses.length === 0) { refuse(client, host, port, 'refused_dns'); return; }
      // ANY blocked address refuses the host (a name that resolves partly internal is not trusted at all)
      if (addresses.some((a) => { try { return blocked(a) === true; } catch { return true; } })) {
        refuse(client, host, port, 'refused_blocked_address');
        return;
      }
      // review LOW 9: try EVERY resolved address in order (each was checked above - any blocked one refused the
      // host); a connect error or a connect timeout moves to the next; when none connects the CLIENT is closed too
      let clientGone = false;
      client.once('close', () => { clientGone = true; });
      const attempt = (i: number) => {
        if (clientGone) return;
        if (i >= addresses.length) {
          record(host, port, 'upstream_failed');
          try { client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); } catch { /* gone */ }
          setTimeout(() => { try { client.destroy(); } catch { /* gone */ } }, 1_000).unref?.();
          return;
        }
        let upstream: ReturnType<typeof connect>;
        try { upstream = connect(443, addresses[i]); } catch { attempt(i + 1); return; }
        track(upstream);
        let connected = false;
        let moved = false;
        const next = () => { if (moved || connected) return; moved = true; try { upstream.destroy(); } catch { /* gone */ } attempt(i + 1); };
        upstream.on('error', () => { if (connected) { try { client.destroy(); } catch { /* gone */ } } else next(); });
        upstream.setTimeout?.(connectTimeoutMs, () => { if (connected) { try { upstream.destroy(); client.destroy(); } catch { /* gone */ } } else next(); });
        client.once('close', () => { try { upstream.destroy(); } catch { /* gone */ } });
        upstream.once('connect', () => {
          if (moved) { try { upstream.destroy(); } catch { /* gone */ } return; }
          connected = true;
          upstream.setTimeout?.(0);
          record(host, port, 'allowed');
          try {
            client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head && head.length) upstream.write(head);
            upstream.pipe(client);
            client.pipe(upstream);
          } catch { try { upstream.destroy(); client.destroy(); } catch { /* gone */ } }
        });
      };
      attempt(0);
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    await new Promise<void>((r) => server.close(() => r()));
    throw new Error('EGRESS_PROXY_NO_ADDRESS');
  }
  let closed = false;
  return {
    server: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    stats: () => ({ allowed, refused, log: log.slice() }),
    async close() {
      if (closed) return;
      closed = true;
      for (const s of sockets) { try { s.destroy(); } catch { /* gone */ } }
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
