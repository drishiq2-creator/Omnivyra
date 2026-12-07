/**
 * G F3 (BROWSER-ENV-1 review, LOW): a Linux launch failure of the rpa-env-probe was only a console.warn, so a worker
 * whose Chromium stopped launching (for example after the env scrub) looked healthy everywhere an operator looks.
 *
 * Fix under test:
 *   - rpaEnv keeps a secret-free readiness: 'unknown' (never probed) | 'ready' | 'not_ready', plus a CLOSED-UNION reason
 *     code. The raw launch error never leaves rpaEnv's own log line.
 *   - CT DECISION (2026-12-05): security / readiness posture is NOT served on the PUBLIC /health. It is a gauge on the
 *     TOKEN-GATED /metrics: omnivyra_rpa_env_ready{reason,status} 0|1, listed in healthServer's ONE worker-gauge list
 *     (WORKER_POSTURE_GAUGES) so later posture gauges (BROWSER-ROOT-1) extend the same place.
 *   - the READY -> NOT READY transition logs at console.error, once; repeated failures stay at warn.
 */
const mockLaunch = jest.fn();
jest.mock('../../services/browserRuntime/browserLauncher', () => ({
  ...jest.requireActual('../../services/browserRuntime/browserLauncher'),
  launchBrowser: (...a: unknown[]) => (mockLaunch as any)(...a),
  releaseBrowserResources: async () => ({ page: 'none', context: 'none', browser: 'none' }),
}));

import http from 'http';
import type { AddressInfo } from 'net';
import * as rpaEnv from '../../services/rpaWorker/rpaEnv';
import * as healthServerModule from '../../workers/healthServer';

const { startHealthServer } = healthServerModule;
// Read off the namespace (not a named import) so a missing export fails ITS test, not the whole suite.
const postureGauges = (): ReadonlyArray<{ name: string }> =>
  ((healthServerModule as unknown as { WORKER_POSTURE_GAUGES?: ReadonlyArray<{ name: string }> }).WORKER_POSTURE_GAUGES ?? []);

// A launch error that names a host, a connection string and a path: none of it may reach /health.
const LEAKY = "browserType.launch: Target crashed\npostgres://svc:s3cret@10.0.0.5:5432/db at /root/.cache/ms-playwright";

let errSpy: jest.SpyInstance;
beforeEach(() => {
  rpaEnv.__resetRpaEnvStateForTests();
  rpaEnv.__setRpaPlaywrightLoaderForTests(async () => ({ chromium: { launch: jest.fn() } }));
  mockLaunch.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  rpaEnv.__setRpaPlaywrightLoaderForTests(null);
  jest.restoreAllMocks();
});

const ok = () => mockLaunch.mockResolvedValueOnce({ close: async () => undefined });
const fail = (msg: string) => mockLaunch.mockRejectedValueOnce(new Error(msg));
async function probeAgain() {
  rpaEnv.resetRpaEnvCache();
  return rpaEnv.rpaEnvReady();
}
const transitionErrors = () => errSpy.mock.calls.filter((c) => String(c[0]).includes('READY -> NOT READY'));

describe('G F3: rpaEnv readiness is visible (secret-free)', () => {
  it('starts unknown, before any probe', () => {
    expect(rpaEnv.getRpaEnvReadiness()).toEqual({ status: 'unknown', reason_code: null });
  });

  it('a successful probe -> ready, no reason', async () => {
    ok();
    await rpaEnv.rpaEnvReady();
    expect(rpaEnv.getRpaEnvReadiness()).toEqual({ status: 'ready', reason_code: null });
  });

  it('a launch failure -> not_ready with a closed-union code; the raw message is not carried', async () => {
    fail(LEAKY);
    await rpaEnv.rpaEnvReady();
    const r = rpaEnv.getRpaEnvReadiness();
    expect(r).toEqual({ status: 'not_ready', reason_code: 'PLAYWRIGHT_LAUNCH_FAILED' });
    const text = JSON.stringify(r);
    for (const leak of ['s3cret', '10.0.0.5', 'postgres', 'Target crashed', '/root']) expect(text).not.toContain(leak);
  });

  it.each([
    ["Executable doesn't exist at /x/chrome", 'PLAYWRIGHT_BROWSERS_NOT_INSTALLED'],
    ['anything else at all', 'PLAYWRIGHT_LAUNCH_FAILED'],
  ])('maps %j to %s', async (msg, code) => {
    fail(msg);
    await rpaEnv.rpaEnvReady();
    expect(rpaEnv.getRpaEnvReadiness().reason_code).toBe(code);
  });

  it('outside the worker the refusal maps to BROWSER_RUNTIME_NOT_WORKER (no launch)', async () => {
    rpaEnv.__setRpaPlaywrightLoaderForTests(null); // real runtime gate: jest is not the worker
    const saved = process.env.OMNIVYRA_BROWSER_RUNTIME;
    delete process.env.OMNIVYRA_BROWSER_RUNTIME;
    try {
      await rpaEnv.rpaEnvReady();
    } finally {
      if (saved !== undefined) process.env.OMNIVYRA_BROWSER_RUNTIME = saved;
    }
    expect(rpaEnv.getRpaEnvReadiness()).toEqual({ status: 'not_ready', reason_code: 'BROWSER_RUNTIME_NOT_WORKER' });
    expect(mockLaunch).not.toHaveBeenCalled();
  });

  it('a recovery -> ready again', async () => {
    fail('boom');
    await rpaEnv.rpaEnvReady();
    ok();
    await probeAgain();
    expect(rpaEnv.getRpaEnvReadiness()).toEqual({ status: 'ready', reason_code: null });
  });
});

describe('G F3: READY -> NOT READY logs at error level, once per transition', () => {
  it('READY then a failure -> exactly one console.error naming the code', async () => {
    ok();
    await rpaEnv.rpaEnvReady();
    expect(transitionErrors()).toHaveLength(0);
    fail(LEAKY);
    await probeAgain();
    expect(transitionErrors()).toHaveLength(1);
    expect(String(transitionErrors()[0][0])).toContain('PLAYWRIGHT_LAUNCH_FAILED');
  });

  it('a second consecutive failure does not log the transition again', async () => {
    ok();
    await rpaEnv.rpaEnvReady();
    fail('one');
    await probeAgain();
    fail('two');
    await probeAgain();
    expect(transitionErrors()).toHaveLength(1);
  });

  it('a failure with no READY before it (unknown -> not_ready) is not a transition', async () => {
    fail('boot failure');
    await rpaEnv.rpaEnvReady();
    expect(transitionErrors()).toHaveLength(0);
  });

  it('READY -> NOT READY -> READY -> NOT READY logs twice', async () => {
    ok(); await rpaEnv.rpaEnvReady();
    fail('a'); await probeAgain();
    ok(); await probeAgain();
    fail('b'); await probeAgain();
    expect(transitionErrors()).toHaveLength(2);
  });
});

describe('G F3 + CT decision: readiness is on the token-gated /metrics, never on the public /health', () => {
  const TOKEN = 'rpa-metrics-test-token';
  let server: http.Server;
  let port = 0;
  let savedToken: string | undefined;
  beforeEach(async () => {
    savedToken = process.env.OBSERVABILITY_EXPORT_TOKEN;
    process.env.OBSERVABILITY_EXPORT_TOKEN = TOKEN;
    server = startHealthServer(0);
    await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    if (savedToken === undefined) delete process.env.OBSERVABILITY_EXPORT_TOKEN; else process.env.OBSERVABILITY_EXPORT_TOKEN = savedToken;
  });
  const get = async (p: string, headers: Record<string, string> = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers });
    return { status: r.status, text: await r.text() };
  };
  const metrics = () => get('/metrics', { authorization: `Bearer ${TOKEN}` });
  const gaugeLine = (text: string) => text.split('\n').filter((l) => l.startsWith('omnivyra_rpa_env_ready'));

  it('/health carries NO rpa field in any state (exactly status, uptime, cron_status, browser_runtime (C10), ts)', async () => {
    for (const step of [async () => undefined, async () => { fail(LEAKY); await rpaEnv.rpaEnvReady(); }]) {
      await step();
      const { status, text } = await get('/health');
      expect(status).toBe(200);
      // server-login branch C10: + browser_runtime (one coarse word; G-reviewed there); still no rpa field
      expect(Object.keys(JSON.parse(text)).sort()).toEqual(['browser_runtime', 'cron_status', 'status', 'ts', 'uptime']);
      expect(text).not.toMatch(/rpa/i);
    }
  });

  it('/metrics with the token: unknown before any probe -> gauge 0, status="unknown", reason="none"', async () => {
    const { status, text } = await metrics();
    expect(status).toBe(200);
    expect(text).toContain('# TYPE omnivyra_rpa_env_ready gauge');
    expect(gaugeLine(text)).toEqual(['omnivyra_rpa_env_ready{reason="none",status="unknown"} 0']);
  });

  it('/metrics with the token: a leaky launch failure -> gauge 0 with the closed code; nothing of the raw error', async () => {
    fail(LEAKY);
    await rpaEnv.rpaEnvReady();
    const { status, text } = await metrics();
    expect(status).toBe(200);
    expect(gaugeLine(text)).toEqual(['omnivyra_rpa_env_ready{reason="PLAYWRIGHT_LAUNCH_FAILED",status="not_ready"} 0']);
    for (const leak of ['s3cret', '10.0.0.5', 'postgres', 'Target crashed', '/root']) expect(text).not.toContain(leak);
  });

  it('/metrics with the token: ready -> gauge 1', async () => {
    ok();
    await rpaEnv.rpaEnvReady();
    expect(gaugeLine((await metrics()).text)).toEqual(['omnivyra_rpa_env_ready{reason="none",status="ready"} 1']);
  });

  it('the token is REQUIRED: no token -> 401, wrong token -> 401, token unset -> 404; none of them carries the gauge', async () => {
    fail(LEAKY);
    await rpaEnv.rpaEnvReady();
    const none = await get('/metrics');
    const wrong = await get('/metrics', { authorization: 'Bearer wrong' });
    expect(none.status).toBe(401);
    expect(wrong.status).toBe(401);
    delete process.env.OBSERVABILITY_EXPORT_TOKEN;
    const dark = await get('/metrics', { authorization: `Bearer ${TOKEN}` });
    expect(dark.status).toBe(404);
    for (const r of [none, wrong, dark]) expect(r.text).not.toContain('omnivyra_rpa_env');
  });

  it('ONE list of worker posture gauges: the rpa gauge is declared in WORKER_POSTURE_GAUGES', () => {
    expect(postureGauges().map((g) => g.name)).toContain('omnivyra_rpa_env_ready');
  });
});
