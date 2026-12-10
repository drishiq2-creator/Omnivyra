/**
 * Package D (e): orphanBrowserSweep on a FAKE process table. /proc is a temp directory with hand-written
 * cmdline + stat files; kill is a spy. Nothing real is signalled.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  BROWSER_MARKER_SWITCH, __resetBrowserRegistryForTests, __setBrowserRuntimeEnvForTests, __setProcessHealthReaderForTests,
  closeBrowserWithin, launchBrowser, openBrowserSummary,
} from '../../services/browserRuntime/browserLauncher';
import {
  ORPHAN_MIN_AGE_MS, __resetOrphanSweepForTests, sweepOrphanBrowsers, type OrphanSweepDeps,
} from '../../services/browserRuntime/orphanBrowserSweep';

const SELF = 4242;
const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
let procRoot: string;
let kill: jest.Mock;
let t: number;

function proc(pid: number, ppid: number, argv: string[], comm = 'chrome'): void {
  fs.mkdirSync(path.join(procRoot, String(pid)), { recursive: true });
  fs.writeFileSync(path.join(procRoot, String(pid), 'cmdline'), argv.join('\0') + '\0');
  fs.writeFileSync(path.join(procRoot, String(pid), 'stat'), `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194560`);
}
const browserArgv = (id: string) => ['/ms-playwright/chromium/chrome', '--headless', `${BROWSER_MARKER_SWITCH}${id}`];
function deps(tracked: string[] = [], extra: Partial<OrphanSweepDeps> = {}): OrphanSweepDeps {
  return { procRoot, platform: 'linux', selfPid: SELF, now: () => t, kill, registeredIds: () => new Set(tracked), ...extra };
}

beforeEach(() => {
  procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-proc-orphan-'));
  kill = jest.fn();
  t = 1_000_000;
  __resetOrphanSweepForTests();
  proc(1, 0, ['/usr/bin/tini', '--', 'docker-entrypoint.sh'], 'tini');
  proc(SELF, 1, ['node', 'dist/backend/workers/main.js'], 'node');
});
afterEach(() => { fs.rmSync(procRoot, { recursive: true, force: true }); });

describe('orphanBrowserSweep', () => {
  it('kills an untracked marked browser of this process only after it has been an orphan for the minimum age', () => {
    proc(500, SELF, browserArgv(ID_A));
    proc(501, 500, browserArgv(ID_A), 'chrome-zygote');      // a child carrying the marker: not a leader
    expect(sweepOrphanBrowsers(deps())).toEqual({ marked: 1, pending: 1, killed: 0, kill_failed: 0 });
    t += ORPHAN_MIN_AGE_MS - 1;
    expect(sweepOrphanBrowsers(deps()).killed).toBe(0);
    expect(kill).not.toHaveBeenCalled();
    t += 1;
    expect(sweepOrphanBrowsers(deps()).killed).toBe(1);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(-500, 'SIGKILL');       // the GROUP of the leader, never the child alone
  });

  it('kills an orphan re-parented to PID 1 (tini)', () => {
    proc(600, 1, browserArgv(ID_A));
    sweepOrphanBrowsers(deps());
    t += ORPHAN_MIN_AGE_MS;
    expect(sweepOrphanBrowsers(deps()).killed).toBe(1);
    expect(kill).toHaveBeenCalledWith(-600, 'SIGKILL');
  });

  it('CONTROL: never touches a browser the launcher still tracks, however old', () => {
    proc(500, SELF, browserArgv(ID_A));
    sweepOrphanBrowsers(deps([ID_A]));
    t += ORPHAN_MIN_AGE_MS * 10;
    expect(sweepOrphanBrowsers(deps([ID_A]))).toEqual({ marked: 1, pending: 0, killed: 0, kill_failed: 0 });
    expect(kill).not.toHaveBeenCalled();
  });

  it('CONTROL: never touches a process WITHOUT the marker (a PDF chromium, node, anything else)', () => {
    proc(700, SELF, ['/ms-playwright/chromium/chrome', '--headless', '--disable-gpu']);
    proc(701, 1, ['/usr/bin/some-daemon']);
    sweepOrphanBrowsers(deps());
    t += ORPHAN_MIN_AGE_MS * 10;
    expect(sweepOrphanBrowsers(deps())).toEqual({ marked: 0, pending: 0, killed: 0, kill_failed: 0 });
    expect(kill).not.toHaveBeenCalled();
  });

  it('CONTROL: never touches a marked browser owned by ANOTHER node process (a harness / test child)', () => {
    proc(800, 1, ['node', 'harness.js'], 'node');
    proc(801, 800, browserArgv(ID_B));
    sweepOrphanBrowsers(deps());
    t += ORPHAN_MIN_AGE_MS * 10;
    expect(sweepOrphanBrowsers(deps()).killed).toBe(0);
    expect(kill).not.toHaveBeenCalled();
  });

  it('an unreadable parent (no stat file) is NOT ours: not killed', () => {
    fs.mkdirSync(path.join(procRoot, '900'));
    fs.writeFileSync(path.join(procRoot, '900', 'cmdline'), browserArgv(ID_A).join('\0'));
    sweepOrphanBrowsers(deps());
    t += ORPHAN_MIN_AGE_MS * 10;
    expect(sweepOrphanBrowsers(deps()).killed).toBe(0);
    expect(kill).not.toHaveBeenCalled();
  });

  it('the age clock restarts when the id is tracked again in between (a re-registered id is not an old orphan)', () => {
    proc(500, SELF, browserArgv(ID_A));
    sweepOrphanBrowsers(deps());                               // orphan, first seen at t0
    t += ORPHAN_MIN_AGE_MS / 2;
    sweepOrphanBrowsers(deps([ID_A]));                         // tracked: forgotten
    t += ORPHAN_MIN_AGE_MS / 2 + 1;
    expect(sweepOrphanBrowsers(deps()).killed).toBe(0);        // first seen again now
    expect(kill).not.toHaveBeenCalled();
  });

  it('falls back to the pid when the group kill throws, and counts a double failure', () => {
    proc(500, SELF, browserArgv(ID_A));
    proc(510, SELF, browserArgv(ID_B));
    kill.mockImplementation((pid: number) => {
      if (pid === -500) throw new Error('ESRCH');
      if (pid === -510 || pid === 510) throw new Error('EPERM');
    });
    sweepOrphanBrowsers(deps());
    t += ORPHAN_MIN_AGE_MS;
    const r = sweepOrphanBrowsers(deps());
    expect(r.killed).toBe(1);
    expect(r.kill_failed).toBe(1);
    expect(kill).toHaveBeenCalledWith(500, 'SIGKILL');
  });

  it('does nothing off Linux, with an unreadable /proc, or when the registry cannot be read', () => {
    proc(500, SELF, browserArgv(ID_A));
    const zero = { marked: 0, pending: 0, killed: 0, kill_failed: 0 };
    expect(sweepOrphanBrowsers(deps([], { platform: 'win32' }))).toEqual(zero);
    expect(sweepOrphanBrowsers(deps([], { procRoot: path.join(procRoot, 'missing') }))).toEqual(zero);
    expect(sweepOrphanBrowsers(deps([], { registeredIds: () => { throw new Error('x'); } }))).toEqual(zero);
    expect(kill).not.toHaveBeenCalled();
  });

  it('the default minimum age is above the 10 min sign-in TTL plus a margin, and above the 60 s launch timeout', () => {
    expect(ORPHAN_MIN_AGE_MS).toBeGreaterThanOrEqual(10 * 60_000 + 5 * 60_000);
  });
});

/**
 * SN Agent C (adoption check): the DEFAULT registry wiring (no injected registeredIds -> openBrowserSummary()) against
 * a browser launched through the REAL launchBrowser. A live session's browser is never swept however old; the same
 * browser becomes an orphan only after closeBrowserWithin gave up on it ('failed': close hung, no pid found) - the
 * exact gap the sweep exists for - and is then killed only after the minimum age.
 */
describe('orphanBrowserSweep x the real launcher registry (live sessions are never swept)', () => {
  let spies: jest.SpyInstance[] = [];
  beforeEach(() => {
    __resetBrowserRegistryForTests();
    __setBrowserRuntimeEnvForTests({ OMNIVYRA_BROWSER_RUNTIME: 'worker' });
    __setProcessHealthReaderForTests(() => ({ zombies: 0, pidsCurrent: 10, pidsMax: 10_000 }));
    spies = (['warn', 'info'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
  });
  afterEach(() => {
    __resetBrowserRegistryForTests();
    __setBrowserRuntimeEnvForTests(null);
    __setProcessHealthReaderForTests(null);
    spies.forEach((s) => s.mockRestore());
  });

  it('a browser the launcher tracks (a live sign-in) is NEVER killed; once the launcher drops it, it is killed only after the minimum age', async () => {
    let launchArgs: string[] = [];
    const hungBrowser = { close: () => new Promise<void>(() => undefined) };   // the close that hangs
    const playwright = { chromium: { launch: jest.fn(async (o: { args: string[] }) => { launchArgs = o.args; return hungBrowser as never; }) } };
    const browser = await launchBrowser({ purpose: 'salesnav-login', playwright: playwright as never });
    const marker = launchArgs.find((a) => a.startsWith(BROWSER_MARKER_SWITCH))!;
    const id = marker.slice(BROWSER_MARKER_SWITCH.length);
    expect(openBrowserSummary().map((e) => e.id)).toEqual([id]);
    proc(500, SELF, ['/ms-playwright/chromium/chrome', '--headless', marker]);
    const realRegistry = { procRoot, platform: 'linux' as const, selfPid: SELF, now: () => t, kill };   // NO registeredIds
    // live: tracked, however long the sign-in lasts
    expect(sweepOrphanBrowsers(realRegistry)).toEqual({ marked: 1, pending: 0, killed: 0, kill_failed: 0 });
    t += ORPHAN_MIN_AGE_MS * 4;
    expect(sweepOrphanBrowsers(realRegistry).killed).toBe(0);
    expect(kill).not.toHaveBeenCalled();
    // the launcher gives up: close hangs and no marked pid is found in ITS /proc -> 'failed', registry entry deleted
    expect(await closeBrowserWithin(browser, 10)).toBe('failed');
    expect(openBrowserSummary()).toEqual([]);
    expect(sweepOrphanBrowsers(realRegistry)).toEqual({ marked: 1, pending: 1, killed: 0, kill_failed: 0 });
    t += ORPHAN_MIN_AGE_MS - 1;
    expect(sweepOrphanBrowsers(realRegistry).killed).toBe(0);
    t += 1;
    expect(sweepOrphanBrowsers(realRegistry).killed).toBe(1);
    expect(kill).toHaveBeenCalledWith(-500, 'SIGKILL');
  });
});
