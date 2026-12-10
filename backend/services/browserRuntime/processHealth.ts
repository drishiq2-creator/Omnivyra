import fs from 'fs';
import path from 'path';

/**
 * C10 (SALESNAV-PLAYWRIGHT-READINESS 3 item 2): a PROCESS-HEALTH guard for browser launches. The 2026-11-27 crash-loop
 * (~37 h, "Zygote could not fork" / SIGTRAP) fits pid exhaustion by unreaped Chromium children. tini now reaps them;
 * this guard makes any recurrence VISIBLE and RECOVERABLE instead of a silent crash: launchBrowser refuses a new
 * launch (BROWSER_RUNTIME_REFUSED, i.e. NOT attempted) while
 *   - the cgroup's pids.current is at or above PIDS_REFUSE_RATIO of pids.max, or
 *   - the number of zombie processes in /proc is at or above ZOMBIE_REFUSE_COUNT.
 *
 * Read from Linux only: /proc/<pid>/stat (state field 'Z') and the cgroup pids controller (v2:
 * /sys/fs/cgroup/pids.{current,max}; v1: /sys/fs/cgroup/pids/pids.{current,max}). Anything unreadable - a non-Linux
 * developer machine, a container without the pids controller, "max" (unlimited) - is reported as null and does NOT
 * refuse (it cannot be judged); the refusal needs positive evidence of pressure. Never throws.
 */

export const PIDS_REFUSE_RATIO = 0.8;
export const ZOMBIE_REFUSE_COUNT = 50;
const MAX_PROC_ENTRIES = 20_000;

export interface ProcessHealth {
  readonly zombies: number | null;
  readonly pidsCurrent: number | null;
  readonly pidsMax: number | null;
}

export interface ProcessHealthRoots { readonly procRoot?: string; readonly cgroupRoot?: string }

const readInt = (file: string): number | null => {
  try {
    const v = fs.readFileSync(file, 'utf8').trim();
    return /^\d{1,12}$/.test(v) ? Number(v) : null;          // 'max' (no limit) -> null
  } catch { return null; }
};

/** The zombie count from <procRoot>/<pid>/stat (the state follows the parenthesised comm, which may hold spaces). */
export function countZombies(procRoot = '/proc'): number | null {
  let entries: string[];
  try { entries = fs.readdirSync(procRoot); } catch { return null; }
  let zombies = 0;
  let seen = 0;
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    if (++seen > MAX_PROC_ENTRIES) break;
    let stat: string;
    try { stat = fs.readFileSync(path.join(procRoot, e, 'stat'), 'utf8'); } catch { continue; }   // exited meanwhile
    const close = stat.lastIndexOf(')');
    if (close < 0) continue;
    if (stat.slice(close + 1).trim().charAt(0) === 'Z') zombies += 1;
  }
  return zombies;
}

export function readProcessHealth(roots: ProcessHealthRoots = {}): ProcessHealth {
  const cg = roots.cgroupRoot ?? '/sys/fs/cgroup';
  let pidsCurrent = readInt(path.join(cg, 'pids.current'));
  let pidsMax = readInt(path.join(cg, 'pids.max'));
  if (pidsCurrent === null) {
    pidsCurrent = readInt(path.join(cg, 'pids', 'pids.current'));
    pidsMax = readInt(path.join(cg, 'pids', 'pids.max'));
  }
  return { zombies: countZombies(roots.procRoot ?? '/proc'), pidsCurrent, pidsMax };
}

/** PURE: refuse a launch? Only on positive evidence (an unreadable value never refuses). */
export function processHealthRefusal(h: ProcessHealth): string | null {
  if (h.pidsCurrent !== null && h.pidsMax !== null && h.pidsMax > 0 && h.pidsCurrent >= Math.floor(h.pidsMax * PIDS_REFUSE_RATIO)) {
    return 'process_health:pids_pressure';
  }
  if (h.zombies !== null && h.zombies >= ZOMBIE_REFUSE_COUNT) return 'process_health:zombies';
  return null;
}

/** The coarse status for /health (a PUBLIC port: a word, never numbers or paths). */
export function processHealthStatus(h: ProcessHealth): 'ok' | 'pressure' | 'unknown' {
  if (processHealthRefusal(h)) return 'pressure';
  if (h.zombies === null && h.pidsCurrent === null) return 'unknown';
  return 'ok';
}
