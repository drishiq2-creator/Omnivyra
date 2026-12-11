/**
 * G D2 finding G2 (MEDIUM, test gap): a gauge that throws must cost only ITSELF, never the scrape. Mutant G2 (rethrow
 * from renderWorkerPostureGauges' per-gauge catch) survived every test: a throwing gauge would have turned /metrics
 * into a 500 and lost the registry metrics too.
 *
 *   - renderWorkerPostureGauges(gauges = WORKER_POSTURE_GAUGES) takes an injectable list.
 *   - a throwing gauge next to a good one: the good line renders; the throwing gauge leaves NO orphan HELP/TYPE lines,
 *     whether it throws in read() or part-way through rendering its series.
 *   - end to end: the real rpa gauge throwing -> /metrics is still 200 with the registry lines.
 *   - control: the good gauge alone renders.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import * as rpaEnv from '../../services/rpaWorker/rpaEnv';
import * as healthServerModule from '../../workers/healthServer';

type Gauge = { name: string; help: string; read: () => ReadonlyArray<{ labels: Record<string, string>; value: number }> };
// Called through the namespace with a list argument, so a missing parameter fails these tests, not the suite.
const render = (gauges?: readonly Gauge[]): string =>
  (healthServerModule.renderWorkerPostureGauges as unknown as (g?: readonly Gauge[]) => string)(gauges);

const GOOD: Gauge = { name: 'omnivyra_test_good', help: 'good', read: () => [{ labels: { k: 'v' }, value: 1 }] };
const THROWS_IN_READ: Gauge = { name: 'omnivyra_test_throws_read', help: 'bad', read: () => { throw new Error('read boom'); } };
const THROWS_MID_RENDER: Gauge = {
  name: 'omnivyra_test_throws_mid',
  help: 'bad',
  read: () => [
    { labels: { k: 'first' }, value: 1 },
    { get labels(): Record<string, string> { throw new Error('label boom'); }, value: 1 },
  ],
};

describe('G2: one throwing posture gauge never costs the scrape', () => {
  it('CONTROL: the good gauge alone renders HELP, TYPE and its line', () => {
    expect(render([GOOD])).toBe('# HELP omnivyra_test_good good\n# TYPE omnivyra_test_good gauge\nomnivyra_test_good{k="v"} 1\n');
  });

  it.each([
    ['throws in read()', THROWS_IN_READ],
    ['throws part-way through its series', THROWS_MID_RENDER],
  ])('a gauge that %s, before and after a good one: the good one renders, no orphan line of the bad one', (_label, bad) => {
    for (const list of [[bad, GOOD], [GOOD, bad]]) {
      let out = '';
      expect(() => { out = render(list); }).not.toThrow();
      expect(out).toContain('omnivyra_test_good{k="v"} 1');
      expect(out).not.toContain(bad.name);
      expect(out).toBe(render([GOOD]));
    }
  });

  it('the default list is WORKER_POSTURE_GAUGES', () => {
    expect(render()).toBe(render(healthServerModule.WORKER_POSTURE_GAUGES as unknown as Gauge[]));
    expect(render()).toContain('omnivyra_rpa_env_ready');
  });
});

describe('G2 end to end: the real rpa gauge throwing -> /metrics still 200 with the registry lines', () => {
  const TOKEN = 'g2-metrics-token';
  let server: http.Server;
  let port = 0;
  let saved: string | undefined;
  beforeEach(async () => {
    saved = process.env.OBSERVABILITY_EXPORT_TOKEN;
    process.env.OBSERVABILITY_EXPORT_TOKEN = TOKEN;
    server = healthServerModule.startHealthServer(0);
    await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await new Promise<void>((r) => server.close(() => r()));
    if (saved === undefined) delete process.env.OBSERVABILITY_EXPORT_TOKEN; else process.env.OBSERVABILITY_EXPORT_TOKEN = saved;
  });
  const scrape = async () => {
    const r = await fetch(`http://127.0.0.1:${port}/metrics`, { headers: { authorization: `Bearer ${TOKEN}` } });
    return { status: r.status, text: await r.text() };
  };

  it('CONTROL: healthy -> 200 with the registry lines and the rpa gauge', async () => {
    const { status, text } = await scrape();
    expect(status).toBe(200);
    expect(text).toContain('observability_series ');
    expect(text).toContain('omnivyra_rpa_env_ready{');
  });

  it('getRpaEnvReadiness throws -> still 200, registry lines served, no rpa line and no orphan HELP/TYPE', async () => {
    jest.spyOn(rpaEnv, 'getRpaEnvReadiness').mockImplementation(() => { throw new Error('readiness boom'); });
    const { status, text } = await scrape();
    expect(status).toBe(200);
    expect(text).toContain('observability_series ');
    expect(text).toContain('observability_process_start_time_seconds ');
    expect(text).not.toContain('omnivyra_rpa_env_ready');
  });
});
