/**
 * Agent E (re-review item 5): pins the `browser-security-adversarial` job in .github/workflows/browser-runtime-lifecycle.yml
 * (RESULT-REPORTING 12.13). The job must install Chromium BEFORE the suites run, and run them with CI=true so a
 * missing browser FAILS (chromiumRequirement). The checks are a pure function over the parsed workflow, applied to the
 * real file and - as failing controls - to copies with one defect each.
 */
import fs from 'fs';
import path from 'path';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const yaml = require('js-yaml');

const WF = path.join(__dirname, '..', '..', '..', '.github', 'workflows', 'browser-runtime-lifecycle.yml');

const DEBUG_GUARD_SUITES = ['remoteLoginDebugGuard.test.ts', 'remoteLoginDebugGuardDelta3Pins.test.ts', 'remoteLoginDebugGuardServerChannel.test.ts'];

function jobProblems(wf: any): string[] {
  const p: string[] = [];
  const job = wf?.jobs?.['browser-security-adversarial'];
  if (!job) return ['job missing'];
  const steps: any[] = Array.isArray(job.steps) ? job.steps : [];
  const checkout = steps.find((s) => String(s.uses || '').startsWith('actions/checkout@'));
  if (!checkout || checkout.with?.['persist-credentials'] !== false) p.push('checkout must not persist credentials');
  const install = steps.findIndex((s) => /npx playwright install --with-deps chromium/.test(String(s.run || '')));
  const run = steps.findIndex((s) => /browserSecurityAdversarial\.test\.ts/.test(String(s.run || '')));
  if (install < 0) p.push('Chromium install step missing');
  if (run < 0) p.push('adversarial suite not run');
  if (install >= 0 && run >= 0 && install > run) p.push('Chromium installed AFTER the suites');
  if (run >= 0 && String(steps[run].env?.CI) !== 'true') p.push('suites not run with CI=true');
  // Release round: the launch-baseline suites (Agent C) run in this job too - the real-Chromium one has no other CI home.
  for (const suite of ['browserSecurityLaunchBaseline.test.ts', 'browserSecurityLaunchBaselineChromium.test.ts']) {
    if (run >= 0 && !String(steps[run].run || '').includes(`backend/tests/unit/${suite}`)) p.push(`${suite} not run`);
  }
  // G (pw165) F3: the remote-login DEBUG guard is compared with the REAL installed playwright bundle (not a mapped
  // copy), so its suites run here after a step that proves the installed playwright + core ARE the package.json pin
  for (const suite of DEBUG_GUARD_SUITES) {
    if (run >= 0 && !String(steps[run].run || '').includes(`backend/tests/unit/${suite}`)) p.push(`${suite} not run`);
  }
  const pin = steps.findIndex((s) => /require\('\.\/package\.json'\)\.dependencies\.playwright/.test(String(s.run || ''))
    && /playwright-core\/package\.json/.test(String(s.run || '')) && /process\.exit\(1\)/.test(String(s.run || '')));
  if (pin < 0) p.push('installed playwright not checked against the pin');
  else if (run >= 0 && pin > run) p.push('installed playwright checked AFTER the suites');
  return p;
}

describe('browser-security-adversarial CI job', () => {
  const src = fs.readFileSync(WF, 'utf8');
  const wf = yaml.load(src);
  it('is present and correct in the real workflow; the workflow still references no secret and keeps its triggers', () => {
    expect(jobProblems(wf)).toEqual([]);
    expect(src).not.toMatch(/secrets\./);
    expect(wf.on.push).toEqual({ branches: ['ci-only/browser-runtime/**'] });
    expect(wf.permissions).toEqual({ contents: 'read' });
  });
  it('FAILING CONTROLS: each single defect is caught', () => {
    const clone = () => JSON.parse(JSON.stringify(wf));
    const noCi = clone();
    noCi.jobs['browser-security-adversarial'].steps.find((s: any) => /browserSecurityAdversarial/.test(String(s.run || ''))).env.CI = 'false';
    expect(jobProblems(noCi)).toEqual(['suites not run with CI=true']);
    const noInstall = clone();
    noInstall.jobs['browser-security-adversarial'].steps = noInstall.jobs['browser-security-adversarial'].steps.filter((s: any) => !/playwright install/.test(String(s.run || '')));
    expect(jobProblems(noInstall)).toEqual(['Chromium install step missing']);
    const reordered = clone();
    const st = reordered.jobs['browser-security-adversarial'].steps;
    const i = st.findIndex((s: any) => /playwright install/.test(String(s.run || '')));
    st.push(st.splice(i, 1)[0]);
    expect(jobProblems(reordered)).toEqual(['Chromium installed AFTER the suites']);
    const gone = clone();
    delete gone.jobs['browser-security-adversarial'];
    expect(jobProblems(gone)).toEqual(['job missing']);
    const noChromiumBaseline = clone();
    const rs = noChromiumBaseline.jobs['browser-security-adversarial'].steps.find((s: any) => /browserSecurityAdversarial/.test(String(s.run || '')));
    rs.run = String(rs.run).replace(/[^\n]*browserSecurityLaunchBaselineChromium\.test\.ts[^\n]*\n/, '');
    expect(jobProblems(noChromiumBaseline)).toEqual(['browserSecurityLaunchBaselineChromium.test.ts not run']);
  });
  it('G (pw165) F3 FAILING CONTROLS: a DEBUG-guard suite dropped; the installed-version check dropped, swallowed or moved after the suites', () => {
    const clone = () => JSON.parse(JSON.stringify(wf));
    const job = (w: any) => w.jobs['browser-security-adversarial'];
    const pinIdx = (w: any) => job(w).steps.findIndex((s: any) => /dependencies\.playwright/.test(String(s.run || '')));
    for (const suite of DEBUG_GUARD_SUITES) {
      const w = clone();
      const rs = job(w).steps.find((s: any) => /browserSecurityAdversarial/.test(String(s.run || '')));
      rs.run = String(rs.run).replace(`backend/tests/unit/${suite}`, '');
      expect(jobProblems(w)).toEqual([`${suite} not run`]);
    }
    const noPin = clone();
    job(noPin).steps.splice(pinIdx(noPin), 1);
    expect(jobProblems(noPin)).toEqual(['installed playwright not checked against the pin']);
    const swallowed = clone();
    job(swallowed).steps[pinIdx(swallowed)].run = String(job(swallowed).steps[pinIdx(swallowed)].run).replace('process.exit(1)', 'void 0');
    expect(jobProblems(swallowed)).toEqual(['installed playwright not checked against the pin']);
    const late = clone();
    const st = job(late).steps;
    st.push(st.splice(pinIdx(late), 1)[0]);
    expect(jobProblems(late)).toEqual(['installed playwright checked AFTER the suites']);
  });
});
