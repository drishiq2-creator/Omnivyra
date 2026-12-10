/**
 * Agent C (round 4): the shared browser launch baseline (backend/services/browserSecurity/launchBaseline.ts,
 * docs/automation-control-plane/BROWSER-SECURITY-BASELINE.md). Synthetic only: no site is contacted. Every
 * assertion that something is refused is paired with a failing control showing the same input is accepted
 * (or the same attack succeeds) on the unprotected path.
 *
 * The real-Chromium block uses the Playwright build's already-installed Chromium (nothing is installed). Locally
 * without one it is skipped with a log line; with CI=true a missing Chromium FAILS (same rule as
 * browserSecurityAdversarial.test.ts).
 */
import fs from 'fs';
import http from 'http';
import net from 'net';
import path from 'path';
import * as egressModule from '../../services/browserSecurity/egressProxy';
import {
  ADS_TRANSPARENCY_NAV_HOST, BASELINE_PROXY_BYPASS, BROWSER_ENV_KEYS, BROWSER_LAUNCH_PROFILES, UNSANDBOXED_ROOT_OPT_OUT_ENV,
  assessLaunchConformance, browserSandboxDecision, buildBrowserLaunchBaseline, isAllowedAdsTransparencyHost,
  isAllowedAdsTransparencyNavigation, scrubbedBrowserEnv, type SandboxDecision,
} from '../../services/browserSecurity/launchBaseline';
import { SECURE_BROWSER_ARGS } from '../../services/browserSecurity/secureBrowserContext';
import { __setLauncherDepsForTests, buildLaunchOptions } from '../../services/browserRuntime/browserLauncher';

const NON_ROOT = () => 10001;
const ROOT = () => 0;
const SANDBOXED: SandboxDecision = { kind: 'sandboxed', chromiumSandbox: true, uid: 10001 };
const WORKER_ENV = {
  PATH: '/usr/local/bin:/usr/bin', HOME: '/home/omnivyra', TMPDIR: '/tmp', LANG: 'C.UTF-8',
  SUPABASE_SERVICE_ROLE_KEY: 'placeholder-not-a-key', REDIS_URL: 'redis://localhost:6379', ENCRYPTION_KEY: 'placeholder',
  NODE_OPTIONS: '--max-old-space-size=4096', LD_PRELOAD: '/tmp/evil.so', OMNIVYRA_BROWSER_RUNTIME: 'worker',
};
// BROWSER-ROOT-1: the CURRENT GAP pins below describe today's ROOT worker image, so the launcher's uid is pinned to 0
// (otherwise they would depend on the host: no getuid on Windows, uid 1001 on a Linux runner). The non-root
// conformance of the launcher is pinned in browserLauncherSandbox.test.ts.
beforeAll(() => __setLauncherDepsForTests({ getuid: () => 0 }));
afterAll(() => __setLauncherDepsForTests(null));

describe('browserSandboxDecision', () => {
  it('non-root: Chromium sandbox ON', () => {
    expect(browserSandboxDecision({ getuid: NON_ROOT, env: {} })).toEqual({ kind: 'sandboxed', chromiumSandbox: true, uid: 10001 });
  });
  it('root: REFUSED (control: the same env with the exact audited opt-out allows an unsandboxed launch)', () => {
    expect(browserSandboxDecision({ getuid: ROOT, env: {} })).toEqual({ kind: 'refused', reason: 'unsandboxed_root' });
    expect(browserSandboxDecision({ getuid: ROOT, env: { [UNSANDBOXED_ROOT_OPT_OUT_ENV]: 'true' } }))
      .toEqual({ kind: 'unsandboxed_root_opt_out', chromiumSandbox: false, uid: 0 });
  });
  it.each(['TRUE', '1', 'yes', ' true', 'true '])('root: the opt-out is exact (%p is not "true")', (v) => {
    expect(browserSandboxDecision({ getuid: ROOT, env: { [UNSANDBOXED_ROOT_OPT_OUT_ENV]: v } })).toEqual({ kind: 'refused', reason: 'unsandboxed_root' });
  });
  it('the opt-out never turns a non-root sandbox off', () => {
    expect(browserSandboxDecision({ getuid: NON_ROOT, env: { [UNSANDBOXED_ROOT_OPT_OUT_ENV]: 'true' } }).kind).toBe('sandboxed');
  });
  it('no getuid (Windows): sandbox ON; a throwing / non-integer getuid: refused', () => {
    expect(browserSandboxDecision({ getuid: null, env: {} })).toEqual({ kind: 'sandboxed', chromiumSandbox: true, uid: null });
    expect(browserSandboxDecision({ getuid: () => { throw new Error('x'); }, env: {} })).toEqual({ kind: 'refused', reason: 'uid_unreadable' });
    expect(browserSandboxDecision({ getuid: () => Number.NaN, env: {} })).toEqual({ kind: 'refused', reason: 'uid_unreadable' });
    expect(browserSandboxDecision({ getuid: () => -1, env: {} })).toEqual({ kind: 'refused', reason: 'uid_unreadable' });
  });
});

describe('scrubbedBrowserEnv', () => {
  it('Linux: exactly PATH, HOME, TMPDIR, LANG (control: the source DOES hold secrets, NODE_OPTIONS and LD_PRELOAD)', () => {
    expect(Object.keys(WORKER_ENV)).toEqual(expect.arrayContaining(['SUPABASE_SERVICE_ROLE_KEY', 'REDIS_URL', 'ENCRYPTION_KEY', 'LD_PRELOAD', 'NODE_OPTIONS']));
    const env = scrubbedBrowserEnv({ source: WORKER_ENV, platform: 'linux' });
    expect(env).toEqual({ PATH: WORKER_ENV.PATH, HOME: WORKER_ENV.HOME, TMPDIR: '/tmp', LANG: 'C.UTF-8' });
    expect(env).not.toBe(WORKER_ENV);
  });
  it('a missing key is simply absent, never an empty string', () => {
    expect(scrubbedBrowserEnv({ source: { PATH: '/bin' }, platform: 'linux' })).toEqual({ PATH: '/bin' });
  });
  it('optional keys only from the closed list and only when asked (control: asking for REDIS_URL gives nothing)', () => {
    const src = { ...WORKER_ENV, FONTCONFIG_FILE: '/etc/fonts/x.conf' };
    expect(scrubbedBrowserEnv({ source: src, platform: 'linux' }).FONTCONFIG_FILE).toBeUndefined();
    expect(scrubbedBrowserEnv({ source: src, platform: 'linux', optional: ['FONTCONFIG_FILE'] }).FONTCONFIG_FILE).toBe('/etc/fonts/x.conf');
    expect(scrubbedBrowserEnv({ source: src, platform: 'linux', optional: ['FONTCONFIG_PATH'], values: { FONTCONFIG_PATH: '/f' } }).FONTCONFIG_PATH).toBe('/f');
    const asked = scrubbedBrowserEnv({ source: src, platform: 'linux', optional: ['REDIS_URL', 'LD_PRELOAD'] });
    expect(Object.keys(asked).sort()).toEqual([...BROWSER_ENV_KEYS].sort());
  });
  it('Windows dev: the OS start-up keys are added case-insensitively; secrets still never pass', () => {
    const env = scrubbedBrowserEnv({ source: { Path: 'C:\\bin', SystemRoot: 'C:\\Windows', TEMP: 'C:\\t', REDIS_URL: 'r', SUPABASE_SERVICE_ROLE_KEY: 'k' }, platform: 'win32' });
    expect(env).toEqual({ PATH: 'C:\\bin', SYSTEMROOT: 'C:\\Windows', TEMP: 'C:\\t' });
    // control: on Linux the Windows keys are not added at all
    expect(scrubbedBrowserEnv({ source: { PATH: '/b', SYSTEMROOT: 'x' }, platform: 'linux' })).toEqual({ PATH: '/b' });
  });
});

describe('ads transparency allow-list (candidate; UNVERIFIED live)', () => {
  it('navigation: only https://adstransparency.google.com (controls: other hosts, http, port, credentials, IP)', () => {
    expect(isAllowedAdsTransparencyNavigation(`https://${ADS_TRANSPARENCY_NAV_HOST}/advertiser/AR123?region=anywhere`)).toBe(true);
    for (const u of ['http://adstransparency.google.com/', 'https://adstransparency.google.com:8443/', 'https://u:p@adstransparency.google.com/',
      'https://evil.example/', 'https://adstransparency.google.com.evil.example/', 'https://169.254.169.254/', 'https://www.google.com/', 42, null]) {
      expect(isAllowedAdsTransparencyNavigation(u)).toBe(false);
    }
  });
  it('sub-resource hosts: the listed hosts and *.googleusercontent.com; never a bare suffix, an IP or another host', () => {
    expect(isAllowedAdsTransparencyHost('fonts.gstatic.com')).toBe(true);
    expect(isAllowedAdsTransparencyHost('tpc.googlesyndication.com')).toBe(true);
    expect(isAllowedAdsTransparencyHost('lh3.googleusercontent.com')).toBe(true);
    for (const h of ['googleusercontent.com', '.googleusercontent.com', 'evil.example', 'metadata.google.internal', '169.254.169.254', '[::1]', '']) {
      expect(isAllowedAdsTransparencyHost(h)).toBe(false);
    }
  });
});

/** CONNECT through a proxy; resolves the status line's code. */
function connectThrough(proxyServer: string, target: string): Promise<number> {
  const u = new URL(proxyServer);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: Number(u.port), method: 'CONNECT', path: target });
    req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode ?? 0); });
    req.on('response', (res) => { resolve(res.statusCode ?? 0); res.resume(); });
    req.on('error', reject);
    req.end();
  });
}

describe('buildBrowserLaunchBaseline', () => {
  let sink: net.Server;
  let sinkPort = 0;
  let sinkConnections = 0;
  beforeAll(async () => {
    sink = net.createServer((s) => { sinkConnections += 1; s.destroy(); });
    await new Promise<void>((r) => sink.listen(0, '127.0.0.1', () => r()));
    sinkPort = (sink.address() as net.AddressInfo).port;
  });
  afterAll(async () => { await new Promise<void>((r) => sink.close(() => r())); });
  // The permissive-but-local rule used by the controls: the "public" address of every name is this test's sink.
  const toSink = { lookup: async () => ['93.184.216.34'], isBlockedIp: () => false, connect: () => net.connect({ port: sinkPort, host: '127.0.0.1' }) };

  it('refuses an unknown purpose, prototype keys included (control: a known purpose is built)', async () => {
    for (const p of ['nope', '__proto__', 'toString', 'constructor', '']) {
      expect(await buildBrowserLaunchBaseline({ purpose: p, getuid: NON_ROOT, env: WORKER_ENV })).toEqual({ ok: false, code: 'BROWSER_BASELINE_UNKNOWN_PURPOSE', purpose: p });
    }
    const ok = await buildBrowserLaunchBaseline({ purpose: 'rpa-env-probe', getuid: NON_ROOT, env: WORKER_ENV });
    expect(ok.ok).toBe(true);
    if (ok.ok) await ok.close();
  });

  it('root: refused BEFORE any proxy is started (control: non-root starts one)', async () => {
    const spy = jest.spyOn(egressModule, 'startEgressProxy');
    try {
      expect(await buildBrowserLaunchBaseline({ purpose: 'ads-acquisition', getuid: ROOT, env: WORKER_ENV }))
        .toEqual({ ok: false, code: 'BROWSER_BASELINE_UNSANDBOXED_ROOT', purpose: 'ads-acquisition' });
      expect(spy).not.toHaveBeenCalled();
      const ok = await buildBrowserLaunchBaseline({ purpose: 'ads-acquisition', getuid: NON_ROOT, env: WORKER_ENV });
      expect(spy).toHaveBeenCalledTimes(1);
      if (ok.ok) await ok.close();
    } finally { spy.mockRestore(); }
  });

  it('reddit (no allow-list exists) is refused for both purposes (control: ads, with an allow-list, is built)', async () => {
    for (const p of ['reddit-discovery', 'reddit-rpa']) {
      expect(await buildBrowserLaunchBaseline({ purpose: p, getuid: NON_ROOT, env: WORKER_ENV })).toEqual({ ok: false, code: 'BROWSER_BASELINE_NO_ALLOWLIST', purpose: p });
    }
    const ok = await buildBrowserLaunchBaseline({ purpose: 'ads-acquisition', getuid: NON_ROOT, env: WORKER_ENV });
    expect(ok.ok).toBe(true);
    if (ok.ok) await ok.close();
  });

  it('a proxy that cannot start is a refusal, never an unproxied launch', async () => {
    const spy = jest.spyOn(egressModule, 'startEgressProxy').mockRejectedValue(new Error('EADDRINUSE'));
    try {
      expect(await buildBrowserLaunchBaseline({ purpose: 'html-to-pdf', getuid: NON_ROOT, env: WORKER_ENV }))
        .toEqual({ ok: false, code: 'BROWSER_BASELINE_EGRESS_UNAVAILABLE', purpose: 'html-to-pdf' });
    } finally { spy.mockRestore(); }
  });

  it('the launch values: sandbox on, scrubbed env, loopback proxy without the loopback bypass, WebRTC/QUIC off, signals owned by the worker', async () => {
    const b = await buildBrowserLaunchBaseline({ purpose: 'ads-acquisition', getuid: NON_ROOT, env: WORKER_ENV, platform: 'linux' });
    expect(b.ok).toBe(true);
    if (!b.ok) return;
    try {
      expect(b.launch).toEqual({
        chromiumSandbox: true,
        env: { PATH: WORKER_ENV.PATH, HOME: WORKER_ENV.HOME, TMPDIR: '/tmp', LANG: 'C.UTF-8' },
        proxy: { server: b.egress!.server, bypass: BASELINE_PROXY_BYPASS },
        extraArgs: SECURE_BROWSER_ARGS,
        handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      });
      expect(new URL(b.egress!.server).hostname).toBe('127.0.0.1');
      expect(assessLaunchConformance({ options: { ...b.launch, args: [...b.launch.extraArgs] }, platform: 'linux', sandbox: b.sandbox })).toEqual([]);
    } finally { await b.close(); }
  });

  it('deny-all classes (render / probe / soak): every CONNECT is refused; control: the SAME CONNECT through the ads proxy reaches the sink', async () => {
    const before = sinkConnections;
    for (const purpose of ['html-to-pdf', 'rpa-env-probe', 'creator-render-soak']) {
      const b = await buildBrowserLaunchBaseline({ purpose, getuid: NON_ROOT, env: WORKER_ENV, proxyOverrides: toSink });
      expect(b.ok).toBe(true);
      if (!b.ok) continue;
      try {
        expect(await connectThrough(b.egress!.server, `${ADS_TRANSPARENCY_NAV_HOST}:443`)).toBe(403);
        expect(await connectThrough(b.egress!.server, '127.0.0.1:443')).toBe(403);
        expect(b.egress!.stats().allowed).toBe(0);
      } finally { await b.close(); }
    }
    expect(sinkConnections).toBe(before);
    const ads = await buildBrowserLaunchBaseline({ purpose: 'ads-acquisition', getuid: NON_ROOT, env: WORKER_ENV, proxyOverrides: toSink });
    if (!ads.ok) throw new Error('control: ads baseline must build');
    try {
      expect(await connectThrough(ads.egress!.server, `${ADS_TRANSPARENCY_NAV_HOST}:443`)).toBe(200);
      await new Promise((r) => setTimeout(r, 50));
      expect(sinkConnections).toBe(before + 1);
      // ...and the ads proxy still refuses a host off its list
      expect(await connectThrough(ads.egress!.server, 'evil.example:443')).toBe(403);
    } finally { await ads.close(); }
  });

  it('third-party class with the REAL address rule: an allowed name that resolves internally is refused', async () => {
    const b = await buildBrowserLaunchBaseline({ purpose: 'ads-acquisition', getuid: NON_ROOT, env: WORKER_ENV, proxyOverrides: { lookup: async () => ['169.254.169.254'] } });
    if (!b.ok) throw new Error('ads baseline must build');
    try {
      expect(await connectThrough(b.egress!.server, `${ADS_TRANSPARENCY_NAV_HOST}:443`)).toBe(403);
      expect(b.egress!.stats().log.map((l) => l.verdict)).toEqual(['refused_blocked_address']);
    } finally { await b.close(); }
  });

  it('callerProxy: a conformant caller proxy is used and no second proxy starts; non-conformant / deny-all class refused', async () => {
    const spy = jest.spyOn(egressModule, 'startEgressProxy');
    try {
      const ok = await buildBrowserLaunchBaseline({ purpose: 'rpa-script', getuid: NON_ROOT, env: WORKER_ENV, platform: 'linux', callerProxy: { server: 'http://127.0.0.1:41000', bypass: '<-loopback>' } });
      expect(ok.ok).toBe(true);
      if (ok.ok) {
        expect(ok.egress).toBeNull();
        expect(ok.launch.proxy).toEqual({ server: 'http://127.0.0.1:41000', bypass: '<-loopback>' });
        expect(ok.launch.chromiumSandbox).toBe(true);
        await ok.close();
      }
      expect(spy).not.toHaveBeenCalled();
      for (const callerProxy of [{ server: 'http://10.1.2.3:3128', bypass: '<-loopback>' }, { server: 'http://127.0.0.1:41000' }, { server: '' }, { bypass: '<-loopback>' }]) {
        expect(await buildBrowserLaunchBaseline({ purpose: 'rpa-script', getuid: NON_ROOT, env: WORKER_ENV, callerProxy }))
          .toEqual({ ok: false, code: 'BROWSER_BASELINE_PROXY_NOT_CONFORMANT', purpose: 'rpa-script' });
      }
      // a deny-all class never takes a caller proxy (it could be an allow-all proxy)
      expect(await buildBrowserLaunchBaseline({ purpose: 'html-to-pdf', getuid: NON_ROOT, env: WORKER_ENV, callerProxy: { server: 'http://127.0.0.1:41000', bypass: '<-loopback>' } }))
        .toEqual({ ok: false, code: 'BROWSER_BASELINE_PROXY_NOT_CONFORMANT', purpose: 'html-to-pdf' });
      // a caller proxy never rescues a purpose without an allow-list, nor root
      expect((await buildBrowserLaunchBaseline({ purpose: 'reddit-rpa', getuid: NON_ROOT, env: WORKER_ENV, callerProxy: { server: 'http://127.0.0.1:41000', bypass: '<-loopback>' } })).ok).toBe(false);
      expect((await buildBrowserLaunchBaseline({ purpose: 'rpa-script', getuid: ROOT, env: WORKER_ENV, callerProxy: { server: 'http://127.0.0.1:41000', bypass: '<-loopback>' } })).ok).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it('close() stops the proxy', async () => {
    const b = await buildBrowserLaunchBaseline({ purpose: 'rpa-env-probe', getuid: NON_ROOT, env: WORKER_ENV });
    if (!b.ok) throw new Error('must build');
    await b.close();
    await expect(connectThrough(b.egress!.server, 'x.example:443')).rejects.toBeTruthy();
    await b.close(); // idempotent, never throws
  });
});

describe('assessLaunchConformance', () => {
  const GOOD = {
    headless: true, chromiumSandbox: true, env: { PATH: '/bin', HOME: '/h', TMPDIR: '/tmp', LANG: 'C.UTF-8' },
    proxy: { server: 'http://127.0.0.1:40000', bypass: '<-loopback>' }, args: [...SECURE_BROWSER_ARGS],
    handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, timeout: 60_000,
  };
  it('the conformant shape has no gap', () => {
    expect(assessLaunchConformance({ options: GOOD, platform: 'linux', sandbox: SANDBOXED })).toEqual([]);
  });
  it.each<[string, Record<string, unknown>, string]>([
    ['sandbox off', { chromiumSandbox: false }, 'sandbox_off'],
    ['sandbox absent (Playwright default false)', { chromiumSandbox: undefined }, 'sandbox_off'],
    ['env absent (Playwright default: process.env)', { env: undefined }, 'env_inherited'],
    ['env with a secret', { env: { PATH: '/bin', REDIS_URL: 'r' } }, 'env_key_not_allowed'],
    ['env with LD_PRELOAD', { env: { PATH: '/bin', LD_PRELOAD: '/x.so' } }, 'env_key_not_allowed'],
    ['no proxy', { proxy: undefined }, 'no_proxy'],
    ['a remote proxy', { proxy: { server: 'http://10.0.0.5:3128', bypass: '<-loopback>' } }, 'proxy_not_loopback'],
    ['loopback bypassed (Chromium default)', { proxy: { server: 'http://127.0.0.1:40000' } }, 'loopback_bypassed'],
    ['an extra bypass entry', { proxy: { server: 'http://127.0.0.1:40000', bypass: '<-loopback>,*.internal' } }, 'loopback_bypassed'],
    ['WebRTC UDP not forced through the proxy', { args: ['--disable-quic'] }, 'webrtc_udp_not_disabled'],
    ['QUIC on', { args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] }, 'quic_not_disabled'],
    ['Playwright SIGHUP handler (default true)', { handleSIGHUP: undefined }, 'playwright_owns_signals'],
  ])('single defect -> exactly one gap: %s', (_name, patch, gap) => {
    expect(assessLaunchConformance({ options: { ...GOOD, ...patch }, platform: 'linux', sandbox: SANDBOXED })).toEqual([gap]);
  });
  it('--no-sandbox in args is its own gap (the PDF renderer passes it)', () => {
    expect(assessLaunchConformance({ options: { ...GOOD, args: [...GOOD.args, '--no-sandbox'] }, platform: 'linux', sandbox: SANDBOXED })).toEqual(['no_sandbox_switch']);
  });
  it('an audited root opt-out is still reported, under its own name', () => {
    const optOut: SandboxDecision = { kind: 'unsandboxed_root_opt_out', chromiumSandbox: false, uid: 0 };
    expect(assessLaunchConformance({ options: { ...GOOD, chromiumSandbox: false }, platform: 'linux', sandbox: optOut })).toEqual(['sandbox_off_root_opt_out']);
  });

  // CURRENT STATE of the reconcile-scope launcher at this head. These are the gaps the coordination brief closes;
  // when browserLauncher adopts the baseline, the owner flips the expectations to [] (BROWSER-SECURITY-BASELINE 7.1).
  // BROWSER-ENV-1 (CT 2026-12-05): the env gap is CLOSED - buildLaunchOptions passes the scrubbed allow-list env, so
  // 'env_inherited' / 'env_key_not_allowed' are gone (platform = this process's, whose scrubbed keys the launcher uses).
  it('CURRENT GAP: browserLauncher.buildLaunchOptions for an unproxied purpose (ads / reddit / probe / soak)', () => {
    expect(assessLaunchConformance({ options: buildLaunchOptions('id', {}) as unknown as Record<string, unknown>, platform: process.platform, sandbox: SANDBOXED }))
      .toEqual(['sandbox_off', 'no_proxy', 'webrtc_udp_not_disabled', 'quic_not_disabled']);
  });
  it('CURRENT GAP: the runner / Sales Navigator reader call shape (proxy + secure args already passed)', () => {
    const o = buildLaunchOptions('id', { proxy: { server: 'http://127.0.0.1:40000', bypass: '<-loopback>' }, extraArgs: SECURE_BROWSER_ARGS });
    expect(assessLaunchConformance({ options: o as unknown as Record<string, unknown>, platform: process.platform, sandbox: SANDBOXED })).toEqual(['sandbox_off']);
  });
});

// ── Launch-site inventory pin (BROWSER-SECURITY-BASELINE.md section 2) ─────────────────────────────────────────────
const REPO = path.resolve(__dirname, '..', '..', '..');
function sourcesUnder(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!['node_modules', 'tests', '__tests__', 'dist', '.next'].includes(e.name)) sourcesUnder(p, out); }
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(e.name) && !/\.(test|spec)\./.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}
/** launchBrowser( call purposes, and direct engine launches, of one source text (pure; the planted controls share it). */
function scanLaunches(src: string): { purposes: string[]; direct: number } {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const purposes: string[] = [];
  const re = /\blaunchBrowser\s*\)?\s*\(\s*\{[\s\S]{0,400}?\bpurpose\s*:\s*'([^']+)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) purposes.push(m[1]);
  const direct = (code.match(/\b(chromium|firefox|webkit|puppeteer)\s*\??\.\s*(launch|launchPersistentContext|launchServer)\s*\(/g) ?? []).length;
  return { purposes, direct };
}

describe('launch-site inventory (server code under backend/, lib/, pages/)', () => {
  it('planted controls: the scanner sees both forms; comments are not sites', () => {
    expect(scanLaunches("b = await (deps.launch ?? launchBrowser)({\n  purpose: 'x', proxy })")).toEqual({ purposes: ['x'], direct: 0 });
    expect(scanLaunches("await pw?.chromium?.launch({}); await puppeteer.launch({})")).toEqual({ purposes: [], direct: 2 });
    expect(scanLaunches("// launchBrowser({ purpose: 'c' }) chromium.launch(\n/* chromium.launch( */")).toEqual({ purposes: [], direct: 0 });
  });
  it('every launch purpose has a baseline profile, and the inventory is exactly the documented one', () => {
    const purposes: Record<string, string[]> = {};
    const direct: Record<string, number> = {};
    for (const root of ['backend', 'lib', 'pages']) {
      const abs = path.join(REPO, root);
      if (!fs.existsSync(abs)) continue;
      for (const f of sourcesUnder(abs)) {
        const rel = path.relative(REPO, f).replace(/\\/g, '/');
        const s = scanLaunches(fs.readFileSync(f, 'utf8'));
        for (const p of s.purposes) (purposes[p] ??= []).push(rel);
        if (s.direct > 0) direct[rel] = s.direct;
      }
    }
    expect(purposes).toEqual({
      'ads-acquisition': ['backend/services/ads/adsAcquisitionRunner.ts'],
      'creator-render-soak': ['backend/services/creatorRenderDurableQueue.ts'],
      'reddit-discovery': ['backend/services/networkExpansion/rpaDiscoveryHandlers/redditDiscoveryRpa.ts'],
      'reddit-rpa': ['backend/services/rpaWorker/redditRpaHandler.ts'],
      'rpa-env-probe': ['backend/services/rpaWorker/rpaEnv.ts'],
      'rpa-script': ['backend/services/rpaWorker/rpaPlaywrightRunner.ts'],
      'salesnav-reader': ['backend/services/browserSecurity/salesNavReaderSession.ts'],
      'salesnav-login': ['backend/services/browserSecurity/remoteLoginSession.ts'],
    });
    for (const p of Object.keys(purposes)) expect(BROWSER_LAUNCH_PROFILES[p]?.purpose).toBe(p);
    expect(direct).toEqual({
      'backend/services/browserRuntime/browserLauncher.ts': 1,
      'backend/services/export/htmlToPdfRenderer.ts': 3,
    });
  });
});

// The real-Chromium block and its never-silent-pass controls live in browserSecurityLaunchBaselineChromium.test.ts
// (split for the 500-line file guard; no assertion changed).
