/**
 * BROWSER-ROOT-1: the worker Chromium's sandbox decision (backend/services/browserRuntime/browserSandbox.ts) and the
 * launcher wiring (browserLauncher.ts buildLaunchOptions / launchBrowser / prepareBrowserSandbox / browserSandboxStatus).
 *
 * No browser is started: a fake playwright module is injected, the uid is injected, the namespace probe's execFile is
 * a fake, and the retry clock is injected. Every refusal is paired with a control showing the same setup launches
 * when the one input that causes the refusal is changed.
 */
import {
  BROWSER_SANDBOX_REFUSED,
  REQUIRE_SANDBOX_ENV,
  SANDBOX_PROBE_RETRY_MS,
  UNSANDBOXED_OPT_OUT_ENV,
  USERNS_PROBE_ARGS,
  USERNS_PROBE_CMD,
  USERNS_PROBE_COMMAND_LINE,
  USERNS_PROBE_TIMEOUT_MS,
  isChromiumSandboxStartFailure,
  launcherSandboxDecision,
  needsNamespaceProbe,
  probeUserNamespaceCapability,
  type LauncherSandboxInput,
  type SandboxCapability,
} from '../../services/browserRuntime/browserSandbox';
import {
  BrowserSandboxRefusedError,
  browserSandboxStatus,
  buildLaunchOptions,
  isBrowserRuntimeRefused,
  isBrowserSandboxRefused,
  launchBrowser,
  launchSandboxDecision,
  openBrowserCount,
  prepareBrowserSandbox,
  __resetBrowserRegistryForTests,
  __setBrowserRuntimeEnvForTests,
  __setLauncherDepsForTests,
} from '../../services/browserRuntime/browserLauncher';
import { UNSANDBOXED_ROOT_OPT_OUT_ENV, assessLaunchConformance, browserSandboxDecision } from '../../services/browserSecurity/launchBaseline';
import * as rpaEnv from '../../services/rpaWorker/rpaEnv';

const ROOT = () => 0;
const NON_ROOT = () => 10001;
const CAPABLE: SandboxCapability = { ok: true };
const BLOCKED: SandboxCapability = { ok: false, detail: 'unshare exited 1: unshare: write failed /proc/self/uid_map: Operation not permitted' };
const WORKER = { OMNIVYRA_BROWSER_RUNTIME: 'worker' };
const PROBE_LINE = 'unshare --user --map-root-user --pid --net --fork true';

function decide(over: Partial<LauncherSandboxInput> & { cap?: SandboxCapability } = {}) {
  const capability = jest.fn(() => over.cap ?? CAPABLE);
  const d = launcherSandboxDecision({
    getuid: over.getuid === undefined ? NON_ROOT : over.getuid,
    env: over.env ?? {},
    platform: over.platform ?? 'linux',
    capability: over.capability ?? capability,
  });
  return { d, capability };
}

describe('launcherSandboxDecision (pure)', () => {
  it('non-root Linux with usable namespaces: sandbox ON, the capability asked exactly once', () => {
    const { d, capability } = decide();
    expect(d).toEqual({ kind: 'sandboxed', chromiumSandbox: true, uid: 10001 });
    expect(capability).toHaveBeenCalledTimes(1);
  });

  it('non-root Linux, namespaces blocked: REFUSED sandbox_unavailable naming the rollback (never a silent downgrade)', () => {
    const { d } = decide({ cap: BLOCKED });
    expect(d).toMatchObject({ kind: 'refused', reason: 'sandbox_unavailable' });
    expect((d as { detail: string }).detail).toContain('uid_map');
    expect((d as { detail: string }).detail).toContain(`${UNSANDBOXED_OPT_OUT_ENV}=true`);
  });

  it('non-root, not Linux: sandbox ON without the Linux capability', () => {
    const { d, capability } = decide({ platform: 'darwin', cap: BLOCKED });
    expect(d).toEqual({ kind: 'sandboxed', chromiumSandbox: true, uid: 10001 });
    expect(capability).not.toHaveBeenCalled();
  });

  it('no getuid (Windows dev): sandbox ON, no capability', () => {
    const { d, capability } = decide({ getuid: null, platform: 'win32' });
    expect(d).toEqual({ kind: 'sandboxed', chromiumSandbox: true, uid: null });
    expect(capability).not.toHaveBeenCalled();
  });

  it('root (today\'s image), nothing set: sandbox OFF as today (legacy), no capability', () => {
    const { d, capability } = decide({ getuid: ROOT });
    expect(d).toEqual({ kind: 'unsandboxed_legacy_root', chromiumSandbox: false, uid: 0 });
    expect(capability).not.toHaveBeenCalled();
  });

  it('root with the sandbox REQUIRED: fail closed with a clear reason; CONTROL: require=false / empty keeps the legacy path', () => {
    const { d } = decide({ getuid: ROOT, env: { [REQUIRE_SANDBOX_ENV]: 'true' } });
    expect(d).toMatchObject({ kind: 'refused', reason: 'root_sandbox_required' });
    expect((d as { detail: string }).detail).toMatch(/uid 0/);
    expect(decide({ getuid: ROOT, env: { [REQUIRE_SANDBOX_ENV]: 'false' } }).d.kind).toBe('unsandboxed_legacy_root');
    expect(decide({ getuid: ROOT, env: { [REQUIRE_SANDBOX_ENV]: '' } }).d.kind).toBe('unsandboxed_legacy_root');
  });

  it.each(['TRUE', '1', 'yes', ' true'])('a REQUIRE value that is not exactly true/false (%p) is REFUSED as invalid, never ignored', (v) => {
    expect(decide({ getuid: ROOT, env: { [REQUIRE_SANDBOX_ENV]: v } }).d).toMatchObject({ kind: 'refused', reason: 'sandbox_config_invalid' });
    expect(decide({ env: { [REQUIRE_SANDBOX_ENV]: v } }).d).toMatchObject({ kind: 'refused', reason: 'sandbox_config_invalid' });
  });

  it('non-root with require=true and a usable sandbox: ON (require only forbids the unsandboxed paths)', () => {
    expect(decide({ env: { [REQUIRE_SANDBOX_ENV]: 'true' } }).d).toEqual({ kind: 'sandboxed', chromiumSandbox: true, uid: 10001 });
    expect(decide({ env: { [REQUIRE_SANDBOX_ENV]: 'true' }, cap: BLOCKED }).d).toMatchObject({ kind: 'refused', reason: 'sandbox_unavailable' });
  });

  it('the opt-out (exactly true) keeps today\'s behaviour for ANY uid - the rollback lever - and skips the capability', () => {
    const asRoot = decide({ getuid: ROOT, env: { [UNSANDBOXED_OPT_OUT_ENV]: 'true' } });
    expect(asRoot.d).toEqual({ kind: 'unsandboxed_opt_out', chromiumSandbox: false, uid: 0 });
    const nonRoot = decide({ env: { [UNSANDBOXED_OPT_OUT_ENV]: 'true' }, cap: BLOCKED });
    expect(nonRoot.d).toEqual({ kind: 'unsandboxed_opt_out', chromiumSandbox: false, uid: 10001 });
    expect(nonRoot.capability).not.toHaveBeenCalled();
    expect(decide({ getuid: () => { throw new Error('x'); }, env: { [UNSANDBOXED_OPT_OUT_ENV]: 'true' } }).d)
      .toEqual({ kind: 'unsandboxed_opt_out', chromiumSandbox: false, uid: null });
  });

  // G F-5: a malformed opt-out is refused like a malformed REQUIRE - a typo is never silently "not an opt-out".
  it.each(['TRUE', 'True', '1', 'yes', 'true '])('an opt-out value that is not exactly true/false (%p) is REFUSED as invalid (root and non-root)', (v) => {
    const r = decide({ getuid: ROOT, env: { [UNSANDBOXED_OPT_OUT_ENV]: v } }).d;
    expect(r).toMatchObject({ kind: 'refused', reason: 'sandbox_config_invalid' });
    expect((r as { detail: string }).detail).toContain(UNSANDBOXED_OPT_OUT_ENV);
    expect(decide({ env: { [UNSANDBOXED_OPT_OUT_ENV]: v } }).d).toMatchObject({ kind: 'refused', reason: 'sandbox_config_invalid' });
  });
  it('CONTROL: opt-out unset, empty or exactly false is simply "no opt-out"', () => {
    for (const v of [undefined, '', 'false']) {
      expect(decide({ env: { [UNSANDBOXED_OPT_OUT_ENV]: v } }).d.kind).toBe('sandboxed');
      expect(decide({ getuid: ROOT, env: { [UNSANDBOXED_OPT_OUT_ENV]: v } }).d.kind).toBe('unsandboxed_legacy_root');
    }
  });

  it('opt-out AND require both true: REFUSED as a conflict (on root and non-root)', () => {
    const env = { [UNSANDBOXED_OPT_OUT_ENV]: 'true', [REQUIRE_SANDBOX_ENV]: 'true' };
    expect(decide({ getuid: ROOT, env }).d).toMatchObject({ kind: 'refused', reason: 'sandbox_config_conflict' });
    expect(decide({ env }).d).toMatchObject({ kind: 'refused', reason: 'sandbox_config_conflict' });
  });

  it.each([
    ['throws', () => { throw new Error('no'); }],
    ['NaN', () => Number.NaN],
    ['negative', () => -1],
    ['fractional', () => 1.5],
  ])('an unreadable uid (%s) is REFUSED', (_n, getuid) => {
    expect(decide({ getuid: getuid as () => number }).d).toMatchObject({ kind: 'refused', reason: 'uid_unreadable' });
  });

  it('needsNamespaceProbe: only a non-root Linux process without the opt-out', () => {
    const base = { getuid: NON_ROOT, env: {}, platform: 'linux' as const };
    expect(needsNamespaceProbe(base)).toBe(true);
    expect(needsNamespaceProbe({ ...base, getuid: ROOT })).toBe(false);
    expect(needsNamespaceProbe({ ...base, getuid: null })).toBe(false);
    expect(needsNamespaceProbe({ ...base, platform: 'darwin' })).toBe(false);
    expect(needsNamespaceProbe({ ...base, env: { [UNSANDBOXED_OPT_OUT_ENV]: 'true' } })).toBe(false);
    expect(needsNamespaceProbe({ ...base, getuid: () => { throw new Error('x'); } })).toBe(false);
  });

  it('the opt-out env name is the baseline\'s audited opt-out (one switch, not two)', () => {
    expect(UNSANDBOXED_OPT_OUT_ENV).toBe(UNSANDBOXED_ROOT_OPT_OUT_ENV);
  });

  it('agrees with the baseline wherever the baseline launches (non-root sandboxed, root opt-out unsandboxed)', () => {
    expect(browserSandboxDecision({ getuid: NON_ROOT, env: {} }).kind).toBe('sandboxed');
    expect(decide().d.kind).toBe('sandboxed');
    expect(browserSandboxDecision({ getuid: ROOT, env: { [UNSANDBOXED_ROOT_OPT_OUT_ENV]: 'true' } })).toMatchObject({ chromiumSandbox: false });
    expect(decide({ getuid: ROOT, env: { [UNSANDBOXED_OPT_OUT_ENV]: 'true' } }).d).toMatchObject({ chromiumSandbox: false });
  });
});

// ── the namespace probe (async, bounded) ─────────────────────────────────────────────────────────────────────────
type Cb = (err: any, stdout: string, stderr: string) => void;
function execFake(behaviour: (cb: Cb) => void) {
  return jest.fn((_cmd: string, _args: readonly string[], _opts: unknown, cb: Cb) => { behaviour(cb); return {}; });
}
const okExec = () => execFake((cb) => setImmediate(() => cb(null, '', '')));
const blockedExec = () => execFake((cb) => setImmediate(() => cb(Object.assign(new Error('Command failed'), { code: 1 }), '', 'unshare: write failed /proc/self/uid_map: Operation not permitted\n')));

describe('probeUserNamespaceCapability', () => {
  it('G F-1: runs exactly `unshare --user --map-root-user --pid --net --fork true` (Chromium\'s namespaces + the uid_map write)', async () => {
    const ex = okExec();
    expect(await probeUserNamespaceCapability(ex as never)).toEqual({ ok: true });
    const [cmd, args, opts] = ex.mock.calls[0] as unknown as [string, string[], { timeout: number; encoding: string }];
    expect([cmd, ...args].join(' ')).toBe(PROBE_LINE);
    expect([USERNS_PROBE_CMD, ...USERNS_PROBE_ARGS].join(' ')).toBe(PROBE_LINE);
    expect(USERNS_PROBE_COMMAND_LINE).toBe(PROBE_LINE);
    // G F-3: bounded - execFile kills it after the timeout.
    expect(opts.timeout).toBe(USERNS_PROBE_TIMEOUT_MS);
    expect(USERNS_PROBE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(USERNS_PROBE_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
  });
  it('non-zero exit: not usable, with the (trimmed) stderr', async () => {
    expect(await probeUserNamespaceCapability(blockedExec() as never))
      .toEqual({ ok: false, detail: `${PROBE_LINE} exited 1: unshare: write failed /proc/self/uid_map: Operation not permitted` });
  });
  it('timeout kill / missing binary / a signal / a throwing spawn: not usable, never rejects', async () => {
    expect(await probeUserNamespaceCapability(execFake((cb) => cb(Object.assign(new Error('x'), { killed: true, signal: 'SIGTERM' }), '', '')) as never))
      .toEqual({ ok: false, detail: `${PROBE_LINE} timed out after ${USERNS_PROBE_TIMEOUT_MS} ms` });
    expect(await probeUserNamespaceCapability(execFake((cb) => cb(Object.assign(new Error('spawn unshare ENOENT'), { code: 'ENOENT' }), '', '')) as never))
      .toEqual({ ok: false, detail: 'unshare could not run: spawn unshare ENOENT' });
    expect(await probeUserNamespaceCapability(execFake((cb) => cb(Object.assign(new Error('x'), { code: null, signal: 'SIGKILL' }), '', '')) as never))
      .toEqual({ ok: false, detail: `${PROBE_LINE} killed by SIGKILL` });
    expect(await probeUserNamespaceCapability(jest.fn(() => { throw new Error('boom'); }) as never)).toEqual({ ok: false, detail: 'unshare could not run: boom' });
  });
  it('G F-3: async - the event loop keeps running while the probe is outstanding', async () => {
    let finish: Cb = () => undefined;
    const p = probeUserNamespaceCapability(execFake((cb) => { finish = cb; }) as never);
    let ticked = false;
    await new Promise<void>((r) => setImmediate(() => { ticked = true; r(); }));
    expect(ticked).toBe(true);
    finish(null, '', '');
    expect(await p).toEqual({ ok: true });
  });
});

describe('isChromiumSandboxStartFailure (G R2-2: the FATAL sandbox signatures only)', () => {
  it.each([
    'browserType.launch: Target page, context or browser has been closed\n[pid=1][err] [1205/120000.000:FATAL:zygote_host_impl_linux.cc(127)] No usable sandbox! ...',
    // Each alternative alone, so dropping any one pattern is caught (mutant-checked).
    'No usable sandbox! Update your kernel or see https://chromium.googlesource.com/chromium/src/+/main/docs/linux/suid_sandbox_development.md',
    '[err] Failed to move to new namespace: PID namespaces supported, Network namespace supported, but failed: errno = Operation not permitted',
    // clone() EPERM alone (no credentials.cc line), so dropping the clone() signature is caught on its own.
    '[pid=7][err] clone() failed: Operation not permitted',
    // G D3-1: the AppArmor / uid_map failure is often logged ONLY as this FATAL credentials.cc line (no clone() line).
    '[pid=7][err] [1205/120000.000:FATAL:credentials.cc(127)] Check failed: . : Permission denied (13)',
    'The SUID sandbox helper binary was found, but is not configured correctly.',
  ])('recognises %p', (m) => expect(isChromiumSandboxStartFailure(m)).toBe(true));
  it.each([
    "browserType.launch: Executable doesn't exist at /ms-playwright/chromium",
    'browserType.launch: Timeout 30000ms exceeded.',
    '',
    // G's three negative controls: non-fatal zygote lines and EAGAIN are NOT "the sandbox cannot start".
    'browserType.launch: Timeout 30000ms exceeded.\n[pid=91][err] [1205/120001.123:ERROR:zygote_host_impl_linux.cc(273)] Failed to adjust OOM score of renderer with pid 117: Permission denied (13)',
    'clone() failed: Resource temporarily unavailable',
    '[pid=91][err] [1205/120001.456:WARNING:zygote_host_impl_linux.cc(119)] Sandbox state: namespace sandbox enabled',
    // generic setuid wording is not the fatal SUID-helper signature
    'Running without the setuid sandbox (namespace sandbox in use)',
    // G D3-1 negatives: a NON-fatal credentials.cc line, and the FATAL prefix in the wrong case, are not the signature.
    '[pid=7][err] [1205/120000.000:ERROR:credentials.cc(98)] Check failed: drop capabilities (non-fatal, retried)',
    '[pid=7][err] [1205/120000.000:WARNING:credentials.cc(98)] Check failed: . : Permission denied (13)',
    '[pid=7][err] [1205/120000.000:fatal:credentials.cc(127)] Check failed: . : Permission denied (13)',
  ])('CONTROL: not a sandbox start failure: %p', (m) => expect(isChromiumSandboxStartFailure(m)).toBe(false));

  // PL-251 bump (G pw165 F5, CI 48857441916): chrome-headless-shell 1255 logs FATAL:<path>/<file>.cc:<line>] instead of
  // 1217's FATAL:<file>.cc(<line>)]. The credentials.cc alternative (G D3-1) must accept both formats.
  const ZYGOTE_1255_REAL = '[1211/192734.884451:FATAL:content/browser/zygote_host/zygote_host_impl_linux.cc:145] No usable sandbox! If you are running on Ubuntu 23.10+ or another Linux distro that has disabled unprivileged user namespaces with AppArmor, see https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md.';
  // built from the observed 1255 format (no real 1255 credentials line captured yet: follow-up under PL-251)
  const CREDENTIALS_1255 = '[1211/192734.884451:FATAL:sandbox/linux/services/credentials.cc:127] Check failed: . : Permission denied (13)';
  it.each([
    ['the REAL 1255 zygote line (CI 48857441916)', ZYGOTE_1255_REAL],
    ['a 1255-format credentials FATAL, alone', CREDENTIALS_1255],
    ['a 1255-format credentials FATAL with a short path', '[1211/192734.884451:FATAL:credentials.cc:127] Check failed: . : Permission denied (13)'],
    ['the 1217 credentials fixture still', '[pid=7][err] [1205/120000.000:FATAL:credentials.cc(127)] Check failed: . : Permission denied (13)'],
  ])('1255 format: recognises %s', (_n, m) => expect(isChromiumSandboxStartFailure(m)).toBe(true));
  it.each([
    ['a 1255-format NON-fatal credentials line', '[1211/192735.000000:ERROR:sandbox/linux/services/credentials.cc:98] Check failed: drop capabilities (non-fatal, retried)'],
    ['a 1255-format WARNING credentials line', '[1211/192735.000000:WARNING:sandbox/linux/services/credentials.cc:98] Check failed: . : Permission denied (13)'],
    ['a 1255-format lower-case fatal credentials line', '[1211/192735.000000:fatal:sandbox/linux/services/credentials.cc:127] Check failed: . : Permission denied (13)'],
    ['the REAL 1255 dbus ERROR line of a launching browser (CI control)', '[1211/192735.317188:ERROR:dbus/bus.cc:405] Failed to connect to the bus: Failed to connect to socket /run/dbus/system_bus_socket: No such file or directory'],
    ['a FATAL credentials line that is not a Check failed', '[1211/192735.000000:FATAL:sandbox/linux/services/credentials.cc:127] something else'],
    ['a file merely ENDING in credentials.cc', '[1211/192735.000000:FATAL:sandbox/linux/services/notcredentials.cc:127] Check failed: x'],
  ])('1255 format CONTROL: not a sandbox start failure: %s', (_n, m) => expect(isChromiumSandboxStartFailure(m)).toBe(false));

  it('CONTROL: a launch failing with a NON-fatal zygote line keeps its original error (not remapped)', async () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, execFile: okExec() as never, now });
    __setBrowserRuntimeEnvForTests(WORKER);
    const msg = 'browserType.launch: Timeout 30000ms exceeded.\n[pid=91][err] [ERROR:zygote_host_impl_linux.cc(273)] Failed to adjust OOM score of renderer with pid 117: Permission denied (13)';
    const { pw } = fakePlaywright(async () => { throw new Error(msg); });
    const err = await launchBrowser({ purpose: 'x', playwright: pw }).catch((e) => e);
    expect(isBrowserSandboxRefused(err)).toBe(false);
    expect(err.message).toBe(msg);
  });
});

// ── launcher wiring ──────────────────────────────────────────────────────────────────────────────────────────────
function fakePlaywright(launchImpl?: () => Promise<unknown>) {
  const launch = jest.fn(launchImpl ?? (async (_opts?: unknown) => ({ on: jest.fn(), close: jest.fn(async () => undefined), isConnected: () => true })));
  return { launch, pw: { chromium: { launch } } as any };
}
let clock = 1_000_000;
const now = () => clock;

let warn: jest.SpyInstance;
beforeEach(() => {
  clock = 1_000_000;
  __resetBrowserRegistryForTests();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'info').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  __setBrowserRuntimeEnvForTests(null);
  __setLauncherDepsForTests(null);
  rpaEnv.__setRpaPlaywrightLoaderForTests(null);
  rpaEnv.__resetRpaEnvStateForTests();
  __resetBrowserRegistryForTests();
  jest.restoreAllMocks();
});

describe('launcher: non-root (the target image)', () => {
  it('launchBrowser probes, then passes chromiumSandbox true (no --no-sandbox) to chromium.launch', async () => {
    const ex = okExec();
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, execFile: ex as never, now });
    __setBrowserRuntimeEnvForTests(WORKER);
    const { launch, pw } = fakePlaywright();
    await launchBrowser({ purpose: 'rpa-env-probe', playwright: pw });
    expect(ex).toHaveBeenCalledTimes(1);
    const o = launch.mock.calls[0][0] as unknown as { chromiumSandbox: boolean; args: string[] };
    expect(o.chromiumSandbox).toBe(true);
    expect(o.args).not.toContain('--no-sandbox');
    expect(buildLaunchOptions('nr').chromiumSandbox).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('buildLaunchOptions alone never spawns: unprobed non-root Linux is REFUSED; after prepareBrowserSandbox it is sandboxed', async () => {
    const ex = okExec();
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, execFile: ex as never, now });
    expect(() => buildLaunchOptions('x')).toThrow(/^BROWSER_SANDBOX_REFUSED: sandbox_unprobed \(purpose=build-launch-options\): .*prepareBrowserSandbox/);
    expect(launchSandboxDecision()).toMatchObject({ kind: 'refused', reason: 'sandbox_unprobed' });
    expect(ex).not.toHaveBeenCalled();
    await prepareBrowserSandbox();
    expect(buildLaunchOptions('x').chromiumSandbox).toBe(true);
  });

  it('the sandbox gap closes for a non-root uid; CONTROL: the root image still shows sandbox_off', async () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, execFile: okExec() as never, now });
    await prepareBrowserSandbox();
    const SB = { kind: 'sandboxed', chromiumSandbox: true, uid: 10001 } as const;
    const sandboxed = assessLaunchConformance({ options: buildLaunchOptions('c') as unknown as Record<string, unknown>, platform: 'linux', sandbox: SB });
    expect(sandboxed).not.toContain('sandbox_off');
    expect(sandboxed).not.toContain('no_sandbox_switch');
    __setLauncherDepsForTests({ platform: 'linux', getuid: ROOT });
    const root = assessLaunchConformance({ options: buildLaunchOptions('c') as unknown as Record<string, unknown>, platform: 'linux', sandbox: SB });
    expect(root).toContain('sandbox_off');
  });

  it('ok:true is kept for the process: one probe for many launches; concurrent launches share one probe', async () => {
    const ex = okExec();
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, execFile: ex as never, now });
    __setBrowserRuntimeEnvForTests(WORKER);
    const { pw } = fakePlaywright();
    await Promise.all([launchBrowser({ purpose: 'a', playwright: pw }), launchBrowser({ purpose: 'b', playwright: pw })]);
    clock += SANDBOX_PROBE_RETRY_MS * 10;
    await launchBrowser({ purpose: 'c', playwright: pw });
    expect(ex).toHaveBeenCalledTimes(1);
  });

  it('G F-2: a FAILED probe is retried after the retry window (not cached for the process lifetime)', async () => {
    let fail = true;
    const ex = execFake((cb) => setImmediate(() => (fail ? cb(Object.assign(new Error('f'), { code: 1 }), '', 'transient') : cb(null, '', ''))));
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, execFile: ex as never, now });
    __setBrowserRuntimeEnvForTests(WORKER);
    const { launch, pw } = fakePlaywright();
    await expect(launchBrowser({ purpose: 'a', playwright: pw })).rejects.toMatchObject({ reason: 'sandbox_unavailable' });
    fail = false;
    clock += SANDBOX_PROBE_RETRY_MS - 1;
    await expect(launchBrowser({ purpose: 'b', playwright: pw })).rejects.toMatchObject({ reason: 'sandbox_unavailable' });
    expect(ex).toHaveBeenCalledTimes(1); // still inside the window: no re-probe
    clock += 1;
    await launchBrowser({ purpose: 'c', playwright: pw });
    expect(ex).toHaveBeenCalledTimes(2);
    expect(launch).toHaveBeenCalledTimes(1);
    expect((launch.mock.calls[0][0] as unknown as { chromiumSandbox: boolean }).chromiumSandbox).toBe(true);
  });

  it('namespaces blocked: REFUSED before chromium.launch, nothing registered, message names the opt-out', async () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, execFile: blockedExec() as never, now });
    __setBrowserRuntimeEnvForTests(WORKER);
    const { launch, pw } = fakePlaywright();
    const err = await launchBrowser({ purpose: 'rpa-env-probe', playwright: pw }).catch((e) => e);
    expect(err).toBeInstanceOf(BrowserSandboxRefusedError);
    expect(isBrowserSandboxRefused(err)).toBe(true);
    expect(isBrowserRuntimeRefused(err)).toBe(false); // not mistaken for "not the worker runtime"
    expect(err.code).toBe(BROWSER_SANDBOX_REFUSED);
    expect(err.reason).toBe('sandbox_unavailable');
    expect(err.message).toContain('purpose=rpa-env-probe');
    expect(err.message).toContain(UNSANDBOXED_OPT_OUT_ENV);
    expect(launch).not.toHaveBeenCalled();
    expect(openBrowserCount()).toBe(0);
    expect(() => buildLaunchOptions('x')).toThrow(BrowserSandboxRefusedError);
  });

  it('CONTROL + rollback: the same blocked host with the opt-out launches unsandboxed, never probes, and says so once', async () => {
    const ex = blockedExec();
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, execFile: ex as never, now });
    __setBrowserRuntimeEnvForTests({ ...WORKER, [UNSANDBOXED_OPT_OUT_ENV]: 'true' });
    const { launch, pw } = fakePlaywright();
    await launchBrowser({ purpose: 'p1', playwright: pw });
    await launchBrowser({ purpose: 'p2', playwright: pw });
    expect(launch).toHaveBeenCalledTimes(2);
    expect((launch.mock.calls[0][0] as unknown as { chromiumSandbox: boolean }).chromiumSandbox).toBe(false);
    expect(ex).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('unsandboxed_opt_out');
  });

  it('G F-1: the probe passes but Chromium reports "No usable sandbox" -> BROWSER_SANDBOX_REFUSED: sandbox_unavailable, and later launches refuse early until the window', async () => {
    const ex = okExec();
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, execFile: ex as never, now });
    __setBrowserRuntimeEnvForTests(WORKER);
    const { launch, pw } = fakePlaywright(async () => {
      throw new Error('browserType.launch: Target page, context or browser has been closed\n[pid=7][err] [FATAL:zygote_host_impl_linux.cc(127)] No usable sandbox! If you are running on Ubuntu 23.10+');
    });
    const err = await launchBrowser({ purpose: 'salesnav-reader', playwright: pw }).catch((e) => e);
    expect(err).toBeInstanceOf(BrowserSandboxRefusedError);
    expect(err.reason).toBe('sandbox_unavailable');
    expect(err.message).toMatch(/^BROWSER_SANDBOX_REFUSED: sandbox_unavailable \(purpose=salesnav-reader\): Chromium could not start its sandbox \(.*No usable sandbox/);
    expect(err.message).toContain(`${UNSANDBOXED_OPT_OUT_ENV}=true`);
    expect(openBrowserCount()).toBe(0);
    // invalidated: the next launch refuses BEFORE chromium.launch, and does not re-probe inside the window
    const again = await launchBrowser({ purpose: 'x', playwright: pw }).catch((e) => e);
    expect(again.reason).toBe('sandbox_unavailable');
    expect(launch).toHaveBeenCalledTimes(1);
    expect(ex).toHaveBeenCalledTimes(1);
  });

  it('CONTROL: a non-sandbox launch error propagates unchanged (sandbox on), and a sandbox-looking error on an UNSANDBOXED launch is not remapped', async () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, execFile: okExec() as never, now });
    __setBrowserRuntimeEnvForTests(WORKER);
    const other = fakePlaywright(async () => { throw new Error("browserType.launch: Executable doesn't exist at /ms-playwright"); });
    await expect(launchBrowser({ purpose: 'a', playwright: other.pw })).rejects.toThrow("Executable doesn't exist");
    __setLauncherDepsForTests({ platform: 'linux', getuid: ROOT });
    const legacy = fakePlaywright(async () => { throw new Error('No usable sandbox!'); });
    const err = await launchBrowser({ purpose: 'b', playwright: legacy.pw }).catch((e) => e);
    expect(isBrowserSandboxRefused(err)).toBe(false);
    expect(err.message).toBe('No usable sandbox!');
  });
});

describe('launcher: root (today\'s image)', () => {
  it('nothing set: launches exactly as today (sandbox off), NEVER probes, one BROWSER-ROOT-1 warning per process', async () => {
    const ex = okExec();
    __setLauncherDepsForTests({ platform: 'linux', getuid: ROOT, execFile: ex as never, now });
    __setBrowserRuntimeEnvForTests(WORKER);
    const { launch, pw } = fakePlaywright();
    await launchBrowser({ purpose: 'rpa-env-probe', playwright: pw });
    await launchBrowser({ purpose: 'rpa-env-probe', playwright: pw });
    await prepareBrowserSandbox();
    expect(launch).toHaveBeenCalledTimes(2);
    expect((launch.mock.calls[1][0] as unknown as { chromiumSandbox: boolean }).chromiumSandbox).toBe(false);
    expect(ex).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/BROWSER-ROOT-1.*unsandboxed_legacy_root.*uid=0/);
  });

  it('sandbox REQUIRED as root: fails closed before chromium.launch with a clear error; CONTROL: without it, it launches', async () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: ROOT });
    __setBrowserRuntimeEnvForTests({ ...WORKER, [REQUIRE_SANDBOX_ENV]: 'true' });
    const { launch, pw } = fakePlaywright();
    const err = await launchBrowser({ purpose: 'salesnav-reader', playwright: pw }).catch((e) => e);
    expect(err).toBeInstanceOf(BrowserSandboxRefusedError);
    expect(err.reason).toBe('root_sandbox_required');
    expect(err.message).toMatch(/^BROWSER_SANDBOX_REFUSED: root_sandbox_required \(purpose=salesnav-reader\): Chromium cannot run its sandbox as uid 0/);
    expect(launch).not.toHaveBeenCalled();
    expect(openBrowserCount()).toBe(0);
    expect(() => buildLaunchOptions('x')).toThrow(/root_sandbox_required/);
    __setBrowserRuntimeEnvForTests(WORKER);
    await launchBrowser({ purpose: 'salesnav-reader', playwright: pw });
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('G F-5 at the launcher: a malformed opt-out refuses a root launch (it used to be silently ignored)', async () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: ROOT });
    __setBrowserRuntimeEnvForTests({ ...WORKER, [UNSANDBOXED_OPT_OUT_ENV]: 'TRUE' });
    const { launch, pw } = fakePlaywright();
    await expect(launchBrowser({ purpose: 'x', playwright: pw })).rejects.toMatchObject({ code: BROWSER_SANDBOX_REFUSED, reason: 'sandbox_config_invalid' });
    expect(launch).not.toHaveBeenCalled();
  });

  it('the decision reads the same env as the runtime gate (test override, else process.env)', () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: ROOT });
    expect(process.env[REQUIRE_SANDBOX_ENV]).toBeUndefined();
    expect(launchSandboxDecision().kind).toBe('unsandboxed_legacy_root');
    __setBrowserRuntimeEnvForTests({ [REQUIRE_SANDBOX_ENV]: 'true' });
    expect(launchSandboxDecision()).toMatchObject({ kind: 'refused', reason: 'root_sandbox_required' });
  });

  it('the runtime gate still comes first: outside the worker a refusal is BROWSER_RUNTIME_REFUSED, not a sandbox refusal', async () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: ROOT });
    __setBrowserRuntimeEnvForTests({ [REQUIRE_SANDBOX_ENV]: 'true' });
    const { launch, pw } = fakePlaywright();
    const err = await launchBrowser({ purpose: 'x', playwright: pw }).catch((e) => e);
    expect(isBrowserRuntimeRefused(err)).toBe(true);
    expect(launch).not.toHaveBeenCalled();
  });
});

describe('browserSandboxStatus (the WORKER_POSTURE_GAUGES source, G R2-1): closed values only, never spawns', () => {
  it.each([
    ['root image', { getuid: ROOT }, {}, { kind: 'unsandboxed_legacy_root' }],
    ['root + require', { getuid: ROOT }, { [REQUIRE_SANDBOX_ENV]: 'true' }, { kind: 'refused', reason: 'root_sandbox_required' }],
    ['opt-out', { getuid: NON_ROOT }, { [UNSANDBOXED_OPT_OUT_ENV]: 'true' }, { kind: 'unsandboxed_opt_out' }],
    ['non-root, not probed yet', { getuid: NON_ROOT }, {}, { kind: 'unprobed' }],
    ['non-root, malformed switch', { getuid: NON_ROOT }, { [REQUIRE_SANDBOX_ENV]: 'yes' }, { kind: 'refused', reason: 'sandbox_config_invalid' }],
    ['windows dev', { getuid: null, platform: 'win32' as NodeJS.Platform }, {}, { kind: 'sandboxed' }],
  ])('%s', (_n, d, env, expected) => {
    const ex = okExec();
    __setLauncherDepsForTests({ platform: 'linux', execFile: ex as never, now, ...d });
    __setBrowserRuntimeEnvForTests(env as Record<string, string>);
    expect(browserSandboxStatus()).toEqual(expected);
    expect(ex).not.toHaveBeenCalled();
  });
  it('after a probe: sandboxed, or refused with the reason code only (no detail text, no uid)', async () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, execFile: okExec() as never, now });
    await prepareBrowserSandbox();
    expect(browserSandboxStatus()).toEqual({ kind: 'sandboxed' });
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, execFile: blockedExec() as never, now });
    await prepareBrowserSandbox();
    const s = browserSandboxStatus();
    expect(s).toEqual({ kind: 'refused', reason: 'sandbox_unavailable' });
    expect(JSON.stringify(s)).not.toMatch(/uid_map|Operation|10001|unshare/);
  });
});

describe('the live rpa-env-probe on the root image (first deployable stage must not break it)', () => {
  it('root, nothing set: the probe is READY; CONTROL: with the sandbox required it reports BROWSER_SANDBOX_REFUSED', async () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: ROOT });
    const { launch, pw } = fakePlaywright();
    rpaEnv.__setRpaPlaywrightLoaderForTests(async () => pw);
    __setBrowserRuntimeEnvForTests(WORKER);
    expect(await rpaEnv.rpaEnvReady()).toEqual({ ok: true });
    expect(launch).toHaveBeenCalledTimes(1);

    rpaEnv.__resetRpaEnvStateForTests();
    __setBrowserRuntimeEnvForTests({ ...WORKER, [REQUIRE_SANDBOX_ENV]: 'true' });
    const refused = await rpaEnv.rpaEnvReady();
    expect(refused.ok).toBe(false);
    expect((refused as { reason: string }).reason).toContain(BROWSER_SANDBOX_REFUSED);
    expect(launch).toHaveBeenCalledTimes(1);
  });
});
