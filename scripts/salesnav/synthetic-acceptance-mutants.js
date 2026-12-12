#!/usr/bin/env node
/**
 * SN-SYNTHETIC-ACCEPTANCE mutation checks (test tooling; run by scripts/salesnav/run-synthetic-acceptance.sh).
 *
 * Each mutant breaks ONE key claim in PRODUCTION code, temporarily, in this worktree only: the exact `from` text must
 * occur exactly once (else the mutant is reported INVALID and nothing is changed), the file is mutated, the Chrome
 * acceptance suite runs against a FRESH copy of the throwaway database (CREATE DATABASE ... TEMPLATE), and the original
 * bytes are written back in a finally block. A mutant is KILLED when the suite fails; the failed checks are listed.
 * After all mutants every touched file is compared byte-for-byte with its original; a difference is a hard failure.
 *
 * Usage: node synthetic-acceptance-mutants.js <outDir>   (env: SN_ACCEPT_PG_BASE_URL, SN_ACCEPT_TEMPLATE_DB, SN_ACCEPT_PSQL)
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, '.sn-acceptance-out'));
const BASE = process.env.SN_ACCEPT_PG_BASE_URL;           // postgresql://postgres@127.0.0.1:<port>
const TEMPLATE = process.env.SN_ACCEPT_TEMPLATE_DB || 'sn_accept_template';
const PSQL = process.env.SN_ACCEPT_PSQL || 'psql';
const SUITE = 'backend/tests/acceptance/salesNavSyntheticAcceptance.chrome.test.ts';
if (!BASE || !/^postgresql:\/\/[^@]+@127\.0\.0\.1:\d+$/.test(BASE)) { console.error('SN_ACCEPT_PG_BASE_URL must be a loopback base URL'); process.exit(2); }

const GATE = 'backend/services/salesNav/gate.ts';
const LOOP = 'backend/services/salesNav/loop.ts';
const ADAPTER = 'backend/services/salesNav/ingestAdapter.ts';
const SCREEN = 'backend/services/prospectImportReview/screen.ts';

const MUTANTS = [
  {
    id: 'M1', claim: 'dedupe disabled (both layers: the in-run seen-keys check AND the R3 screen\'s already-imported skip)',
    edits: [
      { file: LOOP, from: 'for (const l of leads) { if (seen.has(l.lead_key)) skippedInRun += 1; else { seen.add(l.lead_key); fresh.push(l); } }',
        to: 'for (const l of leads) { seen.add(l.lead_key); fresh.push(l); }' },
      { file: SCREEN, from: "if (v.kind === 'skip') { skipped += 1;", to: "if (v.kind === 'skip') { toIngest.push(raw); verdicts.push({ providerRecordId: id, verdict: 'import' }); continue; } if (false) { skipped += 1;" },
    ],
  },
  {
    id: 'M1a', claim: 'dedupe disabled, in-run layer only (a lead on two pages of one run)',
    edits: [{ file: LOOP, from: 'for (const l of leads) { if (seen.has(l.lead_key)) skippedInRun += 1; else { seen.add(l.lead_key); fresh.push(l); } }',
      to: 'for (const l of leads) { seen.add(l.lead_key); fresh.push(l); }' }],
  },
  {
    id: 'M1b', claim: 'dedupe disabled, cross-run layer only (the R3 screen\'s already-imported skip)',
    edits: [{ file: SCREEN, from: "if (v.kind === 'skip') { skipped += 1;", to: "if (v.kind === 'skip') { toIngest.push(raw); verdicts.push({ providerRecordId: id, verdict: 'import' }); continue; } if (false) { skipped += 1;" }],
  },
  {
    id: 'M2a', claim: 'attribution dropped: the run id is not passed to PI ingestion',
    edits: [{ file: LOOP, from: 'ingestionRunId: run.id, now: capturedAt,', to: 'ingestionRunId: null as unknown as string, now: capturedAt,' }],
  },
  {
    id: 'M2b', claim: 'attribution dropped: the adapter no longer stamps the Sales Navigator source',
    edits: [{ file: ADAPTER, from: "    source: SALESNAV_SOURCE,\n    entityType: 'person',", to: "    source: 'unattributed' as never,\n    entityType: 'person'," }],
  },
  {
    id: 'M3', claim: 'location normaliser bypassed (a naive comma split + the code-accepting country lookup)',
    edits: [{ file: ADAPTER, from: 'const where = normalizeSalesNavLocation(evidence.location);',
      to: "const where = ((parts: string[]) => ({ countryCode: (require('../../utils/countryNormalization').countryCodeOf(parts[parts.length - 1]) as string | null), region: parts.length > 1 ? parts[parts.length - 2] : null, city: parts.length > 1 ? parts[0] : null }))(String(evidence.location ?? '').split(',').map((p) => p.trim())); void normalizeSalesNavLocation;" }],
  },
  {
    id: 'M4', claim: 'allowance cap ignored (a 0 grant neither pauses nor limits the page)',
    edits: [
      { file: LOOP, from: '    if (quota.granted <= 0) {\n      // ONLY the quota granting 0 pauses', to: '    if (false) {\n      // ONLY the quota granting 0 pauses' },
      { file: LOOP, from: 'granted = Math.min(MAX_SALESNAV_PAGE, quota.granted);', to: 'granted = MAX_SALESNAV_PAGE;' },
    ],
  },
  {
    id: 'M5', claim: 'owner D-1 broken: the READ is not charged (/next sizes the page without reserving it - the charge-on-import shape)',
    edits: [
      { file: LOOP, from: '? await reserveSalesNavQuota(ctx, { linkedinMemberId: run.member_id, transport: run.transport, requested: Math.max(1, ask.requested), reservationKey }, store)',
        to: '? ({ granted: Math.max(1, ask.requested), remaining: 999 } as Awaited<ReturnType<typeof reserveSalesNavQuota>>)' },
    ],
  },
  {
    // G C-2 (P2c3): the route gate stops READING the agreement decision - it answers a current, recorded acceptance
    // whatever the ledger says. Must be KILLED at "server gate BEFORE acceptance" (chrome test 1a), its own check.
    id: 'M6', claim: 'SN agreement gate bypassed: step 4 never asks decide (every company reads as accepted)',
    edits: [
      { file: GATE, from: '    d = await (deps.decide ?? decideIntegrationAgreement)(',
        to: "    d = await (async (..._ignored: unknown[]) => ({ allowed: true, state: 'current', providerKey: SALESNAV_TPIG_PROVIDER_KEY, consentRecordId: 'mutant-no-decide' }) as unknown as TpigDecision)(" },
    ],
  },
];

const count = (s, sub) => s.split(sub).length - 1;
const originals = new Map();
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
function restoreAll() {
  for (const [f, s] of originals) fs.writeFileSync(path.join(ROOT, f), s);
}
process.on('SIGINT', () => { restoreAll(); process.exit(130); });
process.on('SIGTERM', () => { restoreAll(); process.exit(143); });

function psql(sql) {
  const r = spawnSync(PSQL, [`${BASE}/postgres`, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', sql], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`psql failed: ${r.stderr}`);
}

fs.mkdirSync(path.join(OUT, 'mutants'), { recursive: true });
const results = [];
for (const m of MUTANTS) {
  const res = { id: m.id, claim: m.claim, files: [...new Set(m.edits.map((e) => e.file))], status: 'INVALID', failedChecks: [], failedTests: [] };
  try {
    // validate first: every `from` exactly once (in the file as it will be when the edit applies)
    const next = new Map();
    let valid = true;
    for (const e of m.edits) {
      if (!originals.has(e.file)) originals.set(e.file, read(e.file));
      const cur = next.get(e.file) ?? originals.get(e.file);
      if (count(cur, e.from) !== 1) { valid = false; res.reason = `"${e.from.slice(0, 60)}..." occurs ${count(cur, e.from)} times in ${e.file}`; break; }
      next.set(e.file, cur.replace(e.from, e.to));
    }
    if (!valid) { results.push(res); continue; }
    const db = `sn_accept_mut_${m.id.toLowerCase()}`;
    psql(`DROP DATABASE IF EXISTS ${db}`);
    psql(`CREATE DATABASE ${db} TEMPLATE ${TEMPLATE}`);
    for (const [f, s] of next) fs.writeFileSync(path.join(ROOT, f), s);
    const out = path.join(OUT, 'mutants', m.id);
    fs.mkdirSync(out, { recursive: true });
    const jr = path.join(out, 'jest.json');
    const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    const r = spawnSync(npx, ['jest', SUITE, '--runInBand', '--json', `--outputFile=${jr}`], {
      cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32', timeout: 900_000,
      env: { ...process.env, SN_ACCEPT_PG_URL: `${BASE}/${db}`, SN_ACCEPT_REQUIRED: '1', SN_ACCEPT_OUT: out },
    });
    res.exitCode = r.status;
    try {
      const j = JSON.parse(fs.readFileSync(jr, 'utf8'));
      res.failedTests = j.testResults.flatMap((t) => t.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title));
      res.suiteError = j.testResults.map((t) => (t.status === 'failed' && !t.assertionResults.length ? String(t.message).split('\n').slice(0, 3).join(' ') : null)).filter(Boolean);
    } catch { res.failedTests = []; }
    try {
      const evj = JSON.parse(fs.readFileSync(path.join(out, 'evidence-chrome.json'), 'utf8'));
      res.failedChecks = evj.checks.filter((c) => !c.pass).map((c) => ({ step: c.step, label: c.label, expected: c.expected, actual: c.actual }));
    } catch { res.failedChecks = []; }
    res.status = r.status === 0 ? 'SURVIVED' : 'KILLED';
    psql(`DROP DATABASE IF EXISTS ${db}`);
  } catch (e) {
    res.status = 'ERROR'; res.reason = String(e && e.message || e).slice(0, 300);
  } finally {
    restoreAll();
  }
  console.log(`${m.id} ${res.status}: ${m.claim}${res.failedChecks.length ? ` (${res.failedChecks.length} checks failed)` : ''}`);
  results.push(res);
}
// every touched production file must be byte-identical to its original
const drift = [...originals].filter(([f, s]) => read(f) !== s).map(([f]) => f);
fs.writeFileSync(path.join(OUT, 'mutants.json'), JSON.stringify({ results, restored: drift.length === 0, drift }, null, 2));
if (drift.length) { console.error(`RESTORE FAILED: ${drift.join(', ')}`); process.exit(3); }
process.exit(results.every((r) => r.status === 'KILLED') ? 0 : 1);
