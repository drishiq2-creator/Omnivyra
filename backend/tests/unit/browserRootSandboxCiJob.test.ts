/**
 * BROWSER-ROOT-1 stage 3: pins the `nonroot-sandbox` job in .github/workflows/browser-runtime-lifecycle.yml and the
 * pure judge of scripts/browser-runtime/sandbox-check.js. Hermetic (files only; no Docker, no browser). Each pin has
 * a failing control on a copy with one defect.
 */
import fs from 'fs';
import path from 'path';
import { USERNS_PROBE_ARGS, USERNS_PROBE_CMD } from '../../services/browserRuntime/browserSandbox';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const yaml = require('js-yaml');

const REPO = path.resolve(__dirname, '..', '..', '..');
const WF = path.join(REPO, '.github', 'workflows', 'browser-runtime-lifecycle.yml');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const check = require(path.join(REPO, 'scripts', 'browser-runtime', 'sandbox-check.js'));

/** G F-1: the CI probe is EXACTLY the launcher's probe (same command, same args). */
const PROBE_IN_IMAGE = `--entrypoint ${USERNS_PROBE_CMD} "$IMAGE" ${USERNS_PROBE_ARGS.join(' ')}`;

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
  const stock = runOf(job, /stock_userns=/);
  if (stock < 0) p.push('stock_userns not recorded');
  else if (!String(steps[stock].run).includes(PROBE_IN_IMAGE)) p.push('stock_userns probe differs from the launcher probe');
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
    // r7d CI 48775803698 + diag matrix 48784916942: on --network none (lo only) Chromium gathers no WebRTC network, so
    // 9.8's unprotected control sends no UDP, sandbox or not. The suites run on a docker --internal network (a real
    // interface, still no egress) with the job's other limits unchanged.
    const sl = String(steps[suites].env?.LIMITS ?? '');
    const net = /--network (\S+)/.exec(sl)?.[1];
    if (!net || ['none', 'host', 'bridge', 'default'].includes(net)) p.push('suites not on a docker --internal network');
    else {
      const create = runOf(job, new RegExp(`docker network create --internal ${net.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`));
      if (create < 0) p.push('suites network not created with --internal');
      else if (create > suites) p.push('suites network created after the suites');
    }
    const rest = (x: string) => x.replace(/--network \S+/, '').trim().split(/\s+/).sort().join(' ');
    if (net && rest(sl) !== rest(limits)) p.push('suites LIMITS differ from the job LIMITS beyond the network');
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
  it('the existing soak gets the same provisioning (the SAME probe) and a writable out/ for the non-root image', () => {
    const runs = (wf.jobs.lifecycle.steps as any[]).map((s) => String(s.run || '')).join('\n');
    expect(runs).toContain('docker run --rm $LIMITS $SANDBOX_OPTS "${HARNESS[@]}"');
    expect(runs).toContain('chmod 0777 out');
    expect(runs).toContain('kernel.apparmor_restrict_unprivileged_userns=0');
    expect(runs).toContain(PROBE_IN_IMAGE);
  });
  it('G F-1: no step still probes with the weaker bare `unshare -U`', () => {
    expect(src).not.toMatch(/unshare"?\s+"?\$IMAGE"?\s+-U\b/);
    expect(src).not.toMatch(/--entrypoint unshare "\$IMAGE" -U true/);
  });
  it('FAILING CONTROLS: each single defect is caught', () => {
    const clone = () => JSON.parse(JSON.stringify(wf));
    const job = (w: any) => w.jobs['nonroot-sandbox'];
    const drop = (re: RegExp) => { const w = clone(); job(w).steps = job(w).steps.filter((s: any) => !re.test(String(s.run || ''))); return w; };
    expect(jobProblems(drop(/--expect=sandboxed/))).toContain('sandboxed launch not checked');
    expect(jobProblems(drop(/ALLOW_UNSANDBOXED_ROOT=true/))).toContain('failing control (opt-out -> unsandboxed) missing');
    expect(jobProblems(drop(/REQUIRE_SANDBOX=true/))).toContain('root + require refusal not checked');
    expect(jobProblems(drop(/jest\.js/))).toContain('suites not run');
    expect(jobProblems(drop(/stock_userns=/))).toContain('stock_userns not recorded');
    const weak = clone();
    const sw = job(weak).steps.find((s: any) => /stock_userns=/.test(String(s.run || '')));
    sw.run = sw.run.replace(PROBE_IN_IMAGE, '--entrypoint unshare "$IMAGE" -U true');
    expect(jobProblems(weak)).toContain('stock_userns probe differs from the launcher probe');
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
  it('9.8 network: FAILING CONTROLS - suites back on --network none, no step LIMITS, a non-internal network, created late, other limits changed', () => {
    const clone = () => JSON.parse(JSON.stringify(wf));
    const job = (w: any) => w.jobs['nonroot-sandbox'];
    const suitesStep = (w: any) => job(w).steps.find((s: any) => /jest\.js/.test(String(s.run || '')));
    const netOf = (w: any) => /--network (\S+)/.exec(String(suitesStep(w).env?.LIMITS ?? ''))![1];
    const none = clone();
    suitesStep(none).env.LIMITS = suitesStep(none).env.LIMITS.replace(/--network \S+/, '--network none');
    expect(jobProblems(none)).toEqual(['suites not on a docker --internal network']);
    const noEnv = clone();
    delete suitesStep(noEnv).env;
    expect(jobProblems(noEnv)).toEqual(['suites not on a docker --internal network']);
    const notInternal = clone();
    const n = netOf(notInternal);
    for (const s of job(notInternal).steps) if (s.run) s.run = String(s.run).replace(`docker network create --internal ${n}`, `docker network create ${n}`);
    expect(jobProblems(notInternal)).toEqual(['suites network not created with --internal']);
    const late = clone();
    const steps = job(late).steps as any[];
    const ci = steps.findIndex((s) => String(s.run || '').includes(`docker network create --internal ${netOf(late)}`));
    const [createStep] = steps.splice(ci, 1);
    steps.push(createStep);
    expect(jobProblems(late)).toEqual(['suites network created after the suites']);
    const looser = clone();
    suitesStep(looser).env.LIMITS = suitesStep(looser).env.LIMITS.replace('--memory=3g', '--memory=8g');
    expect(jobProblems(looser)).toEqual(['suites LIMITS differ from the job LIMITS beyond the network']);
  });
});

describe('sandbox-check.js judge (pure) - G F-4: evidence must DIFFER from the harness (parent) process', () => {
  const PARENT = { seccomp: '0', seccompFilters: 0, noNewPrivs: '0' };
  const r = (o: object = {}) => ({ pid: 1, type: 'renderer', state: 'S', uidMapIdentity: false, noNewPrivs: '1', seccomp: '2', seccompFilters: 1, ...o });
  const sb = (o: object = {}) => ({ decision: { kind: 'sandboxed' }, chromiumSandbox: true, parent: PARENT, ...o });

  it('sandboxed: every renderer in its own userns, with NoNewPrivs and a seccomp filter the parent does not have', () => {
    expect(check.judge('sandboxed', { ...sb(), procs: [r(), r({ pid: 2 })] })).toMatchObject({ ok: true, reasons: [] });
  });
  it.each([
    ['identity uid_map', { uidMapIdentity: true }],
    ['no no_new_privs', { noNewPrivs: '0' }],
    ['no seccomp filter', { seccomp: '0', seccompFilters: 0 }],
  ])('FAILING CONTROL: one renderer with %s fails the sandboxed verdict', (_n, patch) => {
    expect(check.judge('sandboxed', { ...sb(), procs: [r(), r({ pid: 2, ...patch })] }).ok).toBe(false);
  });
  it('the container\'s own seccomp filter is NOT evidence: renderer filters must exceed the parent\'s', () => {
    const dockerDefault = { seccomp: '2', seccompFilters: 1, noNewPrivs: '0' };
    expect(check.judge('sandboxed', { ...sb({ parent: dockerDefault }), procs: [r({ seccompFilters: 1 })] }).ok).toBe(false);
    expect(check.judge('sandboxed', { ...sb({ parent: dockerDefault }), procs: [r({ seccompFilters: 2 })] }).ok).toBe(true);
  });
  it('without filter counts (old kernel): Seccomp 2 counts only when the parent is not already filtered', () => {
    const noCounts = { seccomp: '2', seccompFilters: null, noNewPrivs: '0' };
    expect(check.judge('sandboxed', { ...sb({ parent: noCounts }), procs: [r({ seccompFilters: null })] }).ok).toBe(false);
    expect(check.judge('sandboxed', { ...sb({ parent: { ...noCounts, seccomp: '0' } }), procs: [r({ seccompFilters: null })] }).ok).toBe(true);
  });
  it('a parent that already has NoNewPrivs 1: NoNewPrivs is recorded as non-discriminating (uid_map + seccomp still required)', () => {
    const nnp = { seccomp: '0', seccompFilters: 0, noNewPrivs: '1' };
    const v = check.judge('sandboxed', { ...sb({ parent: nnp }), procs: [r()] });
    expect(v.ok).toBe(true);
    expect(v.notes).toContain('parent already NoNewPrivs 1: NoNewPrivs is not evidence here');
    expect(check.judge('sandboxed', { ...sb({ parent: nnp }), procs: [r({ uidMapIdentity: true })] }).ok).toBe(false);
  });
  it('seccomp MODE must be filter (2) even when a filter count is present; a zombie renderer is never evidence', () => {
    expect(check.judge('sandboxed', { ...sb(), procs: [r({ seccomp: '0', seccompFilters: 5 })] }).ok).toBe(false);
    const onlyZombie = check.judge('sandboxed', { ...sb(), procs: [r({ state: 'Z' })] });
    expect(onlyZombie.ok).toBe(false);
    expect(onlyZombie.reasons).toContain('no renderer observed');
  });
  it('parseStat takes the state after the LAST ")" (a comm may contain one)', () => {
    expect(check.parseStat('9 (a) b) S 1')).toEqual({ comm: 'a) b', state: 'S' });
  });
  it('the parent facts are mandatory: without them nothing can be compared', () => {
    expect(check.judge('sandboxed', { ...sb({ parent: null }), procs: [r()] }).ok).toBe(false);
  });
  it('sandboxed needs a renderer and the sandboxed decision', () => {
    expect(check.judge('sandboxed', { ...sb(), procs: [] }).ok).toBe(false);
    expect(check.judge('sandboxed', { ...sb({ decision: { kind: 'unsandboxed_legacy_root' }, chromiumSandbox: false }), procs: [r()] }).ok).toBe(false);
  });
  // The control's renderers: what an UNsandboxed Chromium looks like - identity map, no own NoNewPrivs, no own filter.
  const c = (o: object = {}) => r({ uidMapIdentity: true, noNewPrivs: '0', seccomp: '0', seccompFilters: 0, ...o });
  it('G F-4 control: needs a renderer with the identity map (an own user namespace fails the control)', () => {
    const ctl = { chromiumSandbox: false, parent: PARENT };
    expect(check.judge('unsandboxed', { ...ctl, procs: [c()] }).ok).toBe(true);
    expect(check.judge('unsandboxed', { ...ctl, procs: [c({ uidMapIdentity: false })] }).ok).toBe(false);
  });
  // CI 48722180986 job 149771008973: Chromium sets NoNewPrivs 1 on its children even with --no-sandbox, so an
  // unsandboxed renderer has NoNewPrivs 1 too. NoNewPrivs therefore cannot tell the two apart: the control records
  // that as a note (never as evidence) and the proof rests on uid_map + seccomp filters, which it still requires.
  const NNP_NOT_EVIDENCE = 'every unsandboxed renderer has NoNewPrivs 1 (Chromium sets it even with --no-sandbox): NoNewPrivs is not evidence here';
  it('ROOT-1 r7b: renderer NoNewPrivs 1 while unsandboxed is recorded as non-discriminating, not a control failure', () => {
    const v = check.judge('unsandboxed', { chromiumSandbox: false, parent: PARENT, procs: [c({ noNewPrivs: '1' })] });
    expect(v).toMatchObject({ ok: true, reasons: [] });
    expect(v.notes).toContain(NNP_NOT_EVIDENCE);
    // a renderer that DOES differ (NoNewPrivs 0): no note, NoNewPrivs did discriminate in this run
    expect(check.judge('unsandboxed', { chromiumSandbox: false, parent: PARENT, procs: [c()] }).notes).not.toContain(NNP_NOT_EVIDENCE);
  });
  it('ROOT-1 r7b CONTROL: with NoNewPrivs non-discriminating, the control still FAILS when uid_map or seccomp filters cannot discriminate', () => {
    const nnp1 = (o: object = {}) => c({ noNewPrivs: '1', ...o });
    const ownNs = check.judge('unsandboxed', { chromiumSandbox: false, parent: PARENT, procs: [nnp1({ uidMapIdentity: false })] });
    expect(ownNs.ok).toBe(false);
    expect(ownNs.reasons.join(' ')).toMatch(/identity uid_map/);
    const filtered = check.judge('unsandboxed', { chromiumSandbox: false, parent: PARENT, procs: [nnp1({ seccomp: '2', seccompFilters: 1 })] });
    expect(filtered.ok).toBe(false);
    expect(filtered.reasons.join(' ')).toMatch(/seccomp filter/);
    expect(check.judge('unsandboxed', { chromiumSandbox: true, parent: PARENT, procs: [nnp1()] }).ok).toBe(false);
  });
  it('G r7c S1: without Seccomp_filters counts the seccomp MODE is controlled - a Seccomp 2 renderer (parent 0) fails the control', () => {
    const noCountsParent = { seccomp: '0', seccompFilters: null, noNewPrivs: '0' };
    const v = check.judge('unsandboxed', { chromiumSandbox: false, parent: noCountsParent, procs: [c({ seccomp: '2', seccompFilters: null })] });
    expect(v.ok).toBe(false);
    expect(v.reasons.join(' ')).toMatch(/Seccomp != 2/);
    // control holds with an unfiltered renderer
    expect(check.judge('unsandboxed', { chromiumSandbox: false, parent: noCountsParent, procs: [c({ seccompFilters: null })] }).ok).toBe(true);
    // the docker-default parent is already Seccomp 2: the mode cannot discriminate there and is not required
    const dockerParent = { seccomp: '2', seccompFilters: 1, noNewPrivs: '0' };
    expect(check.judge('unsandboxed', { chromiumSandbox: false, parent: dockerParent, procs: [c({ seccomp: '2', seccompFilters: 1 })] }).ok).toBe(true);
  });
  // Exact reason strings: the single-renderer reason names every signal, so a regex would also match it and hide the
  // loss of an individual check (r7d mutants uidmap / seccomp / s1mode survived a regex).
  const R_UIDMAP = 'no renderer with the identity uid_map: the probe cannot tell sandboxed from unsandboxed';
  const R_FILTER = 'no renderer without an extra seccomp filter: the seccomp-filter check cannot tell sandboxed from unsandboxed';
  const R_MODE = 'no renderer with Seccomp != 2: the seccomp-mode check cannot tell sandboxed from unsandboxed';
  const R_SINGLE = 'no single renderer is unsandboxed on every signal (identity uid_map, no extra seccomp filter, Seccomp != 2 where the parent is unfiltered)';
  const ctlOf = (procs: object[], parent: object = PARENT) => check.judge('unsandboxed', { chromiumSandbox: false, parent, procs });
  it('G r7c: each signal has its OWN control reason (exact strings, not a shared regex)', () => {
    expect(ctlOf([c({ uidMapIdentity: false })]).reasons).toContain(R_UIDMAP);
    expect(ctlOf([c({ seccomp: '0', seccompFilters: 1 })]).reasons).toContain(R_FILTER);
    expect(ctlOf([c({ seccomp: '2', seccompFilters: null })], { seccomp: '0', seccompFilters: null, noNewPrivs: '0' }).reasons).toContain(R_MODE);
  });
  it('G r7c N1: ONE renderer must be unsandboxed on every available signal - each split pair fails the control on R_SINGLE alone', () => {
    // uid_map | filter split: A identity but filtered (mode unfiltered), B unfiltered but own namespace
    expect(ctlOf([c({ pid: 1, seccompFilters: 1 }), c({ pid: 2, uidMapIdentity: false })]).reasons).toEqual([R_SINGLE]);
    // uid_map | mode split: A identity but Seccomp 2 (no extra filter), B Seccomp 0 but own namespace
    expect(ctlOf([c({ pid: 1, seccomp: '2' }), c({ pid: 2, uidMapIdentity: false })]).reasons).toEqual([R_SINGLE]);
    // filter | mode split (both identity): A filtered but Seccomp 0, B Seccomp 2 but no extra filter
    expect(ctlOf([c({ pid: 1, seccompFilters: 1 }), c({ pid: 2, seccomp: '2' })]).reasons).toEqual([R_SINGLE]);
    // one renderer meeting every signal (alongside split ones) holds
    expect(ctlOf([c({ pid: 1, seccompFilters: 1 }), c({ pid: 2, uidMapIdentity: false }), c({ pid: 3 })])).toMatchObject({ ok: true, reasons: [] });
  });
  describe('ROOT-1 r7b: the exact CI tables (run 48722180986, job 149771008973)', () => {
    const P = (pid: number, type: string, uidMapIdentity: boolean, seccomp: string, seccompFilters: number, noNewPrivs: string) =>
      ({ pid, type, state: 'S', uidMapIdentity, seccomp, seccompFilters, noNewPrivs, environReadable: true, secretEnvKeys: [] });
    const parent = { seccomp: '0', seccompFilters: 0, noNewPrivs: '0' };
    const sandboxedRun = {
      decision: { kind: 'sandboxed', chromiumSandbox: true, uid: 10001 }, chromiumSandbox: true, parent,
      procs: [P(22, 'browser', true, '0', 0, '0'), P(25, 'zygote', true, '0', 0, '1'), P(26, 'zygote', false, '0', 0, '1'),
        P(28, 'zygote', false, '0', 0, '1'), P(46, 'gpu-process', true, '0', 0, '1'), P(59, 'utility', true, '0', 0, '1'),
        P(70, 'renderer', false, '2', 1, '1')],
    };
    const optOutRun = {
      decision: { kind: 'unsandboxed_opt_out', chromiumSandbox: false, uid: 10001 }, chromiumSandbox: false, parent,
      procs: [P(20, 'browser', true, '0', 0, '0'), P(22, 'zygote', true, '0', 0, '1'), P(23, 'zygote', true, '0', 0, '1'),
        P(38, 'gpu-process', true, '0', 0, '1'), P(51, 'utility', true, '0', 0, '1'), P(62, 'renderer', true, '0', 0, '1')],
    };
    it('the opt-out table now meets the FAILING CONTROL (was "no renderer with NoNewPrivs != 1"), with the note', () => {
      const v = check.judge('unsandboxed', optOutRun);
      expect(v).toMatchObject({ ok: true, reasons: [] });
      expect(v.notes).toContain(NNP_NOT_EVIDENCE);
    });
    it('the sandboxed table still meets --expect=sandboxed, unchanged', () => {
      expect(check.judge('sandboxed', sandboxedRun)).toMatchObject({ ok: true, reasons: [], notes: [] });
    });
    it('UNCHANGED sandboxed side: the opt-out table judged as sandboxed fails on every signal it failed on before', () => {
      expect(check.judge('sandboxed', optOutRun).reasons).toEqual([
        'decision unsandboxed_opt_out',
        'chromiumSandbox not true',
        'renderer 62 has the identity uid_map (no user namespace)',
        'renderer 62 Seccomp=0',
        "renderer 62 has no seccomp filter beyond the parent's (0 <= 0)",
      ]);
      // and NoNewPrivs is still REQUIRED on the sandboxed side: a sandboxed-looking renderer without it fails
      const noNnp = { ...sandboxedRun, procs: [P(70, 'renderer', false, '2', 1, '0')] };
      expect(check.judge('sandboxed', noNnp).reasons).toEqual(['renderer 70 NoNewPrivs=0']);
    });
  });
  it('G R2-3: with the parent ALREADY at NoNewPrivs 1 the control does not require NoNewPrivs != 1 (mirrors the sandboxed side) - it notes it', () => {
    const nnpParent = { seccomp: '0', seccompFilters: 0, noNewPrivs: '1' };
    const v = check.judge('unsandboxed', { chromiumSandbox: false, parent: nnpParent, procs: [c({ noNewPrivs: '1' })] });
    expect(v.ok).toBe(true);
    expect(v.notes).toContain('parent already NoNewPrivs 1: NoNewPrivs is not evidence here');
  });
  it('G R2-3: the seccomp-filter discriminator has its own in-run failing control - an unsandboxed renderer has NO filter beyond the parent\'s', () => {
    const dockerParent = { seccomp: '2', seccompFilters: 1, noNewPrivs: '0' };
    // control holds: the renderer has exactly the container's filter
    expect(check.judge('unsandboxed', { chromiumSandbox: false, parent: dockerParent, procs: [c({ seccomp: '2', seccompFilters: 1 })] }).ok).toBe(true);
    // control FAILS: every renderer has an extra filter, so "more filters than the parent" could not tell the two apart
    const bad = check.judge('unsandboxed', { chromiumSandbox: false, parent: dockerParent, procs: [c({ seccomp: '2', seccompFilters: 2 })] });
    expect(bad.ok).toBe(false);
    expect(bad.reasons.join(' ')).toMatch(/seccomp filter/);
    // without filter counts the filter control cannot run: recorded as a note, never silently passed as evidence
    const noCounts = check.judge('unsandboxed', { chromiumSandbox: false, parent: { ...PARENT, seccompFilters: null }, procs: [c({ seccompFilters: null })] });
    expect(noCounts.notes.join(' ')).toMatch(/Seccomp_filters/);
  });
  it('refused needs the code and no Chromium process (live or zombie)', () => {
    expect(check.judge('refused', { refusedCode: 'BROWSER_SANDBOX_REFUSED', parent: PARENT, procs: [] }).ok).toBe(true);
    expect(check.judge('refused', { refusedCode: 'BROWSER_SANDBOX_REFUSED', parent: PARENT, procs: [r()] }).ok).toBe(false);
    expect(check.judge('refused', { refusedCode: 'BROWSER_SANDBOX_REFUSED', parent: PARENT, procs: [r({ state: 'Z' })] }).ok).toBe(false);
    expect(check.judge('refused', { refusedCode: null, parent: PARENT, procs: [] }).ok).toBe(false);
  });
  it('G F-4: zombies are SEEN (state from /proc/<pid>/stat) and counted apart from live processes', () => {
    expect(check.parseStat('42 (chrome) Z 1 42 42 0 -1 4194560')).toEqual({ comm: 'chrome', state: 'Z' });
    expect(check.parseStat('43 (headless shell) S 1 43')).toEqual({ comm: 'headless shell', state: 'S' });
    expect(check.leftover([r({ state: 'S' }), r({ state: 'Z' }), r({ state: 'Z' })])).toEqual({ live: 1, zombies: 2 });
  });
  it('the uid_map parser recognises only the identity map; status fields incl. Seccomp_filters', () => {
    expect(check.isIdentityUidMap('         0          0 4294967295\n')).toBe(true);
    expect(check.isIdentityUidMap('         0      10001          1\n')).toBe(false);
    expect(check.statusField('Seccomp:\t2\nSeccomp_filters:\t3\n', 'Seccomp_filters')).toBe('3');
    expect(check.statusField('Seccomp:\t2\n', 'Seccomp')).toBe('2');
  });
});

// CI run 48706017615 @ b01293134 (2026-12-11): "Sandbox ON as uid 10001" failed "no renderer observed" although pid 69
// had Seccomp 2, a filter, NoNewPrivs 1 and its own uid_map. Chromium children rewrite their process title
// (setproctitle), so /proc/<pid>/cmdline is ONE space-joined string: `--type=renderer` sits inside a single argv entry
// and never starts it. Fixed: the type is read from tokens split on NUL OR space. Fixtures: a fake /proc for both shapes.
describe('sandbox-check.js chromiumProcs - the process type from BOTH cmdline shapes (CI 48706017615)', () => {
  const os = require('os');
  const STATUS = 'Name:\tchrome\nSeccomp:\t2\nSeccomp_filters:\t1\nNoNewPrivs:\t1\n';
  const OWN_MAP = '         0      10001          1\n';
  let root: string;
  const proc = (pid: number, comm: string, cmdline: string, uidMap = OWN_MAP) => {
    const d = path.join(root, String(pid));
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'stat'), `${pid} (${comm}) S 1 ${pid} ${pid} 0 -1`);
    fs.writeFileSync(path.join(d, 'cmdline'), cmdline);
    fs.writeFileSync(path.join(d, 'status'), STATUS);
    fs.writeFileSync(path.join(d, 'uid_map'), uidMap);
  };
  const typeOf = (pid: number) => (check.chromiumProcs(root) as Array<{ pid: number; type: string }>).find((p) => p.pid === pid)?.type;
  const BIN = '/ms-playwright/chromium_headless_shell-1161/chrome-linux/headless_shell';

  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'fakeproc-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('NUL-separated argv (no title rewrite): --type=renderer / zygote; no --type = browser', () => {
    proc(101, 'headless_shell', `${BIN}\0--type=renderer\0--lang=en-US\0`);
    proc(102, 'headless_shell', `${BIN}\0--type=zygote\0--no-zygote-sandbox\0`);
    proc(103, 'headless_shell', `${BIN}\0--headless\0--remote-debugging-pipe\0`);
    expect([typeOf(101), typeOf(102), typeOf(103)]).toEqual(['renderer', 'zygote', 'browser']);
  });

  it('a rewritten title (ONE space-joined string, NUL padding) still yields its --type', () => {
    proc(69, 'headless_shell', `${BIN} --type=renderer --lang=en-US --num-raster-threads=2 --enable-main-frame-before-activation\0\0\0`);
    proc(26, 'headless_shell', `${BIN} --type=zygote --no-zygote-sandbox\0`);
    proc(28, 'headless_shell', `${BIN} --type=zygote\0`);
    proc(30, 'headless_shell', `${BIN} --type=gpu-process --use-gl=angle\0`);
    expect([typeOf(69), typeOf(26), typeOf(28), typeOf(30)]).toEqual(['renderer', 'zygote', 'zygote', 'gpu-process']);
  });

  it('end to end: the CI table (rewritten titles) now meets --expect=sandboxed (was "no renderer observed")', () => {
    proc(20, 'headless_shell', `${BIN}\0--headless\0--remote-debugging-pipe\0`, '         0          0 4294967295\n');
    proc(26, 'headless_shell', `${BIN} --type=zygote --no-zygote-sandbox\0`);
    proc(69, 'headless_shell', `${BIN} --type=renderer --lang=en-US\0`);
    const procs = check.chromiumProcs(root);
    const parent = { seccomp: '2', seccompFilters: 0, noNewPrivs: '0' };
    expect(check.judge('sandboxed', { decision: { kind: 'sandboxed' }, chromiumSandbox: true, parent, procs })).toMatchObject({ ok: true });
  });

  it('CONTROL: --type= only counts at the START of a token (a value that merely contains it is not a type)', () => {
    proc(40, 'headless_shell', `${BIN} --js-flags=--type=renderer --headless\0`);
    expect(typeOf(40)).toBe('browser');
  });

  it('CONTROL: a non-Chromium process is never listed, whatever its cmdline says', () => {
    proc(50, 'node', '/usr/local/bin/node /tmp/sc.js --type=renderer\0');
    expect(typeOf(50)).toBeUndefined();
  });
});
