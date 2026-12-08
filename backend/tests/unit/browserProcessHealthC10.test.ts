/**
 * C10: the process-health guard (browserRuntime/processHealth) and its use in launchBrowser. A /proc + cgroup FIXTURE
 * on disk (temp dir); no real Chromium. Over the threshold -> the launch is REFUSED (BROWSER_RUNTIME_REFUSED, not
 * attempted); CONTROL: under it -> the launch happens. Unreadable values never refuse (no evidence of pressure).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  countZombies, processHealthRefusal, processHealthStatus, readProcessHealth, PIDS_REFUSE_RATIO, ZOMBIE_REFUSE_COUNT,
} from '../../services/browserRuntime/processHealth';
import {
  __setBrowserRuntimeEnvForTests, __setProcessHealthReaderForTests, isBrowserRuntimeRefused, launchBrowser, releaseBrowserResources,
} from '../../services/browserRuntime/browserLauncher';

let root: string;
const proc = () => path.join(root, 'proc');
const cg = () => path.join(root, 'cgroup');
function fixture(opts: { zombies: number; running: number; pidsCurrent?: string; pidsMax?: string; v1?: boolean }) {
  fs.mkdirSync(proc(), { recursive: true });
  let pid = 100;
  const add = (state: string, comm: string) => {
    const d = path.join(proc(), String(pid++));
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'stat'), `${pid} (${comm}) ${state} 1 1 1 0 -1`);
  };
  for (let i = 0; i < opts.zombies; i += 1) add('Z', 'chrome (zygote)');            // comm with a space and parens
  for (let i = 0; i < opts.running; i += 1) add('S', 'node');
  fs.mkdirSync(path.join(proc(), 'self'), { recursive: true });                       // non-numeric entries ignored
  const dir = opts.v1 ? path.join(cg(), 'pids') : cg();
  fs.mkdirSync(dir, { recursive: true });
  if (opts.pidsCurrent !== undefined) fs.writeFileSync(path.join(dir, 'pids.current'), `${opts.pidsCurrent}\n`);
  if (opts.pidsMax !== undefined) fs.writeFileSync(path.join(dir, 'pids.max'), `${opts.pidsMax}\n`);
}
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'c10-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); __setProcessHealthReaderForTests(null); __setBrowserRuntimeEnvForTests(null); });

describe('C10: reading /proc and the pids cgroup', () => {
  it('counts zombies by the state after the comm (a comm with spaces / parens is handled)', () => {
    fixture({ zombies: 3, running: 4 });
    expect(countZombies(proc())).toBe(3);
  });
  it('cgroup v2 and v1 pids files; "max" (no limit) is null', () => {
    fixture({ zombies: 0, running: 1, pidsCurrent: '120', pidsMax: '1000' });
    expect(readProcessHealth({ procRoot: proc(), cgroupRoot: cg() })).toEqual({ zombies: 0, pidsCurrent: 120, pidsMax: 1000 });
    fs.rmSync(root, { recursive: true, force: true }); root = fs.mkdtempSync(path.join(os.tmpdir(), 'c10-'));
    fixture({ zombies: 0, running: 1, pidsCurrent: '7', pidsMax: 'max', v1: true });
    expect(readProcessHealth({ procRoot: proc(), cgroupRoot: cg() })).toEqual({ zombies: 0, pidsCurrent: 7, pidsMax: null });
  });
  it('nothing readable -> all null, status unknown, NO refusal', () => {
    const h = readProcessHealth({ procRoot: path.join(root, 'nope'), cgroupRoot: path.join(root, 'nope') });
    expect(h).toEqual({ zombies: null, pidsCurrent: null, pidsMax: null });
    expect(processHealthRefusal(h)).toBeNull();
    expect(processHealthStatus(h)).toBe('unknown');
  });
});

describe('C10: the thresholds (pure)', () => {
  const max = 1000;
  it(`pids at ${PIDS_REFUSE_RATIO * 100}% of max -> refused; CONTROL: one below -> allowed`, () => {
    expect(processHealthRefusal({ zombies: 0, pidsCurrent: Math.floor(max * PIDS_REFUSE_RATIO), pidsMax: max })).toBe('process_health:pids_pressure');
    expect(processHealthRefusal({ zombies: 0, pidsCurrent: Math.floor(max * PIDS_REFUSE_RATIO) - 1, pidsMax: max })).toBeNull();
  });
  it(`${ZOMBIE_REFUSE_COUNT} zombies -> refused; CONTROL: one fewer -> allowed`, () => {
    expect(processHealthRefusal({ zombies: ZOMBIE_REFUSE_COUNT, pidsCurrent: null, pidsMax: null })).toBe('process_health:zombies');
    expect(processHealthRefusal({ zombies: ZOMBIE_REFUSE_COUNT - 1, pidsCurrent: null, pidsMax: null })).toBeNull();
    expect(processHealthStatus({ zombies: ZOMBIE_REFUSE_COUNT, pidsCurrent: null, pidsMax: null })).toBe('pressure');
  });
});

describe('C10: launchBrowser refuses under pressure (not attempted); CONTROL: launches under the threshold', () => {
  const pw = () => {
    const launch = jest.fn(async () => ({ close: jest.fn(async () => undefined), on: () => undefined }));
    return { launch, playwright: { chromium: { launch } } };
  };
  beforeEach(() => __setBrowserRuntimeEnvForTests({ OMNIVYRA_BROWSER_RUNTIME: 'worker' } as never));

  it('the /proc fixture over the zombie threshold -> BROWSER_RUNTIME_REFUSED, Chromium never launched', async () => {
    fixture({ zombies: ZOMBIE_REFUSE_COUNT, running: 2, pidsCurrent: '10', pidsMax: '1000' });
    __setProcessHealthReaderForTests(() => readProcessHealth({ procRoot: proc(), cgroupRoot: cg() }));
    const p = pw();
    const err = await launchBrowser({ purpose: 'salesnav-reader', playwright: p.playwright as never }).catch((e) => e);
    expect(isBrowserRuntimeRefused(err)).toBe(true);
    expect(String(err.message)).toContain('process_health:zombies');
    expect(p.launch).not.toHaveBeenCalled();
  });
  it('pids pressure -> refused', async () => {
    fixture({ zombies: 0, running: 2, pidsCurrent: '900', pidsMax: '1000' });
    __setProcessHealthReaderForTests(() => readProcessHealth({ procRoot: proc(), cgroupRoot: cg() }));
    const p = pw();
    expect(isBrowserRuntimeRefused(await launchBrowser({ purpose: 'salesnav-reader', playwright: p.playwright as never }).catch((e) => e))).toBe(true);
    expect(p.launch).not.toHaveBeenCalled();
  });
  it('CONTROL: under both thresholds -> Chromium is launched', async () => {
    fixture({ zombies: 2, running: 2, pidsCurrent: '100', pidsMax: '1000' });
    __setProcessHealthReaderForTests(() => readProcessHealth({ procRoot: proc(), cgroupRoot: cg() }));
    const p = pw();
    const b = await launchBrowser({ purpose: 'salesnav-reader', playwright: p.playwright as never });
    expect(p.launch).toHaveBeenCalledTimes(1);
    await releaseBrowserResources({ browser: b });
  });
  it('a reader that THROWS never refuses (no evidence) and never breaks the launch', async () => {
    __setProcessHealthReaderForTests(() => { throw new Error('boom'); });
    const p = pw();
    const b = await launchBrowser({ purpose: 'salesnav-reader', playwright: p.playwright as never });
    expect(p.launch).toHaveBeenCalledTimes(1);
    await releaseBrowserResources({ browser: b });
  });
});

describe('C10 (CT 12-08): browser-runtime health is a token-gated /metrics posture gauge, NOT on the public /health', () => {
  const TOKEN = 'c10-metrics-test-token';
  const fetchText = (port: number, p: string, headers: Record<string, string> = {}) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    require('http').get({ host: '127.0.0.1', port, path: p, headers }, (res: any) => {
      let s = ''; res.on('data', (c: string) => { s += c; }); res.on('end', () => resolve({ status: res.statusCode, text: s }));
    }).on('error', reject);
  });
  async function withServer(fn: (port: number) => Promise<void>) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const H = require('../../workers/healthServer');
    const saved = process.env.OBSERVABILITY_EXPORT_TOKEN;
    process.env.OBSERVABILITY_EXPORT_TOKEN = TOKEN;
    const server = H.startHealthServer(0);
    await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
    try { await fn((server.address() as { port: number }).port); } finally {
      await new Promise<void>((r) => server.close(() => r()));
      if (saved === undefined) delete process.env.OBSERVABILITY_EXPORT_TOKEN; else process.env.OBSERVABILITY_EXPORT_TOKEN = saved;
    }
  }

  it('/health has NO browser_runtime field (public port answers liveness only)', async () => {
    await withServer(async (port) => {
      const { status, text } = await fetchText(port, '/health');
      expect(status).toBe(200);
      expect(Object.keys(JSON.parse(text)).sort()).toEqual(['cron_status', 'status', 'ts', 'uptime']);
      expect(text).not.toMatch(/browser_runtime/);
    });
  });

  it('/metrics WITH the token carries omnivyra_browser_runtime_ok{status} as one closed word', async () => {
    await withServer(async (port) => {
      const { status, text } = await fetchText(port, '/metrics', { authorization: `Bearer ${TOKEN}` });
      expect(status).toBe(200);
      expect(text).toContain('# TYPE omnivyra_browser_runtime_ok gauge');
      const lines = text.split('\n').filter((l) => l.startsWith('omnivyra_browser_runtime_ok{'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^omnivyra_browser_runtime_ok\{status="(ok|pressure|unknown)"\} [01]$/);
    });
  });

  it('CONTROL: /metrics WITHOUT the token -> 401 and no browser-runtime gauge', async () => {
    await withServer(async (port) => {
      const { status, text } = await fetchText(port, '/metrics');
      expect(status).toBe(401);
      expect(text).not.toContain('omnivyra_browser_runtime');
    });
  });

  it('the gauge value is 1 only for ok (pressure and unknown are 0) and it is in THE ONE posture list', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const H = require('../../workers/healthServer');
    const g = H.WORKER_POSTURE_GAUGES.find((x: { name: string }) => x.name === 'omnivyra_browser_runtime_ok');
    expect(g).toBeDefined();
    for (const [word, value] of [['ok', 1], ['pressure', 0], ['unknown', 0]] as const) {
      H.__resetBrowserRuntimeStatusCacheForTests();
      const read = word === 'ok' ? () => ({ zombies: 0, pidsCurrent: 1, pidsMax: 100 })
        : word === 'pressure' ? () => ({ zombies: 0, pidsCurrent: 99, pidsMax: 100 })
        : () => { throw new Error('unreadable'); };
      H.browserRuntimeStatus(Date.now(), read);           // primes the 5 s cache the gauge reads
      expect(g.read()).toEqual([{ labels: { status: word }, value }]);
    }
    H.__resetBrowserRuntimeStatusCacheForTests();
  });
});

describe('G-FLOW N-6: fallback cap and /health cache', () => {
  it('the registry cap refuses the (MAX+1)th open browser even when /proc is unreadable; CONTROL: under the cap launches', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const L = require('../../services/browserRuntime/browserLauncher');
    L.__setBrowserRuntimeEnvForTests({ OMNIVYRA_BROWSER_RUNTIME: 'worker' });
    L.__setProcessHealthReaderForTests(() => ({ zombies: null, pidsCurrent: null, pidsMax: null }));
    const launch = jest.fn(async () => ({ close: jest.fn(async () => undefined), on: () => undefined }));
    const opened: unknown[] = [];
    for (let i = 0; i < L.MAX_OPEN_BROWSERS; i += 1) opened.push(await L.launchBrowser({ purpose: 'salesnav-reader', playwright: { chromium: { launch } } }));
    const err = await L.launchBrowser({ purpose: 'salesnav-reader', playwright: { chromium: { launch } } }).catch((e: unknown) => e);
    expect(L.isBrowserRuntimeRefused(err)).toBe(true);
    expect(String((err as Error).message)).toContain('process_health:open_browsers');
    expect(launch).toHaveBeenCalledTimes(L.MAX_OPEN_BROWSERS);
    for (const b of opened) await L.releaseBrowserResources({ browser: b });
  });
  it('/health reads /proc at most once per 5 s', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const H = require('../../workers/healthServer');
    H.__resetBrowserRuntimeStatusCacheForTests();
    const read = jest.fn(() => ({ zombies: 0, pidsCurrent: 1, pidsMax: 100 }));
    expect(H.browserRuntimeStatus(1_000, read)).toBe('ok');
    expect(H.browserRuntimeStatus(5_999, read)).toBe('ok');
    expect(read).toHaveBeenCalledTimes(1);
    expect(H.browserRuntimeStatus(6_000, read)).toBe('ok');                         // control: after 5 s it re-reads
    expect(read).toHaveBeenCalledTimes(2);
    H.__resetBrowserRuntimeStatusCacheForTests();
  });
});
