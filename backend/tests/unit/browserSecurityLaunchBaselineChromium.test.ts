/**
 * Agent C (round 4): the REAL-CHROMIUM half of the launch-baseline suite (split from
 * browserSecurityLaunchBaseline.test.ts for the 500-line file guard; no assertion changed).
 * Synthetic only, loopback only: no site is contacted, nothing is installed. Locally without the Playwright
 * build's Chromium the real-browser block is skipped with a log line; with CI=true a missing Chromium FAILS.
 * As root the block RUNS under the audited opt-out (never a uid-conditional skip; controls below).
 */
import fs from 'fs';
import http from 'http';
import net from 'net';
import { randomUUID } from 'crypto';
import { UNSANDBOXED_ROOT_OPT_OUT_ENV, buildBrowserLaunchBaseline } from '../../services/browserSecurity/launchBaseline';

export {};

// ── Real local Chromium (already installed; nothing is installed) ─────────────────────────────────────────────────
function localChromium(): any | null {
  try {
    const pw = require('playwright');
    const p = pw.chromium.executablePath();
    return p && fs.existsSync(p) ? pw : null;
  } catch { return null; }
}
const PW = localChromium();
const requirement = PW ? 'run' : process.env.CI === 'true' ? 'fail' : 'skip';
if (requirement === 'skip') console.info('[browserSecurityLaunchBaseline] no local Chromium: the real-browser block is SKIPPED (local run, CI unset)');
if (requirement === 'fail') {
  describe('launch baseline: Chromium REQUIRED in CI', () => {
    it('fails: CI=true but no Playwright Chromium is installed', () => { throw new Error('install Chromium (npx playwright install --with-deps chromium)'); });
  });
}
const describeChromium = requirement === 'run' ? describe : describe.skip;
// Both browsers get these, so the ONLY difference between protected and control is the baseline's proxy.
const LNA_OFF = '--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

/**
 * Final-assurance LOW (Agent E): the real-browser tests must NEVER skip because the process is root - a root CI
 * container would otherwise pass silently. PURE: as root they run under the audited opt-out (and assert the
 * baseline's root behaviour, with the refusal as its control); as non-root, sandboxed. There is no skip outcome.
 */
type RealBrowserMode = 'sandboxed' | 'root_opt_out';
function realBrowserMode(isRoot: boolean): RealBrowserMode {
  return isRoot ? 'root_opt_out' : 'sandboxed';
}
/** PURE: the /proc environ check runs on EVERY Linux run (CI or not); off Linux it is skipped with a stated reason. */
function procEnvironPlan(platform: NodeJS.Platform): { readonly run: true } | { readonly run: false; readonly reason: string } {
  return platform === 'linux'
    ? { run: true }
    : { run: false, reason: `the /proc environ check needs Linux /proc (platform=${platform}); it runs in the Linux CI job. Launchability with the scrubbed env is still asserted here` };
}
/**
 * The baseline a real-browser test launches with, for THIS process's uid. As root: built under the explicit opt-out,
 * asserted to be the unsandboxed opt-out, the opt-out key asserted absent from the browser env, and the same purpose
 * WITHOUT the opt-out asserted refused (control). `getuid` is injectable so the root path is proven on any machine.
 */
async function realBaselineFor(purpose: string, isRoot: boolean, getuid?: () => number) {
  const base: Record<string, string | undefined> = { ...process.env };
  delete base[UNSANDBOXED_ROOT_OPT_OUT_ENV];
  const mode = realBrowserMode(isRoot);
  const env = mode === 'root_opt_out' ? { ...base, [UNSANDBOXED_ROOT_OPT_OUT_ENV]: 'true' } : base;
  const b = await buildBrowserLaunchBaseline({ purpose, env, ...(getuid ? { getuid } : {}) });
  if (!b.ok) throw new Error(`baseline refused: ${(b as { code?: string }).code}`);
  expect(b.launch.env[UNSANDBOXED_ROOT_OPT_OUT_ENV]).toBeUndefined();
  if (mode === 'root_opt_out') {
    expect(b.sandbox.kind).toBe('unsandboxed_root_opt_out');
    expect(b.launch.chromiumSandbox).toBe(false);
    const refused = await buildBrowserLaunchBaseline({ purpose, env: base, ...(getuid ? { getuid } : {}) });
    expect(refused).toEqual({ ok: false, code: 'BROWSER_BASELINE_UNSANDBOXED_ROOT', purpose });
  } else {
    expect(b.launch.chromiumSandbox).toBe(true);
  }
  return b;
}

describe('real-browser block: never a silent pass (root / CI / platform)', () => {
  it('every uid gets a RUN mode, never a skip (root -> the audited opt-out)', () => {
    expect(realBrowserMode(true)).toBe('root_opt_out');
    expect(realBrowserMode(false)).toBe('sandboxed');
  });
  it('CI=true + root: the root path really builds the opt-out baseline and proves its refusal control (simulated uid 0)', async () => {
    const b = await realBaselineFor('html-to-pdf', true, () => 0);
    expect(b.ok && b.launch.chromiumSandbox).toBe(false);
    if (b.ok) await b.close();
    // control: the non-root path under the same helper is sandboxed
    const n = await realBaselineFor('html-to-pdf', false, () => 10001);
    expect(n.ok && n.launch.chromiumSandbox).toBe(true);
    if (n.ok) await n.close();
  });
  it('the /proc environ check runs on Linux whatever CI says; off Linux it states why', () => {
    expect(procEnvironPlan('linux')).toEqual({ run: true });
    const off = procEnvironPlan('win32');
    expect(off.run).toBe(false);
    expect((off as { reason: string }).reason).toMatch(/needs Linux \/proc/);
  });
  it('source pin: no uid-conditional skip remains in this file (control: the pattern matches the old form)', () => {
    const src = fs.readFileSync(__filename, 'utf8');
    const UID_SKIP = new RegExp(['is', '_?', 'root', '\\s*\\?\\s*it\\.skip'].join(''), 'i');
    expect(UID_SKIP.test(['(is', 'Root ? it.skip : it)'].join(''))).toBe(true);
    expect(UID_SKIP.test(src)).toBe(false);
  });
});

describeChromium('real Chromium under the baseline (synthetic, loopback only)', () => {
  jest.setTimeout(90_000);
  let server: http.Server;
  let port = 0;
  let hits = 0;
  beforeAll(async () => {
    server = http.createServer((_req, res) => { hits += 1; res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as net.AddressInfo).port;
  });
  afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });

  async function launch(extra: Record<string, unknown>, marker: string): Promise<any> {
    return PW.chromium.launch({ headless: true, timeout: 60_000, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, ...extra, args: [...((extra.args as string[]) ?? []), LNA_OFF, `--omnivyra-baseline-test=${marker}`] });
  }

  it(`render class (html-to-pdf, mode=${realBrowserMode(IS_ROOT)}): a remote <img> in setContent HTML never leaves; control: without the proxy it does`, async () => {
    const html = `<!doctype html><html><body><img src="http://127.0.0.1:${port}/logo.png"><img src="https://127.0.0.1:${port}/x.png"></body></html>`;
    const b = await realBaselineFor('html-to-pdf', IS_ROOT);
    if (!b.ok) throw new Error('unreachable: realBaselineFor throws on a refusal');
    let browser: any = null;
    try {
      browser = await launch({ chromiumSandbox: b.launch.chromiumSandbox, env: b.launch.env, proxy: b.launch.proxy, args: [...b.launch.extraArgs] }, randomUUID());
      const page = await browser.newPage();
      const before = hits;
      await page.setContent(html, { waitUntil: 'networkidle', timeout: 20_000 });
      // A plain-HTTP navigation is answered BY THE PROXY (403, refused_method) or fails; it never reaches the listener.
      const nav = await page.goto(`http://127.0.0.1:${port}/direct`, { timeout: 10_000 }).then((r: any) => r?.status() ?? null, () => 'failed');
      expect([403, 'failed']).toContain(nav);
      expect(hits).toBe(before);
      expect(b.egress!.stats().refused).toBeGreaterThan(0);
    } finally { await browser?.close().catch(() => undefined); await b.close(); }
    // FAILING CONTROL: the same page with no proxy reaches the listener.
    const control = await launch({}, randomUUID());
    try {
      const page = await control.newPage();
      const before = hits;
      await page.setContent(html, { waitUntil: 'networkidle', timeout: 20_000 });
      expect(hits).toBeGreaterThan(before);
    } finally { await control.close().catch(() => undefined); }
  });

  it(`the scrubbed env and the sandbox decision are launchable (mode=${realBrowserMode(IS_ROOT)}); on Linux the browser's /proc environ holds no secret (control: the default env does)`, async () => {
    const SENTINEL_KEY = 'OMNIVYRA_BASELINE_SENTINEL_SECRET';
    process.env[SENTINEL_KEY] = 'baseline-sentinel-value';
    const b = await realBaselineFor('rpa-env-probe', IS_ROOT);
    if (!b.ok) throw new Error('unreachable: realBaselineFor throws on a refusal');
    expect(b.launch.env[SENTINEL_KEY]).toBeUndefined();
    const markerA = randomUUID();
    const markerB = randomUUID();
    let scrubbed: any = null;
    let inherited: any = null;
    try {
      scrubbed = await launch({ chromiumSandbox: b.launch.chromiumSandbox, env: b.launch.env, proxy: b.launch.proxy, args: [...b.launch.extraArgs] }, markerA);
      expect(scrubbed.isConnected()).toBe(true);
      await (await scrubbed.newPage()).setContent('<p>ok</p>');
      const plan = procEnvironPlan(process.platform);
      if (plan.run === false) {
        // Never reached on Linux (procEnvironPlan('linux') is always run, pinned above), so CI on Linux cannot skip.
        console.info(`[browserSecurityLaunchBaseline] /proc environ check SKIPPED: ${(plan as { reason: string }).reason}`);
        return;
      }
      inherited = await launch({ chromiumSandbox: b.launch.chromiumSandbox }, markerB);
      await (await inherited.newPage()).setContent('<p>ok</p>');
      const environOf = (marker: string): string[] => {
        const out: string[] = [];
        for (const pid of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
          try {
            if (!fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes(`--omnivyra-baseline-test=${marker}`)) continue;
            out.push(fs.readFileSync(`/proc/${pid}/environ`, 'utf8'));
          } catch { /* gone or not readable */ }
        }
        return out;
      };
      const a = environOf(markerA);
      const c = environOf(markerB);
      expect(a.length).toBeGreaterThan(0);
      for (const e of a) {
        const keys = e.split('\0').filter(Boolean).map((kv) => kv.slice(0, kv.indexOf('=')));
        expect(keys).not.toContain(SENTINEL_KEY);
        expect(keys.filter((k) => /SUPABASE|REDIS|ENCRYPTION|SECRET|TOKEN|NODE_OPTIONS|LD_PRELOAD/.test(k))).toEqual([]);
      }
      expect(c.length).toBeGreaterThan(0);
      expect(c.some((e) => e.includes(`${SENTINEL_KEY}=`))).toBe(true);
    } finally {
      delete process.env[SENTINEL_KEY];
      await scrubbed?.close().catch(() => undefined);
      await inherited?.close().catch(() => undefined);
      await b.close();
    }
  });
});
