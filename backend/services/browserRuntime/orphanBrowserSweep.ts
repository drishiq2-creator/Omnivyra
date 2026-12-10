import fs from 'fs';
import path from 'path';
import { BROWSER_MARKER_SWITCH, openBrowserSummary } from './browserLauncher';

/**
 * Package D (e): a sweep for ORPHANED automation Chromium processes on the Linux worker.
 *
 * The C10 guard (processHealth.ts) only REFUSES new launches under pid / zombie pressure; nothing removes a browser that
 * left the launcher's registry while its process lived on. That happens when closeBrowserWithin() gives up ('failed':
 * the close hung and no marked pid was found at that moment, e.g. a launch still starting), and the registry entry is
 * deleted regardless (browserLauncher.ts closeBrowserWithin). Such a process holds pids and memory until the
 * container restarts - the profile of the 2026-11-27 ~37 h crash-loop.
 *
 * What it kills - ALL must hold (anything unreadable = not killed):
 *   1. the process's cmdline carries `--omnivyra-browser-id=<id>` (BROWSER_MARKER_SWITCH): only browsers launched
 *      through browserLauncher.ts carry it - no other process is ever a candidate;
 *   2. <id> is NOT in this process's registry (openBrowserSummary) - a live, tracked browser is never touched;
 *   3. its parent is THIS node process or PID 1 (orphans re-parent to tini) - a browser owned by another node process
 *      in the same container (a test child, a harness) is never touched;
 *   4. it has been seen as an orphan continuously for at least `minOrphanAgeMs` (default 15 min = the 10 min sign-in
 *      TTL + 5 min margin; far above the 60 s launch timeout, so a launch in progress is never swept).
 * The kill is SIGKILL to the process GROUP (Playwright starts Chromium detached, so it leads its group), falling back to
 * the pid - the same as the launcher's own force-kill. Linux only; on any other platform it does nothing.
 * Never throws. Returns counts for logging / a coarse /health word; never paths or command lines.
 */

export const ORPHAN_MIN_AGE_MS = 15 * 60_000;
export const ORPHAN_SWEEP_INTERVAL_MS = 5 * 60_000;
const MAX_PROC_ENTRIES = 20_000;

export interface OrphanSweepDeps {
  readonly procRoot?: string;
  readonly platform?: NodeJS.Platform;
  readonly selfPid?: number;
  readonly now?: () => number;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** The ids the launcher still tracks (default: openBrowserSummary()). */
  readonly registeredIds?: () => ReadonlySet<string>;
  readonly minOrphanAgeMs?: number;
}

export interface OrphanSweepResult {
  /** marker-carrying browser leaders seen (tracked or not) */
  readonly marked: number;
  /** of those, orphans not yet old enough */
  readonly pending: number;
  readonly killed: number;
  /** kill attempts that threw on both the group and the pid */
  readonly kill_failed: number;
}

/** id -> first time this sweeper saw it as an orphan. Module state: one sweeper per process. */
const firstSeenOrphan = new Map<string, number>();

function readPpid(procRoot: string, pid: string): number | null {
  try {
    const stat = fs.readFileSync(path.join(procRoot, pid, 'stat'), 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return null;
    // after "pid (comm) " come: state ppid ...
    const fields = stat.slice(close + 1).trim().split(/\s+/);
    const ppid = Number(fields[1]);
    return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
  } catch { return null; }
}

function markerId(procRoot: string, pid: string): string | null {
  try {
    const argv = fs.readFileSync(path.join(procRoot, pid, 'cmdline'), 'utf8').split('\0');
    for (const a of argv) {
      if (a.startsWith(BROWSER_MARKER_SWITCH)) {
        const id = a.slice(BROWSER_MARKER_SWITCH.length);
        return /^[0-9a-f-]{8,64}$/i.test(id) ? id : null;
      }
    }
    return null;
  } catch { return null; }
}

export function sweepOrphanBrowsers(deps: OrphanSweepDeps = {}): OrphanSweepResult {
  const empty: OrphanSweepResult = { marked: 0, pending: 0, killed: 0, kill_failed: 0 };
  try {
    if ((deps.platform ?? process.platform) !== 'linux') return empty;
    const procRoot = deps.procRoot ?? '/proc';
    const selfPid = deps.selfPid ?? process.pid;
    const now = (deps.now ?? Date.now)();
    const minAge = typeof deps.minOrphanAgeMs === 'number' && deps.minOrphanAgeMs > 0 ? deps.minOrphanAgeMs : ORPHAN_MIN_AGE_MS;
    const kill = deps.kill ?? ((pid: number, sig: NodeJS.Signals) => { process.kill(pid, sig); });
    let tracked: ReadonlySet<string>;
    try {
      tracked = deps.registeredIds ? deps.registeredIds() : new Set(openBrowserSummary().map((e) => e.id));
    } catch { return empty; }                                   // registry unreadable: never guess
    let names: string[];
    try { names = fs.readdirSync(procRoot); } catch { return empty; }

    // group the marked processes by id; the browser LEADER is the one whose parent is not itself a marked process
    const byId = new Map<string, Array<{ pid: number; ppid: number | null }>>();
    let seen = 0;
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue;
      if (++seen > MAX_PROC_ENTRIES) break;
      const id = markerId(procRoot, name);
      if (!id) continue;
      const list = byId.get(id) ?? [];
      list.push({ pid: Number(name), ppid: readPpid(procRoot, name) });
      byId.set(id, list);
    }

    let marked = 0; let pending = 0; let killed = 0; let killFailed = 0;
    const orphanIdsNow = new Set<string>();
    for (const [id, procs] of byId) {
      const pids = new Set(procs.map((p) => p.pid));
      const leaders = procs.filter((p) => p.ppid === null || !pids.has(p.ppid));
      marked += leaders.length;
      if (tracked.has(id)) continue;                              // rule 2
      // rule 3: every leader must be ours or re-parented to PID 1; an unreadable parent is NOT ours
      const ours = leaders.length > 0 && leaders.every((p) => p.ppid === selfPid || p.ppid === 1);
      if (!ours) continue;
      orphanIdsNow.add(id);
      const first = firstSeenOrphan.get(id);
      if (first === undefined) { firstSeenOrphan.set(id, now); pending += leaders.length; continue; }
      if (now - first < minAge) { pending += leaders.length; continue; } // rule 4
      for (const p of leaders) {
        try { kill(-p.pid, 'SIGKILL'); killed += 1; } catch {
          try { kill(p.pid, 'SIGKILL'); killed += 1; } catch { killFailed += 1; }
        }
      }
      firstSeenOrphan.delete(id);
    }
    // forget ids that are no longer orphans (gone, or tracked again)
    for (const id of [...firstSeenOrphan.keys()]) if (!orphanIdsNow.has(id)) firstSeenOrphan.delete(id);
    if (killed > 0 || killFailed > 0) console.warn('[browserRuntime] orphan sweep', { killed, kill_failed: killFailed });
    return { marked, pending, killed, kill_failed: killFailed };
  } catch {
    return empty;
  }
}

/** Start the periodic sweep (browser worker only). Returns a stop function. The timer never holds the process open. */
export function startOrphanBrowserSweep(intervalMs = ORPHAN_SWEEP_INTERVAL_MS, deps: OrphanSweepDeps = {}): () => void {
  const t = setInterval(() => { sweepOrphanBrowsers(deps); }, intervalMs);
  if (typeof (t as { unref?: () => void }).unref === 'function') (t as { unref: () => void }).unref();
  return () => clearInterval(t);
}

/** Tests only. */
export function __resetOrphanSweepForTests(): void { firstSeenOrphan.clear(); }
