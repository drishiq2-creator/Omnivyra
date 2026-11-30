#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';
/**
 * Reads the lifecycle-soak JSON summaries written by the CI matrix and states
 * the two hypotheses' verdicts. Usage: node compare-variants.js <dir>
 *
 * REQUIRED (production-shaped, must pass or this exits 1):
 *   tini          image ENTRYPOINT (tini is PID 1) - the shipped configuration
 *   docker-init   docker --init (docker-init is PID 1)
 *   shm-small     --shm-size=16m with the launcher's default args (--disable-dev-shm-usage)
 * EXPERIMENTS (reported, never fail the job - a failure there is the evidence):
 *   no-init       node is PID 1 (the configuration before this change)
 *   shm-small-noflag  --shm-size=16m WITHOUT --disable-dev-shm-usage
 *   tini-direct   --entrypoint /usr/bin/tini, WITHOUT the docker-entrypoint.sh hop (ci-diag A/B)
 *
 * REPETITIONS (ci-diag tini A/B): when <dir> holds rep-<n>/ subdirectories, each
 * is one repetition (its own <variant>.json + <variant>.inspect from `docker
 * inspect`), and <dir>/order.txt records the shuffled variant order. The
 * per-repetition verdict is the one above; the report adds, per variant: launch
 * failures per repetition, total launches, OOMKilled count, cgroup oom_kill /
 * pids max events, and the error + Chromium stderr snippets of every failure.
 * Written to <dir>/ab-repetitions.json; exits 1 if a REQUIRED variant failed in
 * any repetition.
 */
const fs = require('fs');
const path = require('path');

const REQUIRED = ['tini', 'docker-init', 'shm-small'];
const EXPERIMENTS = ['no-init', 'shm-small-noflag', 'tini-direct'];

function load(dir, variant) {
  const f = path.join(dir, `${variant}.json`);
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}
function failedChecks(s) {
  return s ? (s.checks || []).filter((c) => !c.ok).map((c) => `${c.scenario}: ${c.name}`) : ['summary missing'];
}

/** The original single-directory verdict (unchanged logic). */
function verdictFor(dir) {
  const v = {};
  for (const name of [...REQUIRED, 'no-init', 'shm-small-noflag']) v[name] = load(dir, name);

  const required = REQUIRED.map((name) => ({
    variant: name,
    present: Boolean(v[name]),
    ok: Boolean(v[name] && v[name].ok),
    pid1: v[name] && v[name].env ? v[name].env.pid1 : null,
    zombie_growth: v[name] ? v[name].zombie_growth : null,
    failed: v[name] && v[name].ok ? [] : failedChecks(v[name]),
  }));

  const noInit = v['no-init'];
  const tini = v.tini;
  let pid1 = 'INCONCLUSIVE (a summary is missing)';
  if (noInit && tini && !noInit.harness_error && !tini.harness_error) {
    if (noInit.zombie_growth > 0 && tini.zombie_growth === 0) pid1 = 'CONFIRMED: zombies accumulate with node as PID 1 and not under tini';
    else if (noInit.zombie_growth === 0) pid1 = 'NOT REPRODUCED: no zombie growth with node as PID 1 in this run';
    else pid1 = 'MIXED: zombies grew under tini too';
  }

  const noflag = v['shm-small-noflag'];
  const flag = v['shm-small'];
  let shm = 'INCONCLUSIVE (a summary is missing)';
  if (noflag && flag) {
    if (!noflag.ok && flag.ok) shm = 'CONFIRMED: 16m /dev/shm fails without --disable-dev-shm-usage and passes with it';
    else if (noflag.ok && flag.ok) shm = 'NOT REPRODUCED: 16m /dev/shm passed even without --disable-dev-shm-usage';
    else shm = 'MIXED: the run with --disable-dev-shm-usage failed too';
  }

  return {
    required,
    required_ok: required.every((r) => r.present && r.ok),
    pid1_hypothesis: pid1,
    pid1_evidence: {
      no_init: noInit && { pid1: noInit.env && noInit.env.pid1, zombie_growth: noInit.zombie_growth, chromium_zombie_growth: noInit.chromium_zombie_growth, ok: noInit.ok },
      tini: tini && { pid1: tini.env && tini.env.pid1, zombie_growth: tini.zombie_growth, chromium_zombie_growth: tini.chromium_zombie_growth, ok: tini.ok },
    },
    shm_hypothesis: shm,
    shm_evidence: {
      with_flag: flag && { ok: flag.ok, failed: failedChecks(flag).slice(0, 5) },
      without_flag: noflag && { ok: noflag.ok, failed: noflag.ok ? [] : failedChecks(noflag).slice(0, 5) },
    },
  };
}

/** `docker inspect` line written by the workflow: "oom_killed=false exit_code=1 ...". */
function parseInspect(text) {
  if (text == null) return null;
  const oom = /oom_killed=(true|false)/.exec(text);
  const code = /exit_code=(-?\d+)/.exec(text);
  return { oom_killed: oom ? oom[1] === 'true' : null, exit_code: code ? Number(code[1]) : null, raw: text.trim().slice(0, 400) };
}
function readOpt(f) { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } }

/** Chromium stderr / exit lines from a browser_log, newest last. */
function stderrSnippet(lines, max = 12) {
  const list = Array.isArray(lines) ? lines : [];
  const keep = list.filter((l) => /\]\[err\]|process did exit|<launching>|<launched>/.test(l));
  return keep.slice(-max);
}

function failureSnippets(s) {
  const out = [];
  const launchFailures = (s && s.launches && s.launches.failures) || [];
  for (const f of launchFailures) {
    out.push({ kind: 'launch', where: f.where, launch: f.launch, error: f.error,
      stderr: stderrSnippet(f.browser_log), memory_events: f.cgroup && f.cgroup.memory_events, pids_events: f.cgroup && f.cgroup.pids_events });
  }
  // sequential cycle failures that were NOT launch failures (a launch failure is listed above)
  const seq = s && s.scenarios && s.scenarios.sequential;
  const seqCheck = seq && (seq.checks || []).find((c) => /cycles without failure/.test(c.name));
  for (const f of (seqCheck && seqCheck.detail && seqCheck.detail.failures) || []) {
    if (/^browserType\.launch/.test(f.error || '') && launchFailures.length) continue;
    out.push({ kind: 'cycle', where: `sequential:${f.cycle}`, error: f.error,
      stderr: stderrSnippet(f.diag && f.diag.browser_log), memory_events: f.diag && f.diag.cgroup && f.diag.cgroup.memory_events,
      pids_events: f.diag && f.diag.cgroup && f.diag.cgroup.pids_events });
  }
  return out.slice(0, 10);
}

function repetitions(dir) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^rep-\d+$/.test(d.name))
    .map((d) => d.name)
    .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));
}

function repetitionReport(dir, reps) {
  const variants = [...REQUIRED, ...EXPERIMENTS];
  const perVariant = {};
  for (const v of variants) {
    perVariant[v] = { reps: [], launches_total: 0, launch_failures_total: 0, sequential_failures_total: 0,
      reps_with_launch_failure: 0, reps_not_ok: 0, oom_killed: 0, cgroup_oom_kill: 0, cgroup_pids_max: 0, missing: 0, snippets: [] };
  }
  const perRep = [];
  for (const rep of reps) {
    const rd = path.join(dir, rep);
    const verdict = verdictFor(rd);
    perRep.push({ rep, required_ok: verdict.required_ok, failed: verdict.required.filter((r) => !r.ok).map((r) => `${r.variant}: ${r.failed.join('; ')}`) });
    for (const v of variants) {
      const s = load(rd, v);
      const insp = parseInspect(readOpt(path.join(rd, `${v}.inspect`)));
      const agg = perVariant[v];
      if (!s) {
        agg.missing += 1;
        agg.reps.push({ rep, present: false, inspect: insp });
        if (insp && insp.oom_killed) agg.oom_killed += 1;
        continue;
      }
      const launches = s.launches || { total: null, failed: null };
      const seqCheck = s.scenarios && s.scenarios.sequential && (s.scenarios.sequential.checks || []).find((c) => /cycles without failure/.test(c.name));
      const seqFailed = seqCheck && seqCheck.detail ? seqCheck.detail.failed || 0 : 0;
      const memEnd = (s.cgroup_end && s.cgroup_end.memory_events) || {};
      const pidsEnd = (s.cgroup_end && s.cgroup_end.pids_events) || {};
      agg.launches_total += launches.total || 0;
      agg.launch_failures_total += launches.failed || 0;
      agg.sequential_failures_total += seqFailed;
      if ((launches.failed || 0) > 0) agg.reps_with_launch_failure += 1;
      if (!s.ok) agg.reps_not_ok += 1;
      if (insp && insp.oom_killed) agg.oom_killed += 1;
      agg.cgroup_oom_kill += memEnd.oom_kill || 0;
      agg.cgroup_pids_max += pidsEnd.max || 0;
      const snippets = failureSnippets(s);
      for (const sn of snippets) if (agg.snippets.length < 10) agg.snippets.push({ rep, ...sn });
      agg.reps.push({ rep, present: true, ok: s.ok, pid1: s.env && s.env.pid1, launches: launches.total, launch_failures: launches.failed,
        sequential_failures: seqFailed, failed_checks: s.ok ? [] : failedChecks(s).slice(0, 5), oom_killed: insp && insp.oom_killed,
        exit_code: insp && insp.exit_code, cgroup_oom_kill: memEnd.oom_kill == null ? null : memEnd.oom_kill,
        cgroup_pids_max: pidsEnd.max == null ? null : pidsEnd.max, harness_error: s.harness_error ? String(s.harness_error).slice(0, 300) : undefined });
    }
  }
  const order = (readOpt(path.join(dir, 'order.txt')) || '').split('\n').filter(Boolean);
  const family = (names) => names.reduce((a, n) => ({ launches: a.launches + perVariant[n].launches_total,
    failures: a.failures + perVariant[n].launch_failures_total }), { launches: 0, failures: 0 });
  return {
    repetitions: reps.length,
    order,
    required_ok_every_rep: perRep.every((r) => r.required_ok),
    per_rep: perRep,
    per_variant: perVariant,
    // Counts only - a direction, not a significance test.
    launch_failures_by_pid1: {
      tini_pid1: { variants: ['tini', 'tini-direct', 'shm-small', 'shm-small-noflag'], ...family(['tini', 'tini-direct', 'shm-small', 'shm-small-noflag']) },
      not_tini: { variants: ['no-init', 'docker-init'], ...family(['no-init', 'docker-init']) },
      tini_with_entrypoint_sh: { variants: ['tini'], ...family(['tini']) },
      tini_direct: { variants: ['tini-direct'], ...family(['tini-direct']) },
    },
  };
}

function printTable(rep) {
  const lines = ['', 'variant            reps  launches  launch-fail  per-rep launch failures  OOMKilled  cg-oom_kill  cg-pids-max  missing'];
  for (const [v, a] of Object.entries(rep.per_variant)) {
    const perRep = a.reps.map((r) => (r.present ? String(r.launch_failures) : 'x')).join(',');
    lines.push(`${v.padEnd(18)} ${String(a.reps.length).padStart(4)}  ${String(a.launches_total).padStart(8)}  ${String(a.launch_failures_total).padStart(11)}  ${perRep.padEnd(23)}  ${String(a.oom_killed).padStart(9)}  ${String(a.cgroup_oom_kill).padStart(11)}  ${String(a.cgroup_pids_max).padStart(11)}  ${String(a.missing).padStart(7)}`);
  }
  lines.push('', 'order:', ...rep.order.map((o) => `  ${o}`));
  for (const [v, a] of Object.entries(rep.per_variant)) {
    for (const sn of a.snippets) {
      lines.push('', `--- ${v} ${sn.rep} ${sn.kind} ${sn.where}: ${sn.error}`);
      lines.push(`    memory.events=${JSON.stringify(sn.memory_events)} pids.events=${JSON.stringify(sn.pids_events)}`);
      for (const l of sn.stderr || []) lines.push(`    ${l}`);
    }
  }
  console.log(lines.join('\n'));
}

function main() {
  const dir = process.argv[2] || '.';
  const reps = fs.existsSync(dir) ? repetitions(dir) : [];
  if (reps.length > 0) {
    const report = repetitionReport(dir, reps);
    fs.writeFileSync(path.join(dir, 'ab-repetitions.json'), JSON.stringify(report, null, 2));
    printTable(report);
    process.exit(report.required_ok_every_rep ? 0 : 1);
  }
  const verdict = verdictFor(dir);
  const json = JSON.stringify(verdict, null, 2);
  fs.writeFileSync(path.join(dir, 'ab-verdict.json'), json);
  console.log(json);
  process.exit(verdict.required_ok ? 0 : 1);
}

if (require.main === module) main();
module.exports = { verdictFor, repetitionReport, parseInspect, stderrSnippet };
