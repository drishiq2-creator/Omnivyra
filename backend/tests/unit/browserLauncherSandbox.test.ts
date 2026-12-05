/**
 * BROWSER-ROOT-1: the worker Chromium's sandbox decision (backend/services/browserRuntime/browserSandbox.ts) and the
 * launcher wiring (browserLauncher.ts buildLaunchOptions / launchBrowser).
 *
 * No browser is started: a fake playwright module is injected, the uid is injected, and the user-namespace probe's
 * spawnSync is a spy. Every refusal is paired with a control showing the same setup launches when the one input that
 * causes the refusal is changed.
 */
import {
  BROWSER_SANDBOX_REFUSED,
  REQUIRE_SANDBOX_ENV,
  UNSANDBOXED_OPT_OUT_ENV,
  USERNS_PROBE_ARGS,
  USERNS_PROBE_CMD,
  launcherSandboxDecision,
  probeUserNamespaceCapability,
  type LauncherSandboxInput,
  type SandboxCapability,
} from '../../services/browserRuntime/browserSandbox';
import {
  BrowserSandboxRefusedError,
  buildLaunchOptions,
  isBrowserRuntimeRefused,
  isBrowserSandboxRefused,
  launchBrowser,
  launchSandboxDecision,
  openBrowserCount,
  __resetBrowserRegistryForTests,
  __setBrowserRuntimeEnvForTests,
  __setLauncherDepsForTests,
} from '../../services/browserRuntime/browserLauncher';
import { UNSANDBOXED_ROOT_OPT_OUT_ENV, assessLaunchConformance, browserSandboxDecision } from '../../services/browserSecurity/launchBaseline';
import * as rpaEnv from '../../services/rpaWorker/rpaEnv';

const ROOT = () => 0;
const NON_ROOT = () => 10001;
const CAPABLE: SandboxCapability = { ok: true };
const BLOCKED: SandboxCapability = { ok: false, detail: 'unshare -U true exited 1: unshare: unshare failed: Operation not permitted' };
const WORKER = { OMNIVYRA_BROWSER_RUNTIME: 'worker' };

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
  it('non-root Linux with usable user namespaces: sandbox ON, the probe asked exactly once', () => {
    const { d, capability } = decide();
    expect(d).toEqual({ kind: 'sandboxed', chromiumSandbox: true, uid: 10001 });
    expect(capability).toHaveBeenCalledTimes(1);
  });

  it('non-root Linux, user namespaces blocked: REFUSED sandbox_unavailable naming the rollback (never a silent downgrade)', () => {
    const { d } = decide({ cap: BLOCKED });
    expect(d).toMatchObject({ kind: 'refused', reason: 'sandbox_unavailable' });
    expect((d as { detail: string }).detail).toContain('Operation not permitted');
    expect((d as { detail: string }).detail).toContain(`${UNSANDBOXED_OPT_OUT_ENV}=true`);
  });

  it('non-root, not Linux: sandbox ON without running the Linux probe', () => {
    const { d, capability } = decide({ platform: 'darwin', cap: BLOCKED });
    expect(d).toEqual({ kind: 'sandboxed', chromiumSandbox: true, uid: 10001 });
    expect(capability).not.toHaveBeenCalled();
  });

  it('no getuid (Windows dev): sandbox ON, no probe', () => {
    const { d, capability } = decide({ getuid: null, platform: 'win32' });
    expect(d).toEqual({ kind: 'sandboxed', chromiumSandbox: true, uid: null });
    expect(capability).not.toHaveBeenCalled();
  });

  it('root (today\'s image), nothing set: sandbox OFF as today (legacy), no probe', () => {
    const { d, capability } = decide({ getuid: ROOT });
    expect(d).toEqual({ kind: 'unsandboxed_legacy_root', chromiumSandbox: false, uid: 0 });
    expect(capability).not.toHaveBeenCalled();
  });

  it('root with the sandbox REQUIRED: fail closed with a clear reason; CONTROL: require=false keeps the legacy path', () => {
    const { d } = decide({ getuid: ROOT, env: { [REQUIRE_SANDBOX_ENV]: 'true' } });
    expect(d).toMatchObject({ kind: 'refused', reason: 'root_sandbox_required' });
    expect((d as { detail: string }).detail).toMatch(/uid 0/);
    expect(decide({ getuid: ROOT, env: { [REQUIRE_SANDBOX_ENV]: 'false' } }).d.kind).toBe('unsandboxed_legacy_root');
    expect(decide({ getuid: ROOT, env: { [REQUIRE_SANDBOX_ENV]: '' } }).d.kind).toBe('unsandboxed_legacy_root');
  });

  it.each(['TRUE', '1', 'yes', ' true'])('a require value that is not exactly true/false (%p) is REFUSED as invalid, never ignored', (v) => {
    expect(decide({ getuid: ROOT, env: { [REQUIRE_SANDBOX_ENV]: v } }).d).toMatchObject({ kind: 'refused', reason: 'sandbox_config_invalid' });
    expect(decide({ env: { [REQUIRE_SANDBOX_ENV]: v } }).d).toMatchObject({ kind: 'refused', reason: 'sandbox_config_invalid' });
  });

  it('non-root with require=true and a usable sandbox: ON (require only forbids the unsandboxed paths)', () => {
    expect(decide({ env: { [REQUIRE_SANDBOX_ENV]: 'true' } }).d).toEqual({ kind: 'sandboxed', chromiumSandbox: true, uid: 10001 });
    expect(decide({ env: { [REQUIRE_SANDBOX_ENV]: 'true' }, cap: BLOCKED }).d).toMatchObject({ kind: 'refused', reason: 'sandbox_unavailable' });
  });

  it('the opt-out (exactly true) keeps today\'s behaviour for ANY uid - the rollback lever - and skips the probe', () => {
    const asRoot = decide({ getuid: ROOT, env: { [UNSANDBOXED_OPT_OUT_ENV]: 'true' } });
    expect(asRoot.d).toEqual({ kind: 'unsandboxed_opt_out', chromiumSandbox: false, uid: 0 });
    const nonRoot = decide({ env: { [UNSANDBOXED_OPT_OUT_ENV]: 'true' }, cap: BLOCKED });
    expect(nonRoot.d).toEqual({ kind: 'unsandboxed_opt_out', chromiumSandbox: false, uid: 10001 });
    expect(nonRoot.capability).not.toHaveBeenCalled();
    expect(decide({ getuid: () => { throw new Error('x'); }, env: { [UNSANDBOXED_OPT_OUT_ENV]: 'true' } }).d)
      .toEqual({ kind: 'unsandboxed_opt_out', chromiumSandbox: false, uid: null });
  });

  it.each(['TRUE', 'True', '1', 'yes', 'true ', ''])('an opt-out value that is not exactly true (%p) is NOT an opt-out', (v) => {
    expect(decide({ env: { [UNSANDBOXED_OPT_OUT_ENV]: v } }).d.kind).toBe('sandboxed');
    expect(decide({ env: { [UNSANDBOXED_OPT_OUT_ENV]: v }, cap: BLOCKED }).d.kind).toBe('refused');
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

describe('probeUserNamespaceCapability (unshare -U true)', () => {
  it('runs exactly `unshare -U true`, bounded, stdin/stdout ignored; exit 0 = usable', () => {
    const spawn = jest.fn(() => ({ status: 0, signal: null, error: undefined, stderr: '' }));
    expect(probeUserNamespaceCapability(spawn as never)).toEqual({ ok: true });
    expect(spawn).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = (spawn.mock.calls[0] as unknown) as [string, string[], { timeout: number; stdio: unknown }];
    expect([cmd, args]).toEqual(['unshare', ['-U', 'true']]);
    expect([USERNS_PROBE_CMD, USERNS_PROBE_ARGS]).toEqual(['unshare', ['-U', 'true']]);
    expect(opts.timeout).toBeGreaterThan(0);
    expect(opts.stdio).toEqual(['ignore', 'ignore', 'pipe']);
  });
  it('non-zero exit: not usable, with the (trimmed) stderr', () => {
    const spawn = jest.fn(() => ({ status: 1, signal: null, error: undefined, stderr: 'unshare: unshare failed: Operation not permitted\n' }));
    expect(probeUserNamespaceCapability(spawn as never)).toEqual({ ok: false, detail: 'unshare -U true exited 1: unshare: unshare failed: Operation not permitted' });
  });
  it('missing binary (ENOENT) / a throwing spawn / a timeout kill: not usable', () => {
    const enoent = Object.assign(new Error('spawnSync unshare ENOENT'), { code: 'ENOENT' });
    expect(probeUserNamespaceCapability(jest.fn(() => ({ status: null, signal: null, error: enoent, stderr: '' })) as never))
      .toEqual({ ok: false, detail: 'unshare could not run: spawnSync unshare ENOENT' });
    expect(probeUserNamespaceCapability(jest.fn(() => { throw new Error('boom'); }) as never)).toEqual({ ok: false, detail: 'unshare could not run: boom' });
    expect(probeUserNamespaceCapability(jest.fn(() => ({ status: null, signal: 'SIGTERM', error: undefined, stderr: '' })) as never))
      .toEqual({ ok: false, detail: 'unshare -U true killed by SIGTERM' });
  });
});

// ── launcher wiring ──────────────────────────────────────────────────────────────────────────────────────────────
function fakePlaywright() {
  const launch = jest.fn(async (_opts?: unknown) => ({ on: jest.fn(), close: jest.fn(async () => undefined), isConnected: () => true }));
  return { launch, pw: { chromium: { launch } } as any };
}
const okSpawn = () => jest.fn(() => ({ status: 0, signal: null, error: undefined, stderr: '' }));
const blockedSpawn = () => jest.fn(() => ({ status: 1, signal: null, error: undefined, stderr: 'unshare failed: Operation not permitted' }));

let warn: jest.SpyInstance;
beforeEach(() => {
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
  it('buildLaunchOptions: chromiumSandbox true, no --no-sandbox; launchBrowser passes it to chromium.launch', async () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, spawnSync: okSpawn() });
    __setBrowserRuntimeEnvForTests(WORKER);
    const o = buildLaunchOptions('nr');
    expect(o.chromiumSandbox).toBe(true);
    expect(o.args).not.toContain('--no-sandbox');
    const { launch, pw } = fakePlaywright();
    await launchBrowser({ purpose: 'rpa-env-probe', playwright: pw });
    expect(launch).toHaveBeenCalledTimes(1);
    expect((launch.mock.calls[0][0] as { chromiumSandbox: boolean }).chromiumSandbox).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('the sandbox gap closes for a non-root uid; CONTROL: the root image still shows sandbox_off', () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, spawnSync: okSpawn() });
    const sandboxed = assessLaunchConformance({ options: buildLaunchOptions('c') as unknown as Record<string, unknown>, platform: 'linux', sandbox: { kind: 'sandboxed', chromiumSandbox: true, uid: 10001 } });
    expect(sandboxed).not.toContain('sandbox_off');
    expect(sandboxed).not.toContain('no_sandbox_switch');
    __setLauncherDepsForTests({ platform: 'linux', getuid: ROOT });
    const root = assessLaunchConformance({ options: buildLaunchOptions('c') as unknown as Record<string, unknown>, platform: 'linux', sandbox: { kind: 'sandboxed', chromiumSandbox: true, uid: 10001 } });
    expect(root).toContain('sandbox_off');
  });

  it('the user-namespace probe runs once per process, not once per launch', async () => {
    const spawn = okSpawn();
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, spawnSync: spawn });
    __setBrowserRuntimeEnvForTests(WORKER);
    const { pw } = fakePlaywright();
    await launchBrowser({ purpose: 'a', playwright: pw });
    await launchBrowser({ purpose: 'b', playwright: pw });
    buildLaunchOptions('c');
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('user namespaces blocked: REFUSED before chromium.launch, nothing registered, message names the opt-out', async () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, spawnSync: blockedSpawn() });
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

  it('CONTROL + rollback: the same blocked host with the opt-out launches unsandboxed, and says so once', async () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: NON_ROOT, spawnSync: blockedSpawn() });
    __setBrowserRuntimeEnvForTests({ ...WORKER, [UNSANDBOXED_OPT_OUT_ENV]: 'true' });
    const { launch, pw } = fakePlaywright();
    await launchBrowser({ purpose: 'p1', playwright: pw });
    await launchBrowser({ purpose: 'p2', playwright: pw });
    expect(launch).toHaveBeenCalledTimes(2);
    expect((launch.mock.calls[0][0] as { chromiumSandbox: boolean }).chromiumSandbox).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('unsandboxed_opt_out');
  });
});

describe('launcher: root (today\'s image)', () => {
  it('nothing set: launches exactly as today (sandbox off), no probe, one BROWSER-ROOT-1 warning per process', async () => {
    const spawn = okSpawn();
    __setLauncherDepsForTests({ platform: 'linux', getuid: ROOT, spawnSync: spawn });
    __setBrowserRuntimeEnvForTests(WORKER);
    const { launch, pw } = fakePlaywright();
    await launchBrowser({ purpose: 'rpa-env-probe', playwright: pw });
    await launchBrowser({ purpose: 'rpa-env-probe', playwright: pw });
    expect(launch).toHaveBeenCalledTimes(2);
    expect((launch.mock.calls[1][0] as { chromiumSandbox: boolean }).chromiumSandbox).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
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
