#!/usr/bin/env node
/**
 * BROWSER-ROOT-1: proves (or disproves) that a worker Chromium launched through the REAL compiled launcher
 * (dist/backend/services/browserRuntime/browserLauncher.js) runs inside Chromium's own sandbox. Linux only; runs
 * INSIDE the worker image (CI: .github/workflows/browser-runtime-lifecycle.yml job `nonroot-sandbox`; Railway
 * staging: round33/BROWSER-ROOT-1-ROLLOUT-AND-SOAK.md). Contacts no site: setContent + a dead proxy.
 *
 * Evidence is RELATIVE to this harness's own process (the renderer's parent chain), read from /proc/self/status: a
 * container may already apply a seccomp filter (Docker's default profile) or no_new_privs (a platform flag) to
 * EVERY process, so a renderer value counts only where it DIFFERS from the parent's.
 *
 *   --expect=sandboxed     decision `sandboxed`, chromiumSandbox true, and EVERY renderer:
 *                            - uid_map is not the identity map (own user namespace);
 *                            - more seccomp filters than the parent (Seccomp_filters), or - on a kernel without that
 *                              field - Seccomp 2 while the parent is unfiltered;
 *                            - NoNewPrivs 1: a NECESSARY CONDITION, NOT EVIDENCE (Chromium sets it on every child,
 *                              sandboxed or not - CI 48722180986); the two checks above carry the proof.
 *   --expect=unsandboxed   FAILING CONTROL for the same probe: ONE renderer that is unsandboxed on every available
 *                          signal - the identity uid_map, (with filter counts) no seccomp filter beyond the parent's,
 *                          and (parent unfiltered) Seccomp != 2; each signal is also checked on its own. NoNewPrivs: Chromium sets it
 *                          on its children even with --no-sandbox, so when every renderer has it, it is recorded as
 *                          non-discriminating (a note, never evidence); the sandboxed side still requires it.
 *   --expect=refused       BROWSER_SANDBOX_REFUSED and no Chromium process at all (live or zombie)
 *   --selftest             parser and judge checks only (any OS, no browser)
 *
 * After release, no Chromium process may remain: live ones and zombies (state Z in /proc/<pid>/stat - a zombie has
 * an EMPTY cmdline, so it is found by its comm) are counted separately; either fails the run.
 * Prints one JSON line; exit 0 = expectation met, 1 = not met, 2 = could not run.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const DEAD_PROXY = { server: 'http://127.0.0.1:9', bypass: '127.0.0.1' };
const IDENTITY_UID_MAP = '0 0 4294967295';
const CHROMIUM_COMM = /^(chrome|chromium|headless_shell|headless shell|chrome_crashpad|chrome_crashpa)/i;

function normaliseMap(text) {
  return String(text || '').trim().split('\n').map((l) => l.trim().split(/\s+/).join(' ')).filter(Boolean).join('\n');
}
function isIdentityUidMap(text) { return normaliseMap(text) === IDENTITY_UID_MAP; }
function statusField(status, name) {
  const m = new RegExp(`^${name}:\\s*(\\S+)`, 'm').exec(String(status || ''));
  return m ? m[1] : null;
}
const toInt = (v) => (v === null || v === undefined || !/^\d+$/.test(String(v)) ? null : Number(v));
/** comm is in parentheses and may contain spaces; the state is the first field after the LAST ')'. */
function parseStat(stat) {
  const s = String(stat || '');
  const open = s.indexOf('(');
  const close = s.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  return { comm: s.slice(open + 1, close), state: s.slice(close + 1).trim().split(/\s+/)[0] || '?' };
}
const SECRET_ENV = /^(SUPABASE_|REDIS_|ENCRYPTION_|DATABASE_|OPENAI_)/;

function readProc(procRoot, pid, file) {
  try { return fs.readFileSync(path.join(procRoot, String(pid), file), 'utf8'); } catch { return null; }
}
function statusFacts(status) {
  return { seccomp: statusField(status, 'Seccomp'), seccompFilters: toInt(statusField(status, 'Seccomp_filters')), noNewPrivs: statusField(status, 'NoNewPrivs') };
}
/** This harness's own process: what every child inherits from the container before Chromium adds anything. */
function parentFacts(procRoot = '/proc') {
  const status = readProc(procRoot, 'self', 'status');
  return status === null ? null : statusFacts(status);
}
/** Every Chromium process (browser + children), live or zombie, with the sandbox-relevant facts. */
function chromiumProcs(procRoot = '/proc') {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(procRoot); } catch { return out; }
  for (const n of names) {
    if (!/^\d+$/.test(n) || Number(n) === process.pid) continue;
    const stat = parseStat(readProc(procRoot, n, 'stat'));
    if (!stat) continue;
    const cmd = readProc(procRoot, n, 'cmdline') || '';
    // CI 48706017615: Chromium children rewrite their title (setproctitle) into ONE space-joined string, so split on NUL
    // OR space; the type is a token that STARTS with --type= (never a value that merely contains it).
    const argv = cmd.split(/[\0 ]+/).filter(Boolean);
    const byArgv = argv.some((a) => /chrom|headless_shell/i.test(path.basename(a)));
    if (!byArgv && !CHROMIUM_COMM.test(stat.comm)) continue;
    const type = (argv.find((a) => a.startsWith('--type=')) || (argv.length ? '--type=browser' : '--type=unknown')).slice(7);
    const status = readProc(procRoot, n, 'status');
    const environ = readProc(procRoot, n, 'environ');
    out.push({
      pid: Number(n),
      type,
      state: stat.state,
      uidMapIdentity: isIdentityUidMap(readProc(procRoot, n, 'uid_map')),
      ...statusFacts(status),
      environReadable: environ !== null,
      secretEnvKeys: environ === null ? null : environ.split('\0').filter((kv) => SECRET_ENV.test(kv)).map((kv) => kv.split('=')[0]),
    });
  }
  return out;
}
function leftover(procs) {
  return { live: procs.filter((p) => p.state !== 'Z').length, zombies: procs.filter((p) => p.state === 'Z').length };
}

/** PURE: does this process table meet the expectation, judged against the parent's own values? */
function judge(expect, facts) {
  const procs = facts.procs || [];
  const renderers = procs.filter((p) => p.type === 'renderer' && p.state !== 'Z');
  const parent = facts.parent;
  const reasons = [];
  const notes = [];
  if (!parent) reasons.push('parent (/proc/self/status) facts missing: nothing to compare against');
  if (expect === 'sandboxed') {
    if (!facts.decision || facts.decision.kind !== 'sandboxed') reasons.push(`decision ${facts.decision && facts.decision.kind}`);
    if (facts.chromiumSandbox !== true) reasons.push('chromiumSandbox not true');
    if (renderers.length === 0) reasons.push('no renderer observed');
    if (parent && parent.noNewPrivs === '1') notes.push('parent already NoNewPrivs 1: NoNewPrivs is not evidence here');
    for (const r of renderers) {
      if (r.uidMapIdentity) reasons.push(`renderer ${r.pid} has the identity uid_map (no user namespace)`);
      if (r.seccomp !== '2') reasons.push(`renderer ${r.pid} Seccomp=${r.seccomp}`);
      if (parent) {
        if (parent.seccompFilters !== null && r.seccompFilters !== null) {
          if (!(r.seccompFilters > parent.seccompFilters)) reasons.push(`renderer ${r.pid} has no seccomp filter beyond the parent's (${r.seccompFilters} <= ${parent.seccompFilters})`);
        } else if (parent.seccomp === '2') {
          reasons.push(`renderer ${r.pid} Seccomp 2 is indistinguishable from the already-filtered parent (no Seccomp_filters count)`);
        }
        if (r.noNewPrivs !== '1') reasons.push(`renderer ${r.pid} NoNewPrivs=${r.noNewPrivs}`);
      }
    }
  } else if (expect === 'unsandboxed') {
    if (facts.chromiumSandbox !== false) reasons.push('chromiumSandbox not false');
    if (!renderers.some((r) => r.uidMapIdentity)) reasons.push('no renderer with the identity uid_map: the probe cannot tell sandboxed from unsandboxed');
    // G R2-3: symmetric with the sandboxed side - NoNewPrivs is evidence (and so needs a control) only where the parent
    // does not already have it.
    // ROOT-1 r7b (CI 48722180986): Chromium sets NoNewPrivs 1 on its children even with --no-sandbox, so an
    // unsandboxed renderer can have it too. Then NoNewPrivs cannot discriminate: record that as a note, never as
    // evidence. The proof rests on uid_map (required above) and the seccomp-filter control (required below); the
    // sandboxed side still REQUIRES NoNewPrivs 1 as a necessary condition, unchanged.
    if (parent && parent.noNewPrivs === '1') {
      notes.push('parent already NoNewPrivs 1: NoNewPrivs is not evidence here');
    } else if (renderers.length > 0 && !renderers.some((r) => r.noNewPrivs !== '1')) {
      notes.push('every unsandboxed renderer has NoNewPrivs 1 (Chromium sets it even with --no-sandbox): NoNewPrivs is not evidence here');
    }
    // G R2-3: the in-run failing control for the seccomp-filter discriminator - an unsandboxed renderer must have NO
    // filter beyond the parent's, else "more filters than the parent" proves nothing in this run.
    const filterCounts = Boolean(parent) && parent.seccompFilters !== null;
    const unfiltered = (r) => r.seccompFilters !== null && r.seccompFilters <= parent.seccompFilters;
    if (filterCounts) {
      if (!renderers.some(unfiltered)) {
        reasons.push('no renderer without an extra seccomp filter: the seccomp-filter check cannot tell sandboxed from unsandboxed');
      }
    } else {
      notes.push('no Seccomp_filters count on this kernel: the seccomp-filter control cannot run here');
    }
    // G r7c S1: the seccomp MODE is evidence on the sandboxed side wherever the parent is unfiltered (and is the ONLY
    // seccomp evidence without filter counts), so it needs its own control: an unsandboxed renderer with Seccomp != 2.
    const modeDiscriminates = Boolean(parent) && parent.seccomp !== '2';
    if (modeDiscriminates && !renderers.some((r) => r.seccomp !== '2')) {
      reasons.push('no renderer with Seccomp != 2: the seccomp-mode check cannot tell sandboxed from unsandboxed');
    }
    // G r7c N1: the signals must come from ONE renderer - each signal met by a different renderer proves nothing
    // about any single process.
    const unsandboxedOnEverySignal = (r) => r.uidMapIdentity
      && (!filterCounts || unfiltered(r))
      && (!modeDiscriminates || r.seccomp !== '2');
    if (parent && !renderers.some(unsandboxedOnEverySignal)) {
      reasons.push('no single renderer is unsandboxed on every signal (identity uid_map, no extra seccomp filter, Seccomp != 2 where the parent is unfiltered)');
    }
  } else if (expect === 'refused') {
    if (facts.refusedCode !== 'BROWSER_SANDBOX_REFUSED') reasons.push(`not refused (code=${facts.refusedCode})`);
    if (procs.length > 0) reasons.push(`${procs.length} Chromium process(es) exist after a refusal`);
  } else {
    reasons.push(`unknown --expect=${expect}`);
  }
  return { ok: reasons.length === 0, reasons, notes };
}

function selftest() {
  const assert = require('assert');
  assert.strictEqual(isIdentityUidMap('         0          0 4294967295\n'), true);
  assert.strictEqual(isIdentityUidMap('         0      10001          1\n'), false);
  assert.strictEqual(isIdentityUidMap(''), false);
  assert.strictEqual(statusField('Name:\tx\nNoNewPrivs:\t1\nSeccomp:\t2\nSeccomp_filters:\t3\n', 'Seccomp'), '2');
  assert.strictEqual(statusField('Seccomp_filters:\t3\n', 'Seccomp'), null);
  assert.deepStrictEqual(parseStat('42 (chrome) Z 1 42'), { comm: 'chrome', state: 'Z' });
  assert.deepStrictEqual(parseStat('9 (a) b) S 1'), { comm: 'a) b', state: 'S' });
  const parent = { seccomp: '0', seccompFilters: 0, noNewPrivs: '0' };
  const r = (o) => ({ pid: 1, type: 'renderer', state: 'S', uidMapIdentity: false, noNewPrivs: '1', seccomp: '2', seccompFilters: 1, ...o });
  const sb = { decision: { kind: 'sandboxed' }, chromiumSandbox: true, parent };
  assert.strictEqual(judge('sandboxed', { ...sb, procs: [r()] }).ok, true);
  assert.strictEqual(judge('sandboxed', { ...sb, procs: [r({ uidMapIdentity: true })] }).ok, false);
  assert.strictEqual(judge('sandboxed', { ...sb, parent: { ...parent, seccomp: '2', seccompFilters: 1 }, procs: [r()] }).ok, false);
  const u = (o) => r({ uidMapIdentity: true, noNewPrivs: '0', seccomp: '0', seccompFilters: 0, ...o });
  assert.strictEqual(judge('unsandboxed', { chromiumSandbox: false, parent, procs: [u()] }).ok, true);
  assert.strictEqual(judge('unsandboxed', { chromiumSandbox: false, parent, procs: [u({ noNewPrivs: '1' })] }).ok, true);
  assert.strictEqual(judge('unsandboxed', { chromiumSandbox: false, parent, procs: [u({ noNewPrivs: '1', uidMapIdentity: false })] }).ok, false);
  assert.strictEqual(judge('unsandboxed', { chromiumSandbox: false, parent, procs: [] }).ok, false);
  assert.strictEqual(judge('unsandboxed', { chromiumSandbox: false, parent, procs: [u({ seccomp: '2', seccompFilters: 1 })] }).ok, false);
  assert.strictEqual(judge('unsandboxed', { chromiumSandbox: false, parent: { ...parent, noNewPrivs: '1' }, procs: [u({ noNewPrivs: '1' })] }).ok, true);
  assert.strictEqual(judge('refused', { refusedCode: 'BROWSER_SANDBOX_REFUSED', parent, procs: [] }).ok, true);
  assert.strictEqual(judge('refused', { refusedCode: 'BROWSER_SANDBOX_REFUSED', parent, procs: [r({ state: 'Z' })] }).ok, false);
  console.log(JSON.stringify({ selftest: 'ok' }));
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v === undefined ? true : v]; }));
  if (args.selftest) return selftest();
  const expect = String(args.expect || '');
  const appRoot = process.env.APP_ROOT || process.cwd();
  const launcher = require(path.join(appRoot, 'dist/backend/services/browserRuntime/browserLauncher.js'));
  const pw = require(require.resolve('playwright', { paths: [appRoot] }));
  const facts = {
    expect,
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    parent: parentFacts(),
    decision: null, chromiumSandbox: null, refusedCode: null, procs: [], leftover: null,
  };
  if (typeof launcher.prepareBrowserSandbox === 'function') await launcher.prepareBrowserSandbox();
  try { facts.decision = launcher.launchSandboxDecision(); } catch (e) { facts.decision = { kind: 'threw', message: String(e && e.message) }; }
  let browser = null;
  try {
    browser = await launcher.launchBrowser({ purpose: 'sandbox-check', playwright: pw, proxy: DEAD_PROXY, timeoutMs: 30000 });
    facts.chromiumSandbox = facts.decision && facts.decision.chromiumSandbox;
    const page = await (await browser.newContext()).newPage();
    await page.setContent('<!doctype html><title>sandbox-check</title><p>x</p>');
    await page.evaluate(() => document.title);
    facts.procs = chromiumProcs();
  } catch (e) {
    facts.refusedCode = e && e.code ? String(e.code) : null;
    facts.error = String(e && e.message ? e.message : e).split('\n')[0].slice(0, 300);
    facts.procs = chromiumProcs();
  } finally {
    if (browser) await launcher.releaseBrowserResources({ browser });
  }
  // Settle: tini (PID 1) reaps orphans; wait up to 5 s for live processes and zombies to clear.
  for (let i = 0; i < 10; i += 1) {
    facts.leftover = leftover(chromiumProcs());
    if (facts.leftover.live === 0 && facts.leftover.zombies === 0) break;
    await sleep(500);
  }
  const verdict = judge(expect, facts);
  if (facts.leftover.live > 0) verdict.reasons.push(`${facts.leftover.live} live Chromium process(es) left after release`);
  if (facts.leftover.zombies > 0) verdict.reasons.push(`${facts.leftover.zombies} Chromium zombie(s) left after release`);
  const ok = verdict.reasons.length === 0;
  const line = JSON.stringify({ ok, ...facts, reasons: verdict.reasons, notes: verdict.notes });
  console.log(line);
  if (args.out) fs.writeFileSync(String(args.out), line + '\n');
  process.exit(ok ? 0 : 1);
}

if (require.main === module) {
  main().catch((e) => { console.log(JSON.stringify({ ok: false, error: String(e && e.stack || e) })); process.exit(2); });
}
module.exports = { isIdentityUidMap, statusField, parseStat, leftover, judge, chromiumProcs, parentFacts };
