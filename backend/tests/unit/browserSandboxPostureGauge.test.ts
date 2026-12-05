/**
 * BROWSER-ROOT-1 (G R2-1, CT decision 2026-12-05): the worker browser's sandbox state is a POSTURE gauge on the
 * token-gated /metrics (ONE more WORKER_POSTURE_GAUGES entry, beside ENV-1's omnivyra_rpa_env_ready), never on the
 * public /health:
 *
 *   omnivyra_browser_sandbox{kind="<closed kind>",reason="<closed reason>|none"} 1
 *
 * Exactly one series, value 1, labels from CLOSED sets only (never detail text, a uid or an env value). Every claim
 * has a control: the same state without the token is refused, and an injected value never becomes a label.
 */
import http from 'http';
import { browserSandboxGaugeSeries, BROWSER_SANDBOX_GAUGE_KINDS, BROWSER_SANDBOX_GAUGE_REASONS } from '../../services/browserRuntime/browserSandbox';
import {
  __setBrowserRuntimeEnvForTests,
  __setLauncherDepsForTests,
  prepareBrowserSandbox,
} from '../../services/browserRuntime/browserLauncher';
import { REQUIRE_SANDBOX_ENV, UNSANDBOXED_OPT_OUT_ENV } from '../../services/browserRuntime/browserSandbox';
import { WORKER_POSTURE_GAUGES, renderWorkerPostureGauges, startHealthServer } from '../../workers/healthServer';

const GAUGE = 'omnivyra_browser_sandbox';
type Cb = (err: any, stdout: string, stderr: string) => void;
const execFake = (fail: boolean) => jest.fn((_c: string, _a: readonly string[], _o: unknown, cb: Cb) => {
  setImmediate(() => (fail ? cb(Object.assign(new Error('x'), { code: 1 }), '', 'unshare: write failed /proc/self/uid_map: Operation not permitted') : cb(null, '', '')));
  return {};
});

afterEach(() => {
  __setBrowserRuntimeEnvForTests(null);
  __setLauncherDepsForTests(null);
});

describe('browserSandboxGaugeSeries (pure): ONE series, value 1, closed labels', () => {
  it.each([
    [{ kind: 'sandboxed' }, { kind: 'sandboxed', reason: 'none' }],
    [{ kind: 'unsandboxed_legacy_root' }, { kind: 'unsandboxed_legacy_root', reason: 'none' }],
    [{ kind: 'unsandboxed_opt_out' }, { kind: 'unsandboxed_opt_out', reason: 'none' }],
    [{ kind: 'unprobed' }, { kind: 'unprobed', reason: 'none' }],
    [{ kind: 'refused', reason: 'sandbox_unavailable' }, { kind: 'refused', reason: 'sandbox_unavailable' }],
    [{ kind: 'refused', reason: 'sandbox_unprobed' }, { kind: 'refused', reason: 'sandbox_unprobed' }],
  ])('%p -> %p', (status, labels) => {
    expect(browserSandboxGaugeSeries(status as never)).toEqual([{ labels, value: 1 }]);
  });
  it('CONTROL: an unknown kind or reason never becomes a label (it is "unknown"), and a null status is "unknown"', () => {
    expect(browserSandboxGaugeSeries({ kind: 'refused', reason: 'injected"x' } as never)).toEqual([{ labels: { kind: 'refused', reason: 'unknown' }, value: 1 }]);
    expect(browserSandboxGaugeSeries({ kind: 'whatever' } as never)).toEqual([{ labels: { kind: 'unknown', reason: 'none' }, value: 1 }]);
    expect(browserSandboxGaugeSeries(null as never)).toEqual([{ labels: { kind: 'unknown', reason: 'none' }, value: 1 }]);
  });
  it('the closed sets cover every launcher kind and every refusal reason', () => {
    expect([...BROWSER_SANDBOX_GAUGE_KINDS].sort()).toEqual(['refused', 'sandboxed', 'unknown', 'unprobed', 'unsandboxed_legacy_root', 'unsandboxed_opt_out']);
    expect([...BROWSER_SANDBOX_GAUGE_REASONS].sort()).toEqual([
      'root_sandbox_required', 'sandbox_config_conflict', 'sandbox_config_invalid', 'sandbox_unavailable', 'sandbox_unprobed', 'uid_unreadable',
    ]);
  });
});

describe('ONE list: the sandbox gauge is a WORKER_POSTURE_GAUGES entry, read from the live launcher decision', () => {
  const entry = () => WORKER_POSTURE_GAUGES.find((g) => g.name === GAUGE);
  it('is declared exactly once, beside the rpa-env gauge', () => {
    expect(WORKER_POSTURE_GAUGES.filter((g) => g.name === GAUGE)).toHaveLength(1);
    expect(WORKER_POSTURE_GAUGES.map((g) => g.name)).toContain('omnivyra_rpa_env_ready');
  });
  it('root image -> unsandboxed_legacy_root; root + REQUIRE -> refused/root_sandbox_required', () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: () => 0 });
    __setBrowserRuntimeEnvForTests({});
    expect(entry()!.read()).toEqual([{ labels: { kind: 'unsandboxed_legacy_root', reason: 'none' }, value: 1 }]);
    __setBrowserRuntimeEnvForTests({ [REQUIRE_SANDBOX_ENV]: 'true' });
    expect(entry()!.read()).toEqual([{ labels: { kind: 'refused', reason: 'root_sandbox_required' }, value: 1 }]);
    __setBrowserRuntimeEnvForTests({ [UNSANDBOXED_OPT_OUT_ENV]: 'true' });
    expect(entry()!.read()).toEqual([{ labels: { kind: 'unsandboxed_opt_out', reason: 'none' }, value: 1 }]);
  });
  it('non-root Linux: unprobed (and the read never spawns), then sandboxed / refused after the probe', async () => {
    const ok = execFake(false);
    __setLauncherDepsForTests({ platform: 'linux', getuid: () => 10001, execFile: ok as never });
    __setBrowserRuntimeEnvForTests({});
    expect(entry()!.read()).toEqual([{ labels: { kind: 'unprobed', reason: 'none' }, value: 1 }]);
    expect(ok).not.toHaveBeenCalled();
    await prepareBrowserSandbox();
    expect(entry()!.read()).toEqual([{ labels: { kind: 'sandboxed', reason: 'none' }, value: 1 }]);
    __setLauncherDepsForTests({ platform: 'linux', getuid: () => 10001, execFile: execFake(true) as never });
    await prepareBrowserSandbox();
    const text = renderWorkerPostureGauges();
    expect(text).toContain('# TYPE omnivyra_browser_sandbox gauge');
    expect(text).toContain('omnivyra_browser_sandbox{kind="refused",reason="sandbox_unavailable"} 1');
    expect(text).not.toMatch(/uid_map|Operation not permitted|10001|unshare/);
  });
});

describe('served ONLY behind the token on /metrics; /health is untouched', () => {
  let server: http.Server;
  let port: number;
  const OLD = process.env.OBSERVABILITY_EXPORT_TOKEN;
  beforeAll(async () => {
    process.env.OBSERVABILITY_EXPORT_TOKEN = 'sandbox-gauge-token';
    server = startHealthServer(0);
    await new Promise<void>((r) => server.on('listening', () => r()));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => {
    server.close();
    if (OLD === undefined) delete process.env.OBSERVABILITY_EXPORT_TOKEN; else process.env.OBSERVABILITY_EXPORT_TOKEN = OLD;
  });
  const call = (p: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}${p}`, { headers });

  it('/metrics with the token carries exactly one omnivyra_browser_sandbox series, value 1', async () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: () => 0 });
    __setBrowserRuntimeEnvForTests({});
    const body = await (await call('/metrics', { authorization: 'Bearer sandbox-gauge-token' })).text();
    expect(body.split('\n').filter((l) => l.startsWith(`${GAUGE}{`))).toEqual([`${GAUGE}{kind="unsandboxed_legacy_root",reason="none"} 1`]);
  });
  it('CONTROL: without the token (or with a wrong one) the gauge is never served; /health has no sandbox state', async () => {
    for (const h of [{}, { authorization: 'Bearer nope' }]) {
      const r = await call('/metrics', h as Record<string, string>);
      expect(r.status).toBe(401);
      expect(await r.text()).not.toContain(GAUGE);
    }
    const health = await call('/health');
    const body = JSON.parse(await health.text()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['cron_status', 'status', 'ts', 'uptime']);
    expect(JSON.stringify(body)).not.toMatch(/sandbox/i);
  });
});

describe('G F3 (D2 on ENV-1): a sandbox refusal is visible as its OWN rpa-env reason code on the token-gated gauge', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const rpaEnv = require('../../services/rpaWorker/rpaEnv');
  const WORKER_ENV = { OMNIVYRA_BROWSER_RUNTIME: 'worker' };
  const rpaLine = () => renderWorkerPostureGauges().split('\n').filter((l) => l.startsWith('omnivyra_rpa_env_ready'));
  beforeEach(() => rpaEnv.__resetRpaEnvStateForTests());
  afterEach(() => { rpaEnv.__setRpaPlaywrightLoaderForTests(null); rpaEnv.__resetRpaEnvStateForTests(); });

  it('root + REQUIRE: the probe is refused by the sandbox decision -> reason="BROWSER_SANDBOX_REFUSED" (not the generic PLAYWRIGHT_LAUNCH_FAILED)', async () => {
    const launch = jest.fn(async () => ({ close: async () => undefined, on: jest.fn(), isConnected: () => true }));
    rpaEnv.__setRpaPlaywrightLoaderForTests(async () => ({ chromium: { launch } }));
    __setLauncherDepsForTests({ platform: 'linux', getuid: () => 0 });
    __setBrowserRuntimeEnvForTests({ ...WORKER_ENV, [REQUIRE_SANDBOX_ENV]: 'true' });
    const r = await rpaEnv.rpaEnvReady();
    expect(r.ok).toBe(false);
    expect(launch).not.toHaveBeenCalled();
    expect(rpaLine()).toEqual(['omnivyra_rpa_env_ready{reason="BROWSER_SANDBOX_REFUSED",status="not_ready"} 0']);
  });

  it('CONTROL: an ordinary launch failure on the same root image still maps to PLAYWRIGHT_LAUNCH_FAILED', async () => {
    rpaEnv.__setRpaPlaywrightLoaderForTests(async () => ({ chromium: { launch: jest.fn(async () => { throw new Error('Target crashed'); }) } }));
    __setLauncherDepsForTests({ platform: 'linux', getuid: () => 0 });
    __setBrowserRuntimeEnvForTests(WORKER_ENV);
    await rpaEnv.rpaEnvReady();
    expect(rpaLine()).toEqual(['omnivyra_rpa_env_ready{reason="PLAYWRIGHT_LAUNCH_FAILED",status="not_ready"} 0']);
  });
});

describe('scrape safety: the sandbox gauge read() never throws - a throwing status reports kind="unknown" instead of vanishing', () => {
  const entry = () => WORKER_POSTURE_GAUGES.find((g) => g.name === GAUGE)!;
  it('browserSandboxStatus throwing (an env whose reads throw) -> one series kind="unknown"; the scrape still carries it', () => {
    __setLauncherDepsForTests({ platform: 'linux', getuid: () => 10001 });
    __setBrowserRuntimeEnvForTests(new Proxy({}, { get() { throw new Error('env read exploded'); } }) as Record<string, string>);
    expect(() => entry().read()).not.toThrow();
    expect(entry().read()).toEqual([{ labels: { kind: 'unknown', reason: 'none' }, value: 1 }]);
    const text = renderWorkerPostureGauges();
    expect(text).toContain(`${GAUGE}{kind="unknown",reason="none"} 1`);
    expect(text).not.toContain('exploded');
  });
});
