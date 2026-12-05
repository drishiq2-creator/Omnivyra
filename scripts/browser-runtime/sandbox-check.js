#!/usr/bin/env node
/**
 * BROWSER-ROOT-1: proves (or disproves) that a worker Chromium launched through the REAL compiled launcher
 * (dist/backend/services/browserRuntime/browserLauncher.js) runs inside Chromium's own sandbox. Linux only; runs
 * INSIDE the worker image (CI: .github/workflows/browser-runtime-lifecycle.yml job `nonroot-sandbox`; Railway
 * staging: round33/BROWSER-ROOT-1-ROLLOUT-AND-SOAK.md). Contacts no site: about:blank + a dead proxy.
 *
 *   node sandbox-check.js --expect=sandboxed     launcher decision `sandboxed`, chromiumSandbox true, and EVERY
 *                                                renderer is in its own user namespace (uid_map not the identity
 *                                                map), NoNewPrivs 1, Seccomp 2 (filter)
 *   node sandbox-check.js --expect=unsandboxed   FAILING CONTROL for the same probe: at least one renderer shares
 *                                                the container's identity uid_map (opt-out or root image)
 *   node sandbox-check.js --expect=refused       the launcher refuses with BROWSER_SANDBOX_REFUSED and nothing is
 *                                                spawned (root + OMNIVYRA_BROWSER_REQUIRE_SANDBOX=true; blocked userns)
 *   node sandbox-check.js --selftest             parser checks only (any OS, no browser)
 *
 * Prints one JSON line; exit 0 = expectation met, 1 = not met, 2 = could not run.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const DEAD_PROXY = { server: 'http://127.0.0.1:9', bypass: '127.0.0.1' };
const IDENTITY_UID_MAP = '0 0 4294967295';

function normaliseMap(text) {
  return String(text || '').trim().split('\n').map((l) => l.trim().split(/\s+/).join(' ')).filter(Boolean).join('\n');
}
function isIdentityUidMap(text) { return normaliseMap(text) === IDENTITY_UID_MAP; }
function statusField(status, name) {
  const m = new RegExp(`^${name}:\\s*(\\S+)`, 'm').exec(String(status || ''));
  return m ? m[1] : null;
}
const SECRET_ENV = /^(SUPABASE_|REDIS_|ENCRYPTION_|DATABASE_|OPENAI_)/;

function readProc(procRoot, pid, file) {
  try { return fs.readFileSync(path.join(procRoot, String(pid), file), 'utf8'); } catch { return null; }
}
/** Every live Chromium process (browser + children) with the sandbox-relevant facts. */
function chromiumProcs(procRoot = '/proc') {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(procRoot); } catch { return out; }
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue;
    const cmd = readProc(procRoot, n, 'cmdline');
    if (!cmd) continue;
    const argv = cmd.split('\0').filter(Boolean);
    if (!argv.some((a) => /chrom|headless_shell/i.test(path.basename(a)))) continue;
    const type = (argv.find((a) => a.startsWith('--type=')) || '--type=browser').slice(7);
    const status = readProc(procRoot, n, 'status');
    const environ = readProc(procRoot, n, 'environ');
    out.push({
      pid: Number(n),
      type,
      uidMapIdentity: isIdentityUidMap(readProc(procRoot, n, 'uid_map')),
      noNewPrivs: statusField(status, 'NoNewPrivs'),
      seccomp: statusField(status, 'Seccomp'),
      environReadable: environ !== null,
      secretEnvKeys: environ === null ? null : environ.split('\0').filter((kv) => SECRET_ENV.test(kv)).map((kv) => kv.split('=')[0]),
    });
  }
  return out;
}

/** PURE: does this process table meet the expectation? */
function judge(expect, facts) {
  const renderers = facts.procs.filter((p) => p.type === 'renderer');
  const reasons = [];
  if (expect === 'sandboxed') {
    if (!facts.decision || facts.decision.kind !== 'sandboxed') reasons.push(`decision ${facts.decision && facts.decision.kind}`);
    if (facts.chromiumSandbox !== true) reasons.push('chromiumSandbox not true');
    if (renderers.length === 0) reasons.push('no renderer observed');
    for (const r of renderers) {
      if (r.uidMapIdentity) reasons.push(`renderer ${r.pid} has the identity uid_map (no user namespace)`);
      if (r.noNewPrivs !== '1') reasons.push(`renderer ${r.pid} NoNewPrivs=${r.noNewPrivs}`);
      if (r.seccomp !== '2') reasons.push(`renderer ${r.pid} Seccomp=${r.seccomp}`);
    }
  } else if (expect === 'unsandboxed') {
    if (facts.chromiumSandbox !== false) reasons.push('chromiumSandbox not false');
    if (!renderers.some((r) => r.uidMapIdentity)) reasons.push('no renderer with the identity uid_map: the probe cannot tell sandboxed from unsandboxed');
  } else if (expect === 'refused') {
    if (facts.refusedCode !== 'BROWSER_SANDBOX_REFUSED') reasons.push(`not refused (code=${facts.refusedCode})`);
    if (facts.procs.length > 0) reasons.push('a Chromium process exists after a refusal');
  } else {
    reasons.push(`unknown --expect=${expect}`);
  }
  return { ok: reasons.length === 0, reasons };
}

function selftest() {
  const assert = require('assert');
  assert.strictEqual(isIdentityUidMap('         0          0 4294967295\n'), true);
  assert.strictEqual(isIdentityUidMap('         0      10001          1\n'), false);
  assert.strictEqual(isIdentityUidMap(''), false);
  assert.strictEqual(statusField('Name:\tx\nNoNewPrivs:\t1\nSeccomp:\t2\n', 'Seccomp'), '2');
  assert.strictEqual(statusField('Name:\tx\n', 'Seccomp'), null);
  const r = (o) => ({ pid: 1, type: 'renderer', uidMapIdentity: false, noNewPrivs: '1', seccomp: '2', ...o });
  const sb = { decision: { kind: 'sandboxed' }, chromiumSandbox: true };
  assert.strictEqual(judge('sandboxed', { ...sb, procs: [r()] }).ok, true);
  assert.strictEqual(judge('sandboxed', { ...sb, procs: [r({ uidMapIdentity: true })] }).ok, false);
  assert.strictEqual(judge('sandboxed', { ...sb, procs: [r({ seccomp: '0' })] }).ok, false);
  assert.strictEqual(judge('sandboxed', { ...sb, procs: [] }).ok, false);
  assert.strictEqual(judge('unsandboxed', { chromiumSandbox: false, procs: [r({ uidMapIdentity: true })] }).ok, true);
  assert.strictEqual(judge('unsandboxed', { chromiumSandbox: false, procs: [r()] }).ok, false);
  assert.strictEqual(judge('refused', { refusedCode: 'BROWSER_SANDBOX_REFUSED', procs: [] }).ok, true);
  assert.strictEqual(judge('refused', { refusedCode: null, procs: [] }).ok, false);
  console.log(JSON.stringify({ selftest: 'ok' }));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v === undefined ? true : v]; }));
  if (args.selftest) return selftest();
  const expect = String(args.expect || '');
  const appRoot = process.env.APP_ROOT || process.cwd();
  const launcher = require(path.join(appRoot, 'dist/backend/services/browserRuntime/browserLauncher.js'));
  const pw = require(require.resolve('playwright', { paths: [appRoot] }));
  const facts = { expect, uid: typeof process.getuid === 'function' ? process.getuid() : null, decision: null, chromiumSandbox: null, refusedCode: null, procs: [], leftover: null };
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
  await sleep(1000);
  facts.leftover = chromiumProcs().filter((p) => p.type !== 'zombie').length;
  const verdict = judge(expect, facts);
  if (facts.leftover > 0) verdict.reasons.push(`${facts.leftover} Chromium process(es) left after release`);
  const ok = verdict.reasons.length === 0;
  const line = JSON.stringify({ ok, ...facts, reasons: verdict.reasons });
  console.log(line);
  if (args.out) fs.writeFileSync(String(args.out), line + '\n');
  process.exit(ok ? 0 : 1);
}

if (require.main === module) {
  main().catch((e) => { console.log(JSON.stringify({ ok: false, error: String(e && e.stack || e) })); process.exit(2); });
}
module.exports = { isIdentityUidMap, statusField, judge, chromiumProcs };
