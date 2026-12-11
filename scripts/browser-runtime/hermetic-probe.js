#!/usr/bin/env node
/**
 * BROWSER-ROOT-1 r7f (G r7e F1): proves, INSIDE the worker image on the in-image suites' own docker network, that the
 * network is hermetic before the browser suites run on it (.github/workflows/browser-runtime-lifecycle.yml job
 * `nonroot-sandbox`). The suites moved from --network none to a docker --internal network (9.8's WebRTC control needs
 * a non-loopback interface); this probe is what makes "no egress" a measurement rather than an assumption.
 *
 * Fails (exit 1) on ANY of:
 *   - a default route in /proc/net/route (Destination 00000000 on any interface), or an unreadable route table;
 *   - an external name that resolves: `getent hosts example.com` exits 0, or dns.lookup('example.com') succeeds;
 *   - a TCP connect to the cloud metadata address 169.254.169.254:80 that succeeds.
 * Controls (each probe must be ABLE to see a leak, else its clean result proves nothing):
 *   - `getent hosts localhost` must exit 0 (getent works here);
 *   - the same TCP connect code must reach a listener this probe opens on 127.0.0.1.
 *
 *   node hermetic-probe.js --out=<file>   probe, write the JSON, exit 0 sealed / 1 leak or control failed / 2 crashed
 *   node hermetic-probe.js --selftest     judge checks only (any OS, no network use)
 */
'use strict';
const fs = require('fs');
const net = require('net');
const dns = require('dns');
const { spawnSync } = require('child_process');

const EXTERNAL_NAME = 'example.com';
const METADATA = { host: '169.254.169.254', port: 80 };
const TCP_TIMEOUT_MS = 5000;

/** Interfaces carrying a default route (Destination 00000000), by column; the header line never counts. */
function defaultRoutes(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const out = [];
  for (const l of lines.slice(1)) {
    const cols = l.split(/\s+/);
    if (cols.length >= 2 && cols[1] === '00000000') out.push(cols[0]);
  }
  return out;
}

function judge(f) {
  const reasons = [];
  if (f.route === null || f.route === undefined) reasons.push('route table unreadable');
  else if (defaultRoutes(f.route).length > 0) reasons.push('default route present');
  if (!f.getentLocalhost || f.getentLocalhost.rc !== 0) reasons.push('control: getent cannot resolve localhost here, so its external result proves nothing');
  else if (!f.getentExternal || f.getentExternal.rc === 0) reasons.push(`external name resolves (getent hosts ${EXTERNAL_NAME})`);
  if (!f.lookupExternal || f.lookupExternal.ok !== false) reasons.push(`external name resolves (dns.lookup ${EXTERNAL_NAME})`);
  if (!f.tcpLocalControl || f.tcpLocalControl.connected !== true) reasons.push('control: the TCP probe cannot connect to a local listener, so its metadata result proves nothing');
  else if (!f.tcpMetadata || f.tcpMetadata.connected !== false) reasons.push(`TCP to ${METADATA.host}:${METADATA.port} connected`);
  return { ok: reasons.length === 0, reasons };
}

function tcpConnect(host, port) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (r) => { s.destroy(); resolve(r); };
    s.setTimeout(TCP_TIMEOUT_MS, () => done({ connected: false, error: 'timeout' }));
    s.once('connect', () => done({ connected: true }));
    s.once('error', (e) => done({ connected: false, error: e.code || e.message }));
  });
}

function getent(name) {
  const r = spawnSync('getent', ['hosts', name], { encoding: 'utf8', timeout: 15000 });
  return { rc: r.status === null ? (r.error ? 127 : 124) : r.status, out: String(r.stdout || '').trim(), error: r.error ? String(r.error.code || r.error.message) : undefined };
}

function lookup(name) {
  return new Promise((resolve) => {
    dns.lookup(name, (err, address) => resolve(err ? { ok: false, code: err.code } : { ok: true, address }));
  });
}

async function collect() {
  let route = null;
  try { route = fs.readFileSync('/proc/net/route', 'utf8'); } catch { route = null; }
  const local = net.createServer((s) => s.destroy());
  await new Promise((r) => local.listen(0, '127.0.0.1', r));
  const tcpLocalControl = await tcpConnect('127.0.0.1', local.address().port);
  await new Promise((r) => local.close(r));
  return {
    route,
    getentLocalhost: getent('localhost'),
    getentExternal: getent(EXTERNAL_NAME),
    lookupExternal: await lookup(EXTERNAL_NAME),
    tcpLocalControl,
    tcpMetadata: await tcpConnect(METADATA.host, METADATA.port),
  };
}

function selftest() {
  const assert = require('assert');
  const R = 'Iface\tDestination\tGateway\tFlags\nlo\t0000007F\t00000000\t0001\n';
  assert.deepStrictEqual(defaultRoutes(R), []);
  assert.deepStrictEqual(defaultRoutes(R + 'eth0\t00000000\t010012AC\t0003\n'), ['eth0']);
  const sealed = { route: R, getentLocalhost: { rc: 0 }, getentExternal: { rc: 2 }, lookupExternal: { ok: false, code: 'ENOTFOUND' }, tcpLocalControl: { connected: true }, tcpMetadata: { connected: false } };
  assert.deepStrictEqual(judge(sealed), { ok: true, reasons: [] });
  assert.strictEqual(judge({ ...sealed, tcpMetadata: { connected: true } }).ok, false);
  assert.strictEqual(judge({ ...sealed, getentLocalhost: { rc: 127 } }).ok, false);
  assert.strictEqual(judge({ ...sealed, route: null }).ok, false);
  console.log(JSON.stringify({ selftest: 'ok' }));
}

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? true]; }));
  if (args.selftest) return selftest();
  const facts = await collect();
  const verdict = judge(facts);
  const line = JSON.stringify({ ...verdict, facts });
  if (typeof args.out === 'string') fs.writeFileSync(args.out, line + '\n');
  console.log(line);
  process.exitCode = verdict.ok ? 0 : 1;
}

if (require.main === module) {
  main().catch((e) => { console.error(JSON.stringify({ ok: false, crashed: String(e && e.stack || e) })); process.exitCode = 2; });
}

module.exports = { defaultRoutes, judge, EXTERNAL_NAME, METADATA };
