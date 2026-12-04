#!/usr/bin/env node
/**
 * Renders the owner's SN-SYNTHETIC-ACCEPTANCE report from what the suites recorded (evidence-*.json: every
 * expected/actual pair, PASS or FAIL as compared), the jest results and the mutation results. Nothing in the report is
 * typed by hand except the fixed explanations; every number comes from a recorded run.
 * Usage: node render-synthetic-acceptance-report.js <outDir> <report.md>
 */
'use strict';
const fs = require('fs');
const path = require('path');

const [OUT, REPORT] = [process.argv[2], process.argv[3]];
if (!OUT || !REPORT) { console.error('usage: render <outDir> <report.md>'); process.exit(2); }
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(path.join(OUT, f), 'utf8')); } catch { return null; } };
const readText = (f) => { try { return fs.readFileSync(path.join(OUT, f), 'utf8').trim(); } catch { return ''; } };
const ev = { chrome: readJson('evidence-chrome.json'), playwright: readJson('evidence-playwright.json'), production: readJson('evidence-production.json') };
const jest = readJson('jest-results.json');
const mut = readJson('mutants.json');
const head = readText('head.txt');
const prodDiff = readText('production-diff.txt');

const v = (x) => {
  if (x === undefined) return '(absent)';
  if (x === null) return 'null';
  const s = typeof x === 'string' ? x : JSON.stringify(x);
  return s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
};
const short = (x, n = 140) => { const s = v(x); return s.length > n ? `${s.slice(0, n)}...` : s; };
const allChecks = Object.values(ev).filter(Boolean).flatMap((e) => e.checks);
const passCount = allChecks.filter((c) => c.pass).length;
const failCount = allChecks.length - passCount;
const jestOk = jest && jest.success === true;
const suites = jest ? jest.testResults.map((t) => ({ file: path.basename(t.name), status: t.status, passed: t.assertionResults.filter((a) => a.status === 'passed').length, failed: t.assertionResults.filter((a) => a.status === 'failed').length, skipped: t.assertionResults.filter((a) => a.status === 'pending' || a.status === 'skipped').length })) : [];
const mutantsOk = mut ? mut.results.every((r) => r.status === 'KILLED') && mut.restored : null;
const overall = jestOk && failCount === 0 && mutantsOk !== false;

const L = [];
const p = (s = '') => L.push(s);
const table = (head2, rows) => { p(`| ${head2.join(' | ')} |`); p(`|${head2.map(() => '---').join('|')}|`); for (const r of rows) p(`| ${r.join(' | ')} |`); p(); };

p('# Sales Navigator synthetic acceptance report');
p();
p('> **SYNTHETIC TEST ONLY. NO LIVE EXTRACTION OCCURRED.** Nothing in this run contacted LinkedIn or any other network.');
p("> The owner's saved list was **not** accessed: its URL was only submitted as text to Omnivyra's own routes, and every");
p('> "page" was a synthetic HTML fixture held in memory by the test. All people, companies and accounts are invented.');
p('> Production settings were not changed: the legal stop, the managed-browser login block and the dispatch switch stay closed (section 8).');
p();
p(`- Result: **${overall ? 'PASS' : 'FAIL'}** - ${passCount} of ${allChecks.length} recorded checks passed${failCount ? `, **${failCount} failed**` : ''}; mutation checks: ${mutantsOk === null ? 'not run' : mutantsOk ? `all ${mut.results.length} killed, production files restored` : '**NOT all killed - see section 10**'}.`);
p(`- Code under test: branch \`test/sn-acceptance-harness-20261204\`, worktree \`C:/tmp/sn-harness\`, HEAD \`${head || 'unknown'}\` (base \`fa17abbaa\`: the round-32 integration merge of C, B, A and E).`);
p(`- Run at: ${new Date().toISOString()} (UTC).`);
p(`- Production code changed by the harness: ${prodDiff ? `**YES - ${prodDiff.split('\n').length} path(s):** ${prodDiff.split('\n').join(', ')}` : 'none (only new test and script files).'}`);
p();
p('## How to reproduce');
p();
p('```bash');
p('cd C:/tmp/sn-harness');
p('bash scripts/salesnav/run-synthetic-acceptance.sh');
p('# optional: SN_ACCEPT_SKIP_MUTANTS=1 (faster), SN_ACCEPT_KEEP=1 (leave the throwaway database running on 127.0.0.1:55497)');
p('```');
p();
p('The script builds a throwaway PostgreSQL 17 database on this laptop (loopback only), applies the six Sales Navigator');
p('migrations, runs the three test files below with placeholder secrets only, runs the mutation checks, writes this');
p('report and stops the database. It refuses to start if any database connection variable is set. No `.env` file is read.');
p();
table(['Test file', 'Result', 'Passed', 'Failed', 'Skipped'], suites.map((s) => [s.file, s.status, s.passed, s.failed, s.skipped]));

p('## What is real and what is simulated');
p();
table(['Part', 'In this run'], [
  ['Sales Navigator database logic: runs, run lease, daily allowance, eligibility, policy, entitlement, audit', '**Real** - the migrations\' SQL functions and constraints on a throwaway PostgreSQL 17 database, called as `service_role`'],
  ['Route handlers: setup, ack, bind, status, extractions (submit), lease, next, pages', '**Real** handler code, called in-process (no HTTP server)'],
  ['Onboarding checklist', '**Real** client functions `loadSetupState` / `loadGovernance` and the real 9-step builder, with `apiFetch` routed to the real handlers'],
  ['Agreement acceptance', '**Real** TPIG accept route + acceptance service + decision; the ledger is the in-memory FakeTpigDb (Agent A\'s test double)'],
  ['Page reading', '**Real** reader (`lib/salesnav/salesNavPageReader.js`) run in a JSDOM window over synthetic HTML'],
  ['Engine selection, worker dispatcher, Playwright reader, page loop', '**Real** code; the browser is a fake driver (section 7)'],
  ['Duplicate screen (R3) and the Sales Navigator source adapter (fields, location)', '**Real**'],
  ['PI store behind `ingestLeadBatch` (canonical prospect + source record)', '**Simulated** - in-memory mirror of the source-record rules (the same double Agent C\'s data-contract test uses). The real PI resolver and tables were not run.'],
  ['Session guard, company feature flags, company membership, Super Admin role lookup, extension heartbeat table, billing entitlement', '**Simulated** (test doubles)'],
  ['Legal switch, seat-evidence mechanism, TPIG enforce mode, managed-browser login', '**Opened for the test only**, by injection into the code under test; production values untouched (section 8)'],
]);

const steps = [
  ['0 Safety', '0. Safety'], ['1 Onboarding', '1. Customer onboarding (checklist)'], ['2 Agreement', '2. Agreement acceptance'],
  ['3 Eligibility', '3. Account association and eligibility'], ['4 Submission', '4. Saved-list URL submission'],
  ['5 Chrome execution', '5. Chrome extension execution'], ['6 PI results', '6. PI ingestion results (Chrome)'],
  ['6b Re-submission', '6b. Re-submission of the same list'], ['6c Allowance cap', '6c. The 150 daily allowance'],
  ['7 Playwright', '7. Managed Playwright engine (fake browser driver)'], ['8 Production refuses', '8. Production configuration refuses the synthetic authorisation'],
];
const stepTable = (id) => {
  const rows = allChecks.filter((c) => c.step === id);
  if (!rows.length) { p('_No checks were recorded for this step (the step did not run - see the test results above)._'); p(); return; }
  table(['Check', 'Expected', 'Actual', 'Result'], rows.map((c) => [v(c.label), short(c.expected), short(c.actual), c.pass ? 'PASS' : '**FAIL**']));
};

const C = ev.chrome?.data ?? {};
const W = ev.playwright?.data ?? {};
p('## 1. Customer onboarding');
p();
p('A synthetic company, a Company Admin and a user (plus three helper accounts for the refusal cases). The checklist the user sees, read at each stage through the same client functions the page uses:');
p();
const snaps = C.checklist ?? [];
if (snaps.length) {
  const ids2 = snaps[0].steps.map((s) => s.id);
  table(['Step', ...snaps.map((s) => s.label)], ids2.map((id, i) => [`${i + 1}. ${snaps[0].steps[i].title}`, ...snaps.map((s) => s.steps.find((x) => x.id === id)?.status ?? '-')])
    .concat([['**Saved-list submission enabled**', ...snaps.map((s) => (s.submissionEnabled ? '**yes**' : 'no'))]]));
}
p('Note: the repository\'s LinkedIn notice is still a placeholder ("pending legal review"). With it, step 4 stays "unavailable" and submission stays off for every customer (stage C0). The harness then marks the SAME notice text as final **in the test process only** (stage C) to continue. Before go-live the real notice must be finalised.');
p();
stepTable('1 Onboarding');

p('## 2. Agreement acceptance');
p();
if (C.ledger) {
  const l = C.ledger;
  table(['Ledger field', 'Value'], [
    ['Agreement', v(l.document?.agreement_id)], ['Version (TEST ONLY)', v(l.version)], ['Text hash (SHA-256)', v(l.document?.text_sha256)],
    ['Accepted by (actor)', `${v(l.document?.accepted_by)} (${v(l.document?.accepted_by_role)}, "${v(l.document?.accepted_by_name)}")`],
    ['Company', v(l.company)], ['Scope', v(l.document?.accepted_scopes)], ['Recorded at', v(l.granted_at)], ['Consent record', v(l.consent_record_id)],
  ]);
}
stepTable('2 Agreement');

p('## 3. Account association and eligibility');
p();
if (C.allowances) {
  const a = C.allowances;
  table(['Account', "Today's allowance", 'Remaining', 'Company allowance', 'Refusal'], [
    ['Extension-bound member, Super Admin seat evidence, entitled company', v(a.eligible.cap), v(a.eligible.remaining_today), v(a.eligible.company_cap), v(a.eligible.allowance_refusal)],
    ['FREE account (no seat evidence)', v(a.free.cap), v(a.free.remaining_today), v(a.free.company_cap), v(a.free.allowance_refusal)],
    ['Company with NO entitlement (seat evidence present)', v(a.unentitled.cap), v(a.unentitled.remaining_today), v(a.unentitled.company_cap), v(a.unentitled.allowance_refusal)],
  ]);
  p('All three figures come from the database\'s own `salesnav_allowance_status`, through the extension\'s `POST /api/salesnav/status`.');
  p();
}
stepTable('3 Eligibility');

p('## 4. Saved-list URL submission');
p();
p(`Submitted URL: \`https://www.linkedin.com/sales/lists/people/7534247697860702208?sortCriteria=CREATED_TIME&sortOrder=DESCENDING\` (the owner's reference URL, as text; the run's pages were synthetic). Refused example: the same URL with \`&utm_source=newsletter\`.`);
p();
stepTable('4 Submission');

p('## 5-6. Chrome execution and PI ingestion');
p();
p('The synthetic list: 42 different people on 2 pages. Page 1 has 22 people plus one row without a name; page 2 repeats 2 people from page 1, adds 20 new ones and one row with a malformed id. Lead 7 has an empty location, leads 9-12 miss optional fields (title / company / profile link / location + headline).');
p();
const cc = C.countsChrome; const pc = W.countsPlaywright;
if (cc) {
  table(['Count', 'Chrome', 'Playwright'], [
    ['Rows on the pages', cc.receivedRows, pc?.receivedRows ?? '-'], ['Refused (the reader skipped: no name / malformed id)', cc.refusedByReader, pc?.refusedByReader ?? '-'],
    ['Submitted to Omnivyra', cc.submittedToServer, pc?.submittedToServer ?? '-'], ['Rejected by the server', cc.rejectedByServer, pc?.rejectedByServer ?? '-'],
    ['**Imported** (new prospects)', cc.imported, pc?.imported ?? '-'], ['Duplicates skipped', cc.duplicatesSkipped, pc?.duplicatesSkipped ?? '-'],
    ['PI prospects', cc.piPersons, pc?.piPersons ?? '-'], ['PI source records', cc.piSourceRecords, pc?.piSourceRecords ?? '-'],
  ]);
}
stepTable('5 Chrome execution');
stepTable('6 PI results');

p('### Five imported records, every field (synthetic names)');
p();
const samples = C.samplesChrome ?? [];
if (samples.length) {
  const keys = Object.keys(samples[0]);
  table(['Field', ...samples.map((s, i) => `Record ${i + 1}`)], keys.map((k) => [k, ...samples.map((s) => short(s[k], 70))]));
}
p('### Required prospect fields (SN-PI-DATA-CONTRACT section 2)');
p();
const ft = C.fieldsChrome ?? [];
const fp = W.fieldsPlaywright ?? [];
if (ft.length) {
  table(['Field', 'Contract', 'Stored as', 'Populated (Chrome, of 42)', 'Populated (Playwright, of 42)', 'Synthetic leads that omit it'],
    ft.map((f, i) => [f.field, f.required, f.storedAs, f.populated, fp[i]?.populated ?? '-', f.expectedMissing ?? 'n/a']));
}
p('### Locations: separate country / state / city');
p();
const locs = C.locations ?? [];
if (locs.length) table(['Shown on the page', 'Original kept', 'Country', 'State / region', 'City', 'Confidence', 'Playwright (country / state / city)'],
  locs.map((l, i) => [l.shown, v(l.stored_original), v(l.country), v(l.state_region), v(l.city), l.confidence,
    W.locationsPlaywright?.[i] ? `${v(W.locationsPlaywright[i].country)} / ${v(W.locationsPlaywright[i].state_region)} / ${v(W.locationsPlaywright[i].city)}` : '-']));
p('Rule (Agent C, G-1): a country is set only from a full country NAME in the last part; a two-part location ending in a US state code or name ("Pittsburgh, PA", "Atlanta, Georgia") never becomes a country, and "Tbilisi, Georgia" is left empty because it cannot be told apart from the US state. City and state are set only for the unambiguous "City, Region, Country" shape. **Consequence to note:** for "Pittsburgh, PA" and "Atlanta, Georgia" the US state is not filled in either - nothing is guessed, the original text is kept.');
p();
stepTable('6b Re-submission');
stepTable('6c Allowance cap');
if (C.capRun) p(`Cap run: ${C.capRun.pagesSubmitted} pages submitted, ${C.capRun.imported} imported, run ${v(C.capRun.run?.status)} / ${v(C.capRun.run?.status_code)}; last answer to the extension: ${short(C.capRun.lastAnswer, 200)}.`);
p();
p('**How the allowance is counted (owner decision D-1, 2026-12-04: the daily READ limit IS the allowance):** every lead READ counts, whether it is imported, held, or skipped as a duplicate. The page is RESERVED before it is read, at up to 25 per page, and an unused part is not refunded (the applied schema has no refund). Run 1 read 46 rows, imported 42 people and used 50 of the 150 (two pages x 25); run 2 (6b) imported nothing - every lead was already imported by the company - and still used 50, because it read them. Reading therefore stops at the daily allowance, as the LinkedIn notice says; a page shorter than 25 uses its full 25.');
p();

p('## 7. Managed Playwright engine (fake browser driver)');
p();
p('The same synthetic pages, through the real engine selection (`active_route = rpa`, reason `playwright_eligible`), the real worker dispatcher (`createSalesNavDispatcher`: scan, governance, lease claim, preparation, page loop) and the real Playwright reader (`createSalesNavPlaywrightReader`).');
p();
p('**The fake-driver seam:** `SalesNavDispatcherDeps.readerSession` (the `ReaderSessionPort` in `backend/services/workerDispatch/salesNavDispatchPorts.ts`). In production it is `salesNavReaderSessionPort()`, which restores the stored LinkedIn session and opens a real browser through `openSalesNavReaderSession`. In the harness its `open()` returns a session whose `readPage` is the real Playwright reader over `secureTargetDouble` (Agent E\'s double of the secure browser context) wrapping a JSDOM page that serves the synthetic HTML from memory. Also injected: the session-eligibility port (production: login disabled), worker availability, billing entitlement, and `rpaLoginDisabled: false` for engine selection.');
p();
p('**Not exercised by this harness:** the real browser launcher, the egress proxy, the secure browser context, the stored-session restore and decryption, the identity check on the neutral page. Agent B/E\'s own suites cover those separately (some with a real local Chromium).');
p();
stepTable('7 Playwright');
p('### Chrome vs Playwright');
p();
const ac = C.attributionChrome; const ap = W.attributionPlaywright;
table(['', 'Chrome extension', 'Managed Playwright'], [
  ['Engine selected', v(C.submission?.accepted?.execution?.engine), v(W.pwSubmission?.execution?.engine)],
  ['Run status', v(C.chromeRun1?.run?.status), v(W.pwRun1?.status)],
  ['Pages read', v(C.chromeRun1?.run?.pages_read), v(W.pwRun1?.pages_read)],
  ['Imported / duplicates skipped / rejected', `${v(cc?.imported)} / ${v(cc?.duplicatesSkipped)} / ${v(cc?.rejectedByServer)}`, `${v(pc?.imported)} / ${v(pc?.duplicatesSkipped)} / ${v(pc?.rejectedByServer)}`],
  ['Re-submission: imported / skipped', `${v(C.chromeRun2?.run?.created_count)} / ${v(C.chromeRun2?.run?.skipped_duplicates)}`, `${v(W.pwRun2?.created_count)} / ${v(W.pwRun2?.skipped_duplicates)}`],
  ['Source', v(ac?.source), v(ap?.source)],
  ['Source type', v(ac?.sourceType), v(ap?.sourceType)],
  ['Capture transport (the only intended difference)', v(ac?.captureTransport), v(ap?.captureTransport)],
  ['Run id on every record', ac ? 'yes (one run id)' : '-', ap ? 'yes (one run id)' : '-'],
]);

p('## 8. Production configuration refuses the synthetic authorisation');
p();
p('Everything the harness opens, it opens by passing values into the code under test. With the production defaults (no injection) every door is still closed. `SALESNAV_EXTENSION_LEGAL_CLEARED` lives only in `backend/services/salesNav/gate.ts` (environment only) and was neither edited nor set.');
p();
stepTable('8 Production refuses');
stepTable('0 Safety');

p('## 10. Mutation checks');
p();
p('Each key claim was broken on purpose in the production code (temporarily, in this worktree only), the Chrome suite was run on a fresh database copy, and the code was restored byte-for-byte. A useful test must FAIL when its claim is broken.');
p();
if (mut) {
  table(['Mutant', 'What was broken', 'Outcome', 'Checks that caught it'], mut.results.map((r) => [r.id, r.claim, r.status === 'KILLED' ? 'KILLED (test failed, as it should)' : `**${r.status}**${r.reason ? `: ${v(r.reason)}` : ''}`,
    r.failedChecks.length ? r.failedChecks.slice(0, 4).map((c) => `${c.label} (expected ${short(c.expected, 40)}, got ${short(c.actual, 40)})`).join('; ') + (r.failedChecks.length > 4 ? `; +${r.failedChecks.length - 4} more` : '')
      : (r.failedTests.length ? `tests: ${r.failedTests.join('; ')}` : (r.suiteError?.length ? v(r.suiteError.join(' ')) : '-'))]));
  p(`Production files restored after the mutants: **${mut.restored ? 'yes, byte-identical' : `NO: ${mut.drift.join(', ')}`}**.`);
} else p('_Mutation checks were not run in this invocation (SN_ACCEPT_SKIP_MUTANTS)._');
p();

p('## 11. What failed, and what this run could not demonstrate');
p();
const failed = allChecks.filter((c) => !c.pass);
if (failed.length) {
  p('**Failed checks:**');
  p();
  table(['Step', 'Check', 'Expected', 'Actual'], failed.map((c) => [c.step, v(c.label), short(c.expected), short(c.actual)]));
} else p('No recorded check failed.');
p();
p('Not demonstrated, or demonstrated only with a double (be aware before relying on this report):');
p();
for (const g of [
  'No live extraction. The page reader\'s markup selectors are synthetic fixtures and remain UNVERIFIED against a real Sales Navigator page (the reader says so itself).',
  'The real PI resolver and tables (`ingestLeadBatch` -> canonical prospects, `source_records`, provenance contributions) were not run: the PI store is an in-memory double with the same source-record rules. "No second PI record" is therefore proven up to the duplicate screen and the double; the real-schema CI suite `salesnav_page_end_to_end` covers the real PI write separately.',
  'The full Omnivyra database was not built (the full baseline needs pgvector and Docker, neither allowed here); only the six Sales Navigator migrations ran on a minimal bootstrap. Feature flags, consent ledger, memberships and extension sessions were doubles.',
  'The TPIG agreement is a TEST-ONLY version registered in the test process; the repository\'s Sales Navigator agreement is a draft placeholder and is refused (section 2 shows the placeholder guard).',
  'The LinkedIn notice in the repository is a placeholder; the checklist blocks submission until it is final (stage C0). The harness marked the same text final in the test process only.',
  'The managed Playwright engine ran with a fake browser driver (section 7); browser launch, proxy, secure context and session restore were not exercised. Playwright login and dispatch remain disabled in production (section 8).',
  'B/C wiring: in production the account gate still uses `NO_SUBSCRIPTION_VERIFIER` and an EMPTY list of authorised mechanisms, so Super Admin seat evidence does not yet make an account eligible outside this harness (section 8). The harness connects Agent C\'s seat-evidence read to Agent B\'s gate with a small TEST-ONLY adapter; the real adapter is being built on feat/sn-complete-20261204.',
  'The setup route\'s own allowance figure (`eligibility.allowance.dailyLimit`) comes from the older fixed 150 constant and the 074 counter, not from the database policy that `POST /status` and the reservations use. They agree today (150) but would diverge if the policy changes.',
  'A "free LinkedIn account" here means an account with no seat evidence; there is no way to detect a free account itself.',
]) p(`- ${g}`);
p();
p('---');
p('Generated by `scripts/salesnav/render-synthetic-acceptance-report.js` from the recorded run in `' + OUT.replace(/\\/g, '/') + '`.');

fs.mkdirSync(path.dirname(REPORT), { recursive: true });
fs.writeFileSync(REPORT, L.join('\n') + '\n');
console.log(`report written: ${REPORT} (${overall ? 'PASS' : 'FAIL'}; ${passCount}/${allChecks.length} checks)`);
