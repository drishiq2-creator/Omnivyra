#!/usr/bin/env node
/**
 * BROWSER-ROOT-1 / PL-251 bump (G pw165 F5): does Chromium's OWN "my sandbox cannot start" output on THIS build still
 * match the launcher's isChromiumSandboxStartFailure (browserSandbox.ts)? If a host passes the namespace probe but
 * Chromium still cannot sandbox, the launcher maps only a MATCHING message to BROWSER_SANDBOX_REFUSED:
 * sandbox_unavailable; a new message format would surface the raw error instead. Runs INSIDE the worker image
 * (.github/workflows/browser-runtime-lifecycle.yml job `nonroot-sandbox`).
 *
 * The ONE chromium_headless_shell build under PLAYWRIGHT_BROWSERS_PATH is started DIRECTLY (not through the
 * launcher, which would refuse before spawning) with its sandbox ON: `--headless --dump-dom about:blank`.
 *   --expect=signature   STOCK container (user namespaces blocked): must NOT render, and its stderr must match
 *   --expect=launches    CONTROL, provisioned container: must render (<html> on stdout) and must NOT match
 *   --selftest           judge checks only (any OS, no browser)
 * Prints one JSON line (exe path + build number recorded); exit 0 = expectation met, 1 = not met, 2 = could not run.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const TIMEOUT_MS = 30000;

function buildOf(exe) {
  const m = /chromium_headless_shell-(\d+)\//.exec(String(exe || ''));
  return m ? m[1] : null;
}

function findHeadlessShell(root) {
  let dirs = [];
  try { dirs = fs.readdirSync(root).filter((d) => /^chromium_headless_shell-\d+$/.test(d)); } catch { return null; }
  if (dirs.length !== 1) return null;
  const exe = path.join(root, dirs[0], 'chrome-headless-shell-linux64', 'chrome-headless-shell');
  return fs.existsSync(exe) ? exe : null;
}

function judge(expect, f) {
  const reasons = [];
  if (!f.exe) { reasons.push('no single chromium_headless_shell build found'); return { ok: false, reasons }; }
  if (expect === 'signature') {
    if (f.rendered) reasons.push('the browser rendered: user namespaces were NOT blocked here, so nothing was measured');
    else if (f.matches !== true) reasons.push('the sandbox-start failure does not match isChromiumSandboxStartFailure on this build');
  } else if (expect === 'launches') {
    if (!f.rendered) reasons.push('the provisioned launch did not render');
    if (f.matches === true) reasons.push('a launching browser matched the failure pattern (the pattern is too broad)');
  } else {
    reasons.push(`unknown --expect=${expect}`);
  }
  return { ok: reasons.length === 0, reasons };
}

function run(exe) {
  return new Promise((resolve) => {
    const child = spawn(exe, ['--headless', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--dump-dom', 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, TIMEOUT_MS);
    child.on('error', (e) => { clearTimeout(t); resolve({ exitCode: null, signal: null, timedOut, stdout: out, stderr: err + String(e && e.message) }); });
    child.on('close', (code, signal) => { clearTimeout(t); resolve({ exitCode: code, signal, timedOut, stdout: out, stderr: err }); });
  });
}

function selftest() {
  const assert = require('assert');
  const EXE = '/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell';
  assert.strictEqual(buildOf(EXE), '1255');
  assert.deepStrictEqual(judge('signature', { exe: EXE, rendered: false, matches: true }), { ok: true, reasons: [] });
  assert.strictEqual(judge('signature', { exe: EXE, rendered: true, matches: false }).ok, false);
  assert.deepStrictEqual(judge('launches', { exe: EXE, rendered: true, matches: false }), { ok: true, reasons: [] });
  assert.strictEqual(judge('launches', { exe: EXE, rendered: true, matches: true }).ok, false);
  assert.strictEqual(judge('signature', { exe: null }).ok, false);
  console.log(JSON.stringify({ selftest: 'ok' }));
}

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? true]; }));
  if (args.selftest) return selftest();
  const appRoot = process.env.APP_ROOT || process.cwd();
  const { isChromiumSandboxStartFailure } = require(path.join(appRoot, 'dist', 'backend', 'services', 'browserRuntime', 'browserSandbox.js'));
  const exe = findHeadlessShell(process.env.PLAYWRIGHT_BROWSERS_PATH || '/ms-playwright');
  const r = exe ? await run(exe) : { exitCode: null, signal: null, timedOut: false, stdout: '', stderr: '' };
  const facts = {
    exe, build: buildOf(exe), uid: typeof process.getuid === 'function' ? process.getuid() : null,
    exitCode: r.exitCode, signal: r.signal, timedOut: r.timedOut,
    rendered: /<html/i.test(r.stdout), matches: isChromiumSandboxStartFailure(r.stderr),
    stderrHead: r.stderr.split('\n').filter(Boolean).slice(0, 12).join('\n').slice(0, 2000),
  };
  const verdict = judge(String(args.expect), facts);
  const line = JSON.stringify({ expect: args.expect, ...verdict, facts });
  if (typeof args.out === 'string') fs.writeFileSync(args.out, line + '\n');
  console.log(line);
  process.exitCode = verdict.ok ? 0 : 1;
}

if (require.main === module) {
  main().catch((e) => { console.error(JSON.stringify({ ok: false, crashed: String(e && e.stack || e) })); process.exitCode = 2; });
}

module.exports = { judge, buildOf, findHeadlessShell };
