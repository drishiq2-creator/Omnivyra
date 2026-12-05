/**
 * G F3 (BROWSER-ENV-1 review, LOW): a Linux launch failure of the rpa-env-probe was only a console.warn, so a worker
 * whose Chromium stopped launching (for example after the env scrub) looked healthy everywhere an operator looks.
 *
 * Fix under test:
 *   - rpaEnv keeps a secret-free readiness: 'unknown' (never probed) | 'ready' | 'not_ready', plus a CLOSED-UNION reason
 *     code. The raw launch error never leaves rpaEnv's own log line: /health is served on a PUBLIC port.
 *   - the worker's existing /health output carries it (rpa_env, rpa_env_reason).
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
import { startHealthServer } from '../../workers/healthServer';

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

describe('G F3: the worker /health output carries the readiness', () => {
  let server: http.Server;
  let port = 0;
  beforeEach(async () => {
    server = startHealthServer(0);
    await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => { await new Promise<void>((r) => server.close(() => r())); });
  const health = async () => {
    const r = await fetch(`http://127.0.0.1:${port}/health`);
    return { status: r.status, text: await r.text() };
  };

  it('unknown before any probe', async () => {
    const { status, text } = await health();
    expect(status).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ rpa_env: 'unknown', rpa_env_reason: null });
  });

  it('not_ready + code after a leaky launch failure; nothing of the raw error is served', async () => {
    fail(LEAKY);
    await rpaEnv.rpaEnvReady();
    const { status, text } = await health();
    expect(status).toBe(200); // still 200: Railway restarts only on 5xx, and a not-ready browser must not crash-loop the worker
    expect(JSON.parse(text)).toMatchObject({ status: 'ok', rpa_env: 'not_ready', rpa_env_reason: 'PLAYWRIGHT_LAUNCH_FAILED' });
    for (const leak of ['s3cret', '10.0.0.5', 'postgres', 'Target crashed', '/root']) expect(text).not.toContain(leak);
  });

  it('ready after a good probe', async () => {
    ok();
    await rpaEnv.rpaEnvReady();
    expect(JSON.parse((await health()).text)).toMatchObject({ rpa_env: 'ready', rpa_env_reason: null });
  });
});
