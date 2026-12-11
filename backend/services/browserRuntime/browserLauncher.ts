/**
 * The ONE place an automation (worker) Playwright Chromium is launched and torn down.
 * Not the only Chromium in the codebase: the web app's report PDF export
 * (backend/services/export/htmlToPdfRenderer.ts) launches its own, deliberately
 * outside this gate (see the note there and in browserRuntimeEnv.ts).
 *
 * Every browser launch site in the worker goes through launchBrowser(), so the
 * whole fleet gets the same:
 *   (a) runtime gate   - refuses (BROWSER_RUNTIME_REFUSED) unless this process is
 *                        the worker image (browserRuntimeEnv.ts);
 *   (b) container args - see CONTAINER_CHROMIUM_ARGS below;
 *   (c) launch timeout - bounded, Playwright kills the half-started process on expiry;
 *   (d) registry       - every open browser is tracked until it disconnects;
 *   (e) shutdown       - closeAllBrowsers() closes gracefully, then force-kills;
 *   (f) cleanup        - releaseBrowserResources() closes page/context/browser and
 *                        never throws, even when a close() throws or hangs.
 *
 * Signals: Playwright by default installs its OWN SIGINT/SIGTERM/SIGHUP handlers
 * (playwright-core/lib/server/utils/processLauncher.js). Its SIGTERM handler closes
 * every browser the moment the signal arrives - before the worker's bounded drain
 * has let in-flight jobs finish - and its SIGINT handler closes them and then calls
 * process.exit(130), cutting the worker's drain short. The worker owns shutdown
 * (backend/workers/main.ts), so those handlers are disabled here and the worker
 * calls closeAllBrowsers() after its drain. Playwright's process 'exit' handler
 * (kill every launched browser on exit) cannot be disabled and stays as a backstop.
 *
 * Pure at module load: no Playwright import until a launch is requested.
 */
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import {
  BROWSER_SANDBOX_REFUSED,
  SANDBOX_PROBE_RETRY_MS,
  UNSANDBOXED_OPT_OUT_ENV,
  isChromiumSandboxStartFailure,
  launcherSandboxDecision,
  needsNamespaceProbe,
  probeUserNamespaceCapability,
  type BrowserSandboxRefusalReason,
  type ExecFileLike,
  type LauncherSandboxDecision,
  type SandboxCapability,
} from './browserSandbox';
import type { Browser } from 'playwright';
import { BROWSER_RUNTIME_REFUSED, browserRuntimeDecision } from './browserRuntimeEnv';
import { withWorkerSignalOwnership } from '../playwrightLaunchOptions';
import { processHealthRefusal, readProcessHealth, type ProcessHealth } from './processHealth';
import { settleWithin, type Settled } from './settleWithin';
import { scrubbedBrowserEnv } from '../browserSecurity/launchBaseline';

/**
 * Chromium switches for the worker container. Each candidate was evaluated:
 *
 *  --disable-dev-shm-usage  ADOPTED. Docker's default /dev/shm is 64 MB; Chromium
 *                           puts renderer<->browser shared memory there and crashes
 *                           tabs ("Aw, Snap" / target closed) on large pages when it
 *                           fills. With the switch it uses /tmp instead. Cost: none
 *                           measurable for our page sizes. (The soak harness has a
 *                           small --shm-size run that measures the hypothesis.)
 *  --disable-gpu            ADOPTED. The container has no GPU; headless Chromium
 *                           otherwise probes GPU initialisation and falls back to
 *                           SwiftShader. Harmless for headless page work and PDF,
 *                           and already used by htmlToPdfRenderer.
 *  --no-sandbox             NEVER ADDED BY HAND. The sandbox is decided per launch by
 *                           browserSandbox.ts (BROWSER-ROOT-1) and passed as
 *                           `chromiumSandbox`: ON for a non-root process (on Linux only
 *                           when unprivileged user namespaces are usable, else the launch
 *                           is REFUSED); OFF as root (Chromium refuses its sandbox as
 *                           uid 0 - the image today, logged once) unless
 *                           OMNIVYRA_BROWSER_REQUIRE_SANDBOX=true, which refuses root;
 *                           OFF for any uid with the audited opt-out
 *                           OMNIVYRA_BROWSER_ALLOW_UNSANDBOXED_ROOT=true (rollback lever).
 *                           With chromiumSandbox=false Playwright appends --no-sandbox itself.
 *  --no-zygote              REJECTED. "Zygote could not fork" is a symptom: fork()
 *                           failing with EAGAIN because the container ran out of
 *                           pids/threads (see the zombie analysis in the soak
 *                           harness). Removing the zygote moves the same fork into
 *                           the browser process; it does not create pids.
 *  --single-process         REJECTED. Unsupported by Chromium, a renderer crash takes
 *                           the whole browser down, and it is known to hang on
 *                           close - the opposite of what a long-lived worker needs.
 */
export const CONTAINER_CHROMIUM_ARGS: readonly string[] = Object.freeze([
  '--disable-dev-shm-usage',
  '--disable-gpu',
]);

export const DEFAULT_LAUNCH_TIMEOUT_MS = 60_000;
export const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;

/**
 * An inert switch Chromium ignores, carrying the registry id. It is how a hung
 * browser's process is found in /proc for a force-kill: Playwright's public
 * Browser API does not expose the pid of a launched browser.
 */
export const BROWSER_MARKER_SWITCH = '--omnivyra-browser-id=';

export class BrowserRuntimeRefusedError extends Error {
  readonly code = BROWSER_RUNTIME_REFUSED;
  constructor(readonly reason: string, readonly purpose: string) {
    super(`${BROWSER_RUNTIME_REFUSED}: ${reason} (purpose=${purpose})`);
    this.name = 'BrowserRuntimeRefusedError';
  }
}

export function isBrowserRuntimeRefused(err: unknown): err is BrowserRuntimeRefusedError {
  return Boolean(err) && (err as { code?: unknown }).code === BROWSER_RUNTIME_REFUSED;
}

/** BROWSER-ROOT-1: the sandbox decision refused this launch. Thrown before Playwright is imported or spawned. */
export class BrowserSandboxRefusedError extends Error {
  readonly code = BROWSER_SANDBOX_REFUSED;
  constructor(readonly reason: string, readonly detail: string, readonly purpose: string) {
    super(`${BROWSER_SANDBOX_REFUSED}: ${reason} (purpose=${purpose}): ${detail}`);
    this.name = 'BrowserSandboxRefusedError';
  }
}

export function isBrowserSandboxRefused(err: unknown): err is BrowserSandboxRefusedError {
  return Boolean(err) && (err as { code?: unknown }).code === BROWSER_SANDBOX_REFUSED;
}

/**
 * The launch options this module actually passes - a structural subset of Playwright's
 * `LaunchOptions` (playwright-core types.d.ts), declared locally because the repository's
 * stand-in `backend/types/playwright.d.ts` (which shadows the real package in the full
 * backend/worker programs) exports only chromium/Browser/Page. Every field below exists
 * with the same name and type on the real `LaunchOptions`, so an object of this type is
 * assignable to it.
 */
export interface BrowserLaunchProxy {
  server: string;
  bypass?: string;
  username?: string;
  password?: string;
}
export interface BrowserLaunchOptions {
  headless: boolean;
  chromiumSandbox: boolean;
  timeout: number;
  handleSIGINT: boolean;
  handleSIGTERM: boolean;
  handleSIGHUP: boolean;
  args: string[];
  proxy?: BrowserLaunchProxy;
  /**
   * BROWSER-ENV-1: the browser child's environment. Always set (Playwright's default is the whole process.env): the
   * scrubbed allow-list from launchBaseline.scrubbedBrowserEnv - PATH, HOME, TMPDIR, LANG (+ the Windows loader keys on
   * win32 only). No secret ever reaches Chromium; Playwright itself still runs in the worker with the full env.
   */
  env: Record<string, string>;
}

type ChromiumLike = { launch: (options?: BrowserLaunchOptions) => Promise<Browser> };
export type PlaywrightLike = { chromium?: ChromiumLike | null } | null | undefined;

export interface LaunchBrowserOptions {
  /** Short label for logs and the registry (e.g. 'rpa-script'). */
  purpose: string;
  /** An already-loaded playwright module; when absent it is imported lazily. */
  playwright?: PlaywrightLike;
  timeoutMs?: number;
  /** Additional switches (e.g. the soak harness's dead proxy). Appended after the defaults. */
  extraArgs?: readonly string[];
  proxy?: BrowserLaunchProxy;
}

interface OpenBrowser {
  id: string;
  purpose: string;
  browser: Browser;
  launchedAt: number;
}

const registry = new Map<string, OpenBrowser>();

type LauncherDeps = {
  procRoot: string;
  platform: NodeJS.Platform;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  /** process.getuid; null where it does not exist (Windows). */
  getuid: (() => number) | null;
  /** Runs the namespace probe asynchronously (browserSandbox.probeUserNamespaceCapability). */
  execFile: ExecFileLike;
  /** Clock for the failed-probe retry window. */
  now: () => number;
};
const realDeps = (): LauncherDeps => ({
  procRoot: '/proc',
  platform: process.platform,
  kill: (pid, signal) => { process.kill(pid, signal); },
  getuid: typeof process.getuid === 'function' ? () => (process.getuid as () => number)() : null,
  execFile: execFile as unknown as ExecFileLike,
  now: () => Date.now(),
});
let deps: LauncherDeps = realDeps();
let envOverrideForTests: Record<string, string | undefined> | null = null;
/**
 * The namespace probe's last answer. ok:true is kept for the process lifetime (a property of the container); a
 * failure is kept only SANDBOX_PROBE_RETRY_MS, then probed again (a transient failure must not disable the sandbox
 * for good). Never set on root or with the opt-out: those never probe.
 */
let sandboxCapability: { cap: SandboxCapability; at: number } | null = null;
let sandboxProbeInFlight: Promise<void> | null = null;
const loggedUnsandboxedKinds = new Set<string>();
const NOT_PROBED: SandboxCapability = { ok: false, unprobed: true, detail: 'the namespace probe has not run yet (launchBrowser / prepareBrowserSandbox run it)' };

const sandboxEnv = () => envOverrideForTests ?? process.env;

/**
 * Run the namespace probe if this process needs it and has no usable answer: never on root, never with the opt-out,
 * never again after ok:true, again after a failure only once SANDBOX_PROBE_RETRY_MS has passed. Async and bounded
 * (execFile with a timeout): the event loop is never blocked. Concurrent callers share one probe. Never rejects.
 * launchBrowser awaits it; a caller that builds options itself (the soak harness's raw path) awaits it first.
 */
export async function prepareBrowserSandbox(): Promise<void> {
  if (!needsNamespaceProbe({ getuid: deps.getuid, env: sandboxEnv(), platform: deps.platform })) return;
  if (sandboxCapability) {
    if (sandboxCapability.cap.ok === true) return;
    if (deps.now() - sandboxCapability.at < SANDBOX_PROBE_RETRY_MS) return;
  }
  if (!sandboxProbeInFlight) {
    sandboxProbeInFlight = probeUserNamespaceCapability(deps.execFile)
      .then((cap) => { sandboxCapability = { cap, at: deps.now() }; })
      .finally(() => { sandboxProbeInFlight = null; });
  }
  await sandboxProbeInFlight;
}

/**
 * BROWSER-ROOT-1: this process's sandbox decision (the test env override, else process.env). See browserSandbox.ts.
 * SYNC: it reads the probe's last answer and never spawns; an unprobed non-root Linux process is refused.
 * Exported so the soak harness and diagnostics report the same decision the launcher applies.
 */
export function launchSandboxDecision(): LauncherSandboxDecision {
  return launcherSandboxDecision({
    getuid: deps.getuid,
    env: sandboxEnv(),
    platform: deps.platform,
    capability: () => (sandboxCapability ? sandboxCapability.cap : NOT_PROBED),
  });
}

export type BrowserSandboxStatus =
  | { kind: Exclude<LauncherSandboxDecision['kind'], 'refused'> }
  | { kind: 'refused'; reason: BrowserSandboxRefusalReason }
  | { kind: 'unprobed' };

/**
 * The source of the omnivyra_browser_sandbox posture gauge on the TOKEN-GATED /metrics (healthServer.ts
 * WORKER_POSTURE_GAUGES; G R2-1 - never the public /health): CLOSED values only - the decision kind and, when refused,
 * the reason code. Never the detail text (it carries probe stderr), the uid or any env value. 'unprobed' = a non-root
 * Linux worker that has not launched a browser yet. Never spawns anything.
 */
export function browserSandboxStatus(): BrowserSandboxStatus {
  if (!sandboxCapability && needsNamespaceProbe({ getuid: deps.getuid, env: sandboxEnv(), platform: deps.platform })) {
    const d = launcherSandboxDecision({ getuid: deps.getuid, env: sandboxEnv(), platform: deps.platform, capability: () => ({ ok: true }) });
    if (d.kind !== 'refused') return { kind: 'unprobed' };
  }
  const d = launchSandboxDecision();
  return d.kind === 'refused' ? { kind: 'refused', reason: d.reason } : { kind: d.kind };
}

/** The exact options every launch uses. Exported so tests and the soak harness see the same thing. */
export function buildLaunchOptions(id: string, opts: Omit<LaunchBrowserOptions, 'purpose' | 'playwright'> = {}): BrowserLaunchOptions {
  // BROWSER-ROOT-1: a refused sandbox decision throws here too, so no caller (the soak harness's raw path included)
  // can build launch options that bypass it.
  const sandbox = launchSandboxDecision();
  if (sandbox.kind === 'refused') throw new BrowserSandboxRefusedError(sandbox.reason, sandbox.detail, 'build-launch-options');
  const timeout = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_LAUNCH_TIMEOUT_MS;
  // The three handleSIG* flags come from the ONE shared source
  // (backend/services/playwrightLaunchOptions.ts, GI-NEW-1), applied last so
  // nothing above can re-enable Playwright's own signal handlers.
  return withWorkerSignalOwnership({
    headless: true,
    chromiumSandbox: sandbox.chromiumSandbox,
    timeout,
    args: [...CONTAINER_CHROMIUM_ARGS, ...(opts.extraArgs ?? []), `${BROWSER_MARKER_SWITCH}${id}`],
    ...(opts.proxy ? { proxy: opts.proxy } : {}),
    // BROWSER-ENV-1: an explicit allow-list env for EVERY launch (all launch sites come through here)
    env: scrubbedBrowserEnv(),
  });
}

async function importPlaywright(): Promise<PlaywrightLike> {
  // Runtime-only import (same technique as rpaEnv.ts) so web bundles never pull playwright in.
  const importer = new Function('specifier', 'return import(specifier);') as (s: string) => Promise<PlaywrightLike>;
  return importer('playwright');
}

/**
 * Launch a headless Chromium. Throws BrowserRuntimeRefusedError (code
 * BROWSER_RUNTIME_REFUSED) outside the worker runtime - before anything is
 * imported or spawned, so a refusal is always "not attempted".
 */
/**
 * The launcher's runtime decision (the test override, else process.env). Exported so
 * a caller can refuse BEFORE it imports Playwright (rpaEnv's probe does).
 */
export function browserLaunchDecision(): ReturnType<typeof browserRuntimeDecision> {
  return browserRuntimeDecision(envOverrideForTests ?? process.env);
}

export async function launchBrowser(opts: LaunchBrowserOptions): Promise<Browser> {
  const decision = browserLaunchDecision();
  if (decision.allowed !== true) {
    throw new BrowserRuntimeRefusedError((decision as { reason: string }).reason, opts.purpose);
  }
  // C10: refuse (NOT attempted) under process pressure - pids near the cgroup limit or a pile of zombies - so a
  // recurrence of the 2026-11-27 crash-loop is a visible, recoverable "engine unavailable", not a silent crash.
  // Only positive evidence refuses; an unreadable /proc or cgroup never does (processHealth.ts).
  let pressure: string | null = null;
  try { pressure = processHealthRefusal((processHealthReaderForTests ?? readProcessHealth)()); } catch { pressure = null; }
  // G-FLOW N-6: a fallback that needs no /proc - this process's own registry of open browsers
  if (!pressure && registry.size >= MAX_OPEN_BROWSERS) pressure = 'process_health:open_browsers';
  if (pressure) {
    console.warn(`[browserRuntime] launch refused: ${pressure} (purpose=${opts.purpose}, open=${registry.size})`);
    throw new BrowserRuntimeRefusedError(pressure, opts.purpose);
  }
  // BROWSER-ROOT-1: refused BEFORE Playwright is imported, so a refusal is always "not attempted".
  await prepareBrowserSandbox();
  const sandbox = launchSandboxDecision();
  if (sandbox.kind === 'refused') throw new BrowserSandboxRefusedError(sandbox.reason, sandbox.detail, opts.purpose);
  if (sandbox.chromiumSandbox === false && !loggedUnsandboxedKinds.has(sandbox.kind)) {
    loggedUnsandboxedKinds.add(sandbox.kind);
    console.warn(`[browserRuntime] BROWSER-ROOT-1: Chromium launches WITHOUT its sandbox (${sandbox.kind}, uid=${sandbox.uid}, first purpose=${opts.purpose}); logged once per process`);
  }
  const pw = opts.playwright ?? (await importPlaywright());
  const chromium = pw?.chromium;
  if (!chromium || typeof chromium.launch !== 'function') {
    throw new Error('PLAYWRIGHT_MODULE_MISSING_CHROMIUM');
  }
  const id = randomUUID();
  // buildLaunchOptions already applies the flags; the wrap here is idempotent and
  // keeps this direct launch visible to the signal-ownership scan
  // (backend/tests/unit/playwrightSignalOwnership.test.ts).
  const options = buildLaunchOptions(id, opts);
  let browser: Browser;
  try {
    browser = await chromium.launch(withWorkerSignalOwnership(options));
  } catch (err) {
    // BROWSER-ROOT-1: the probe passed but Chromium still could not start its sandbox (e.g. a seccomp or LSM rule the
    // probe does not exercise). Same coded refusal as a failed probe, and the probe answer is invalidated so the next
    // launches refuse early until the retry window - never a silent downgrade.
    const message = String((err as { message?: unknown })?.message ?? err);
    if (options.chromiumSandbox === true && isChromiumSandboxStartFailure(message)) {
      const first = message.split('\n').find((l) => isChromiumSandboxStartFailure(l)) ?? message.split('\n')[0];
      const detail = `Chromium could not start its sandbox (${first.trim().slice(0, 200)}); the rollback is ${UNSANDBOXED_OPT_OUT_ENV}=true`;
      if (needsNamespaceProbe({ getuid: deps.getuid, env: sandboxEnv(), platform: deps.platform })) {
        sandboxCapability = { cap: { ok: false, detail: 'Chromium reported no usable sandbox' }, at: deps.now() };
      }
      throw new BrowserSandboxRefusedError('sandbox_unavailable', detail, opts.purpose);
    }
    throw err;
  }
  registry.set(id, { id, purpose: opts.purpose, browser, launchedAt: Date.now() });
  const b = browser as unknown as { on?: (event: string, fn: () => void) => unknown };
  if (typeof b.on === 'function') {
    b.on('disconnected', () => { registry.delete(id); });
  }
  return browser;
}

/** Number of browsers launched through this module that are still open. */
export function openBrowserCount(): number {
  return registry.size;
}

/** Safe registry snapshot for diagnostics. */
export function openBrowserSummary(): Array<{ id: string; purpose: string; age_ms: number }> {
  const now = Date.now();
  return [...registry.values()].map((e) => ({ id: e.id, purpose: e.purpose, age_ms: now - e.launchedAt }));
}

function entryFor(browser: unknown): OpenBrowser | undefined {
  for (const e of registry.values()) if (e.browser === browser) return e;
  return undefined;
}

/** Pids whose command line carries this browser's marker (Linux /proc only). */
export function findMarkedPids(id: string): number[] {
  if (deps.platform !== 'linux') return [];
  const needle = `${BROWSER_MARKER_SWITCH}${id}`;
  let names: string[];
  try { names = fs.readdirSync(deps.procRoot); } catch { return []; }
  const pids: number[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmd = fs.readFileSync(path.join(deps.procRoot, name, 'cmdline'), 'utf8');
      if (cmd.split('\0').includes(needle)) pids.push(Number(name));
    } catch { /* process exited between readdir and read */ }
  }
  return pids;
}

/**
 * SIGKILL the browser's whole process group. Playwright spawns Chromium with
 * `detached: true` on Linux, so the browser process leads its own group and the
 * zygote/renderers are in it. Returns how many groups were signalled.
 */
function forceKill(entry: OpenBrowser): number {
  let killed = 0;
  for (const pid of findMarkedPids(entry.id)) {
    try {
      deps.kill(-pid, 'SIGKILL');
      killed += 1;
    } catch {
      try { deps.kill(pid, 'SIGKILL'); killed += 1; } catch { /* already gone */ }
    }
  }
  return killed;
}


export type BrowserCloseOutcome = 'closed' | 'force_killed' | 'failed';

/**
 * Close one browser within `timeoutMs`; if close() throws or hangs, force-kill
 * its process group. Never throws. Always removes the registry entry.
 */
export async function closeBrowserWithin(browser: Browser | null | undefined, timeoutMs = DEFAULT_CLOSE_TIMEOUT_MS): Promise<BrowserCloseOutcome> {
  if (!browser) return 'closed';
  const entry = entryFor(browser);
  const result = await settleWithin(() => browser.close(), timeoutMs);
  if (entry) registry.delete(entry.id);
  if (result === 'ok') return 'closed';
  const killed = entry ? forceKill(entry) : 0;
  if (killed > 0) {
    console.warn(`[browserRuntime] browser close ${result} - force-killed (purpose=${entry?.purpose})`);
    return 'force_killed';
  }
  // Nothing left to kill: a close() that rejects on an already-crashed browser is not a leak.
  const connected = (browser as unknown as { isConnected?: () => boolean }).isConnected;
  if (result === 'error' && typeof connected === 'function' && connected.call(browser) === false) return 'closed';
  console.warn(`[browserRuntime] browser close ${result} and no process found to kill (purpose=${entry?.purpose ?? 'unregistered'})`);
  return 'failed';
}

export interface CloseAllOutcome {
  total: number;
  closed: number;
  force_killed: number;
  failed: number;
}

/**
 * Shutdown: close every registered browser concurrently, each bounded by
 * `timeoutMs`, force-killing whatever does not close. Never throws.
 */
export async function closeAllBrowsers(timeoutMs = DEFAULT_CLOSE_TIMEOUT_MS): Promise<CloseAllOutcome> {
  const entries = [...registry.values()];
  const outcomes = await Promise.all(entries.map((e) => closeBrowserWithin(e.browser, timeoutMs)));
  const out: CloseAllOutcome = { total: entries.length, closed: 0, force_killed: 0, failed: 0 };
  for (const o of outcomes) out[o] += 1;
  if (entries.length > 0) console.info('[browserRuntime] closeAllBrowsers', out);
  return out;
}

/**
 * Synchronous last resort for a hard-exit path that cannot await: SIGKILL every
 * registered browser's process group. Returns the number of groups signalled.
 */
export function forceKillAllBrowsersSync(): number {
  let killed = 0;
  for (const entry of [...registry.values()]) {
    killed += forceKill(entry);
    registry.delete(entry.id);
  }
  return killed;
}

type Closable = { close: () => Promise<unknown> } | null | undefined;

export interface ReleaseOutcome {
  page: Settled | 'none';
  context: Settled | 'none';
  browser: BrowserCloseOutcome | 'none';
}

/**
 * Close page, then context, then browser - each bounded, each independent:
 * a page.close() that throws or hangs never prevents the browser close, and
 * a browser that will not close is force-killed. Never throws; use it in
 * `finally`.
 */
export async function releaseBrowserResources(
  targets: { page?: Closable; context?: Closable; browser?: Browser | null },
  timeoutMs = DEFAULT_CLOSE_TIMEOUT_MS,
): Promise<ReleaseOutcome> {
  const out: ReleaseOutcome = { page: 'none', context: 'none', browser: 'none' };
  const { page, context, browser } = targets;
  if (page) out.page = await settleWithin(() => page.close(), timeoutMs);
  if (context) out.context = await settleWithin(() => context.close(), timeoutMs);
  if (browser) out.browser = await closeBrowserWithin(browser, timeoutMs);
  return out;
}

/** Test-only: replace the runtime env the gate reads (null restores process.env). */
/** G-FLOW N-6: at most this many browsers open in one process, whatever /proc says (it may be unreadable). */
export const MAX_OPEN_BROWSERS = 8;

let processHealthReaderForTests: (() => ProcessHealth) | null = null;
/** Tests only (C10): the process-health reader launchBrowser consults (null = the real /proc + cgroup read). */
export function __setProcessHealthReaderForTests(fn: (() => ProcessHealth) | null): void {
  processHealthReaderForTests = fn;
}

export function __setBrowserRuntimeEnvForTests(env: Record<string, string | undefined> | null): void {
  envOverrideForTests = env;
}

/** Test-only: replace /proc root, platform and the kill function (null restores the real ones). */
export function __setLauncherDepsForTests(partial: Partial<LauncherDeps> | null): void {
  deps = partial ? { ...realDeps(), ...partial } : realDeps();
  sandboxCapability = null;
  sandboxProbeInFlight = null;
  loggedUnsandboxedKinds.clear();
}

/** Test-only: forget every registered browser without closing it. */
export function __resetBrowserRegistryForTests(): void {
  registry.clear();
}
