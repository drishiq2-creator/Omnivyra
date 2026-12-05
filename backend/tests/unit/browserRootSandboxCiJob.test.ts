/**
 * BROWSER-ROOT-1 stage 3: pins the `nonroot-sandbox` job in .github/workflows/browser-runtime-lifecycle.yml and the
 * pure judge of scripts/browser-runtime/sandbox-check.js. Hermetic (files only; no Docker, no browser). Each pin has
 * a failing control on a copy with one defect.
 */
import fs from 'fs';
import path from 'path';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const yaml = require('js-yaml');

const REPO = path.resolve(__dirname, '..', '..', '..');
const WF = path.join(REPO, '.github', 'workflows', 'browser-runtime-lifecycle.yml');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const check = require(path.join(REPO, 'scripts', 'browser-runtime', 'sandbox-check.js'));

const runOf = (job: any, re: RegExp) => (job.steps as any[]).findIndex((s) => re.test(String(s.run || '')));

function jobProblems(wf: any): string[] {
  const p: string[] = [];
  const job = wf?.jobs?.['nonroot-sandbox'];
  if (!job) return ['job missing'];
  const steps: any[] = job.steps ?? [];
  const checkout = steps.find((s) => String(s.uses || '').startsWith('actions/checkout@'));
  if (!checkout || checkout.with?.['persist-credentials'] !== false) p.push('checkout must not persist credentials');
  const limits = String(job.env?.LIMITS ?? '');
  if (!/--network none/.test(limits)) p.push('LIMITS lacks --network none');
  const all = steps.map((s) => String(s.run || '')).join('\n');
  // Logical command lines (continuations joined), so a multi-line docker run is checked as one command.
  const commands = all.replace(/\\\n/g, ' ').split('\n');
  for (const l of commands.filter((x) => /\bdocker run\b/.test(x))) if (!l.includes('$LIMITS')) p.push(`docker run without $LIMITS: ${l.trim().slice(0, 60)}`);
  const build = runOf(job, /docker build --file Dockerfile\.worker/);
  if (build < 0) p.push('does not build Dockerfile.worker');
  if (!/grep -q '\^uid=10001\(omnivyra\) gid=10001\(omnivyra\)'/.test(all)) p.push('uid 10001 not asserted');
  const sandboxed = runOf(job, /sandbox-check\.js --expect=sandboxed/);
  const control = runOf(job, /OMNIVYRA_BROWSER_ALLOW_UNSANDBOXED_ROOT=true[\s\S]*sandbox-check\.js --expect=unsandboxed/);
  if (sandboxed < 0) p.push('sandboxed launch not checked');
  if (control < 0) p.push('failing control (opt-out -> unsandboxed) missing');
  if (!/--user 0:0 -e OMNIVYRA_BROWSER_REQUIRE_SANDBOX=true[\s\S]*--expect=refused/.test(all)) p.push('root + require refusal not checked');
  if (sandboxed >= 0 && /--user 0/.test(String(steps[sandboxed].run))) p.push('sandboxed check runs as root');
  const suites = runOf(job, /jest\.js/);
  if (suites < 0) p.push('suites not run');
  else {
    const r = String(steps[suites].run);
    for (const s of ['browserSecurityAdversarial', 'browserSecurityLaunchBaselineChromium', 'qaGMaliciousPageChromium', 'browserLauncherSandbox']) {
      if (!r.includes(`backend/tests/unit/${s}.test.ts`)) p.push(`${s} not run`);
    }
    if (!/-e CI=true/.test(r)) p.push('suites not run with CI=true');
    if (/--user /.test(r)) p.push('suites run with a --user override (must be the image user)');
    if (!/"\$IMAGE"/.test(r)) p.push('suites not run inside the image');
  }
  if (build >= 0 && sandboxed >= 0 && build > sandboxed) p.push('image built after the checks');
  return p;
}

describe('nonroot-sandbox CI job (BROWSER-ROOT-1)', () => {
  const src = fs.readFileSync(WF, 'utf8');
  const wf = yaml.load(src);
  it('is present and correct; the workflow keeps its triggers and references no secret', () => {
    expect(jobProblems(wf)).toEqual([]);
    expect(src).not.toMatch(/secrets\./);
    expect(wf.on.push).toEqual({ branches: ['ci-only/browser-runtime/**'] });
    expect(wf.on.pull_request).toBeUndefined();
    expect(wf.permissions).toEqual({ contents: 'read' });
  });
  it('the existing soak gets the same provisioning and a writable out/ for the non-root image', () => {
    const runs = (wf.jobs.lifecycle.steps as any[]).map((s) => String(s.run || '')).join('\n');
    expect(runs).toContain('docker run --rm $LIMITS $SANDBOX_OPTS "${HARNESS[@]}"');
    expect(runs).toContain('chmod 0777 out');
    expect(runs).toContain('kernel.apparmor_restrict_unprivileged_userns=0');
  });
  it('FAILING CONTROLS: each single defect is caught', () => {
    const clone = () => JSON.parse(JSON.stringify(wf));
    const job = (w: any) => w.jobs['nonroot-sandbox'];
    const drop = (re: RegExp) => { const w = clone(); job(w).steps = job(w).steps.filter((s: any) => !re.test(String(s.run || ''))); return w; };
    expect(jobProblems(drop(/--expect=sandboxed/))).toContain('sandboxed launch not checked');
    expect(jobProblems(drop(/ALLOW_UNSANDBOXED_ROOT=true/))).toContain('failing control (opt-out -> unsandboxed) missing');
    expect(jobProblems(drop(/REQUIRE_SANDBOX=true/))).toContain('root + require refusal not checked');
    expect(jobProblems(drop(/jest\.js/))).toContain('suites not run');
    const asRoot = clone();
    const st = job(asRoot).steps.find((s: any) => /--expect=sandboxed/.test(String(s.run || '')));
    st.run = st.run.replace('docker run --rm $LIMITS', 'docker run --rm $LIMITS --user 0');
    expect(jobProblems(asRoot)).toContain('sandboxed check runs as root');
    const noLimits = clone();
    const st2 = job(noLimits).steps.find((s: any) => /--expect=sandboxed/.test(String(s.run || '')));
    st2.run = st2.run.replace('$LIMITS ', '');
    expect(jobProblems(noLimits).some((x) => x.startsWith('docker run without $LIMITS'))).toBe(true);
    const noQaG = clone();
    const st3 = job(noQaG).steps.find((s: any) => /jest\.js/.test(String(s.run || '')));
    st3.run = st3.run.replace('backend/tests/unit/qaGMaliciousPageChromium.test.ts', '');
    expect(jobProblems(noQaG)).toContain('qaGMaliciousPageChromium not run');
    const gone = clone();
    delete gone.jobs['nonroot-sandbox'];
    expect(jobProblems(gone)).toEqual(['job missing']);
  });
});

describe('sandbox-check.js judge (pure)', () => {
  const r = (o: object = {}) => ({ pid: 1, type: 'renderer', uidMapIdentity: false, noNewPrivs: '1', seccomp: '2', ...o });
  const sb = { decision: { kind: 'sandboxed' }, chromiumSandbox: true };
  it('sandboxed: every renderer in its own userns with NoNewPrivs 1 and Seccomp 2', () => {
    expect(check.judge('sandboxed', { ...sb, procs: [r(), r({ pid: 2 })] })).toEqual({ ok: true, reasons: [] });
  });
  it.each([
    ['identity uid_map', { uidMapIdentity: true }],
    ['no no_new_privs', { noNewPrivs: '0' }],
    ['no seccomp filter', { seccomp: '0' }],
  ])('FAILING CONTROL: one renderer with %s fails the sandboxed verdict', (_n, patch) => {
    expect(check.judge('sandboxed', { ...sb, procs: [r(), r({ pid: 2, ...patch })] }).ok).toBe(false);
  });
  it('sandboxed needs a renderer and the sandboxed decision', () => {
    expect(check.judge('sandboxed', { ...sb, procs: [] }).ok).toBe(false);
    expect(check.judge('sandboxed', { decision: { kind: 'unsandboxed_legacy_root' }, chromiumSandbox: false, procs: [r()] }).ok).toBe(false);
  });
  it('unsandboxed control needs a renderer with the identity map; refused needs the code and no process', () => {
    expect(check.judge('unsandboxed', { chromiumSandbox: false, procs: [r({ uidMapIdentity: true })] }).ok).toBe(true);
    expect(check.judge('unsandboxed', { chromiumSandbox: false, procs: [r()] }).ok).toBe(false);
    expect(check.judge('refused', { refusedCode: 'BROWSER_SANDBOX_REFUSED', procs: [] }).ok).toBe(true);
    expect(check.judge('refused', { refusedCode: 'BROWSER_SANDBOX_REFUSED', procs: [r()] }).ok).toBe(false);
    expect(check.judge('refused', { refusedCode: null, procs: [] }).ok).toBe(false);
  });
  it('the uid_map parser recognises only the identity map', () => {
    expect(check.isIdentityUidMap('         0          0 4294967295\n')).toBe(true);
    expect(check.isIdentityUidMap('         0      10001          1\n')).toBe(false);
  });
});
