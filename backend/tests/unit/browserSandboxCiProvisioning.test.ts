/**
 * BROWSER-ROOT-1 (G R2-4): since stage 1, a non-root process launches Chromium WITH its sandbox, and the launcher
 * refuses (BROWSER_SANDBOX_REFUSED) where unprivileged user namespaces are blocked - which ubuntu-24.04 runners do by
 * default (AppArmor, kernel.apparmor_restrict_unprivileged_userns=1). So every CI job that runs a REAL-Chromium suite
 * on the (non-root) runner must lift that restriction BEFORE the suite runs.
 *
 * Hermetic: reads the repository only. The suite list is DERIVED (a test file that loads the real playwright module
 * and launches through the launcher or the launch baseline), and pinned, so a new real-Chromium suite cannot slip in
 * unprovisioned. Every rule has a failing control on a copy of the workflows with one defect.
 *
 * KNOWN BLIND SPOTS (G D3-2, INFO - documented, not enforced):
 *   - Directory / pattern runs: a job that runs `jest backend/tests/unit` (or a --testPathPattern / --selectProjects
 *     glob) executes these suites without NAMING them, so no step "runs" a listed suite and the sysctl is not
 *     required. Today no workflow runs the unit directory wholesale (pi-verification derives an explicit list that
 *     contains none of them); a future wholesale job must add the sysctl step or exclude these suites.
 *   - Dynamic loading: the derivation sees a real-Chromium suite only through a literal `require('playwright')` or
 *     `import ... from 'playwright'` statement. A suite that loads it dynamically (`await import('playwright')`, a
 *     computed specifier, a helper module that does the require) is not derived; the POPULATION pin then has to be
 *     updated by hand when such a suite is added.
 */
import fs from 'fs';
import path from 'path';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const yaml = require('js-yaml');

const REPO = path.resolve(__dirname, '..', '..', '..');
const UNIT = path.join(REPO, 'backend', 'tests', 'unit');
const WF_DIR = path.join(REPO, '.github', 'workflows');
const SYSCTL = 'kernel.apparmor_restrict_unprivileged_userns=0';

/** The real-Chromium, sandbox-launching suites (pinned; the derivation below must agree). */
const REAL_CHROMIUM_SUITES = [
  'browserSecurityAdversarial.test.ts',
  'browserSecurityLaunchBaselineChromium.test.ts',
  'qaGMaliciousPageChromium.test.ts',
  'salesNavPlaywrightSynthetic.test.ts',
];

function isRealChromiumSuiteSource(src: string): boolean {
    // A STATEMENT that loads the real module (a line starting with const/let/var/import) - not a fixture string or a
    // comment that merely mentions it (playwrightSignalOwnership.test.ts scans sources and quotes both).
    const realPlaywright = /^\s*(?:(?:const|let|var)\s+[\w{}\s,:]+=\s*require\(\s*['"]playwright['"]\s*\)|import\s[^'"\n]*from\s+['"]playwright['"])/m.test(src);
    const launches = /^[^'"`\n]*\b(?:launchBrowser|buildBrowserLaunchBaseline)\s*\(/m.test(src);
    return realPlaywright && launches;
}

function deriveRealChromiumSuites(): string[] {
  return fs.readdirSync(UNIT).filter((f) => f.endsWith('.test.ts'))
    .filter((f) => isRealChromiumSuiteSource(fs.readFileSync(path.join(UNIT, f), 'utf8'))).sort();
}

type Problem = string;
/** For every job step that runs one of the suites ON THE RUNNER (not inside a container image), the same job must run the sysctl in an EARLIER step. */
function provisioningProblems(workflows: Record<string, any>, suites: string[]): Problem[] {
  const out: Problem[] = [];
  for (const [file, wf] of Object.entries(workflows)) {
    for (const [jobName, job] of Object.entries<any>(wf?.jobs ?? {})) {
      const steps: any[] = Array.isArray(job?.steps) ? job.steps : [];
      steps.forEach((step, i) => {
        const run = String(step?.run ?? '');
        if (!/jest/.test(run)) return;
        const hit = suites.filter((s) => run.includes(s));
        if (hit.length === 0) return;
        if (/docker run/.test(run)) return; // inside the image: the container's own provisioning ($SANDBOX_OPTS) applies
        const provisioned = steps.slice(0, i).some((s) => String(s?.run ?? '').includes(SYSCTL));
        if (!provisioned) out.push(`${file} job ${jobName}: runs ${hit.join(', ')} without "${SYSCTL}" in an earlier step`);
      });
    }
  }
  return out;
}

function loadWorkflows(): Record<string, any> {
  const out: Record<string, any> = {};
  for (const f of fs.readdirSync(WF_DIR).filter((x) => /\.ya?ml$/.test(x))) out[f] = yaml.load(fs.readFileSync(path.join(WF_DIR, f), 'utf8'));
  return out;
}

describe('BROWSER-ROOT-1 R2-4: every real-Chromium CI job lifts the ubuntu-24.04 userns restriction first', () => {
  const workflows = loadWorkflows();

  it('POPULATION: the derived real-Chromium suites are exactly the pinned list', () => {
    expect(deriveRealChromiumSuites()).toEqual([...REAL_CHROMIUM_SUITES].sort());
  });

  it('the derivation counts real statements only (CONTROL: a scanner that QUOTES require/launchBrowser is not a real-Chromium suite)', () => {
    const real = [
      "    const pw = require('playwright');",
      "    browser = await launchBrowser({ purpose: 'x', playwright: pw });",
    ].join('\n');
    const scanner = [
      `    ["const { chromium } = require('playwright');", 'renamed'],`,
      `    "const b = await launchBrowser({ purpose: 'a' });",`,
    ].join('\n');
    const comment = [" * const pw = require('playwright');", ' * launchBrowser( is the one launch path'].join('\n');
    expect(isRealChromiumSuiteSource(real)).toBe(true);
    expect(isRealChromiumSuiteSource(scanner)).toBe(false);
    expect(isRealChromiumSuiteSource(comment)).toBe(false);
  });

  it('INVENTORY: they run in exactly one runner job today (browser-runtime-lifecycle / browser-security-adversarial)', () => {
    const runners: string[] = [];
    for (const [file, wf] of Object.entries(workflows)) {
      for (const [jobName, job] of Object.entries<any>(wf?.jobs ?? {})) {
        const runs = (job?.steps ?? []).map((s: any) => String(s?.run ?? '')).filter((r: string) => /jest/.test(r) && !/docker run/.test(r));
        if (runs.some((r: string) => REAL_CHROMIUM_SUITES.some((s) => r.includes(s)))) runners.push(`${file}#${jobName}`);
      }
    }
    expect(runners).toEqual(['browser-runtime-lifecycle.yml#browser-security-adversarial']);
  });

  it('every such job runs the sysctl BEFORE the suites', () => {
    expect(provisioningProblems(workflows, REAL_CHROMIUM_SUITES)).toEqual([]);
  });

  it('FAILING CONTROLS: a missing sysctl, a sysctl after the suites, and a new unprovisioned job are each caught', () => {
    const clone = () => JSON.parse(JSON.stringify(workflows));
    const W = 'browser-runtime-lifecycle.yml';
    const J = 'browser-security-adversarial';

    const missing = clone();
    missing[W].jobs[J].steps = missing[W].jobs[J].steps.filter((s: any) => !String(s.run ?? '').includes(SYSCTL));
    expect(provisioningProblems(missing, REAL_CHROMIUM_SUITES)).toHaveLength(1);

    const late = clone();
    const st = late[W].jobs[J].steps;
    const i = st.findIndex((s: any) => String(s.run ?? '').includes(SYSCTL));
    st.push(st.splice(i, 1)[0]);
    expect(provisioningProblems(late, REAL_CHROMIUM_SUITES)).toHaveLength(1);

    const extra = clone();
    extra['new.yml'] = { jobs: { j: { steps: [{ run: 'npx playwright install chromium' }, { run: 'node ./node_modules/jest/bin/jest.js backend/tests/unit/qaGMaliciousPageChromium.test.ts' }] } } };
    expect(provisioningProblems(extra, REAL_CHROMIUM_SUITES)).toEqual(['new.yml job j: runs qaGMaliciousPageChromium.test.ts without "kernel.apparmor_restrict_unprivileged_userns=0" in an earlier step']);
  });

  it('CONTROL: a suite run INSIDE the worker image (docker run) is exempt here - the container provisioning covers it', () => {
    const w = { 'x.yml': { jobs: { j: { steps: [{ run: 'docker run --rm "$IMAGE" node ./node_modules/jest/bin/jest.js backend/tests/unit/qaGMaliciousPageChromium.test.ts' }] } } } };
    expect(provisioningProblems(w, REAL_CHROMIUM_SUITES)).toEqual([]);
  });
});
