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
  it('G F-4 control: needs a renderer with the identity map AND (parent NoNewPrivs 0) one with NoNewPrivs != 1', () => {
    const ctl = { chromiumSandbox: false, parent: PARENT };
    expect(check.judge('unsandboxed', { ...ctl, procs: [c()] }).ok).toBe(true);
    expect(check.judge('unsandboxed', { ...ctl, procs: [c({ noNewPrivs: '1' })] }).ok).toBe(false);
    expect(check.judge('unsandboxed', { ...ctl, procs: [c({ uidMapIdentity: false })] }).ok).toBe(false);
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
