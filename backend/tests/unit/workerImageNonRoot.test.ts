/**
 * BROWSER-ROOT-1 stage 2: Dockerfile.worker runs the worker as the non-root user omnivyra (uid/gid 10001), so the
 * launcher turns Chromium's own sandbox ON (browserRuntime/browserSandbox.ts). Hermetic: reads the Dockerfile only.
 * The image itself is proven in Linux CI (browser-runtime-lifecycle.yml job nonroot-sandbox); Docker is never run
 * here. Each pin has a failing control: the same check applied to a copy with one defect.
 */
import fs from 'fs';
import path from 'path';

const REPO = path.resolve(__dirname, '../../..');
const SRC = fs.readFileSync(path.join(REPO, 'Dockerfile.worker'), 'utf8');

/** Logical instructions of the production stage (continuations joined, comments dropped). */
function prodInstructions(src: string): string[] {
  const joined = src.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n').replace(/\\\n/g, ' ');
  const lines = joined.split('\n').map((l) => l.trim().replace(/\s+/g, ' ')).filter(Boolean);
  return lines.slice(lines.findIndex((l) => /^FROM .* AS production$/i.test(l)));
}

/** Every problem with the non-root setup; [] = conformant. */
function nonRootProblems(src: string): string[] {
  const p: string[] = [];
  const ins = prodInstructions(src);
  const idx = (re: RegExp) => ins.findIndex((l) => re.test(l));
  const users = ins.filter((l) => /^USER /.test(l));
  if (users.length !== 1 || users[0] !== 'USER 10001:10001') p.push(`USER must be exactly "USER 10001:10001" once (got ${JSON.stringify(users)})`);
  const user = idx(/^USER /);
  const entry = idx(/^ENTRYPOINT /);
  if (user >= 0 && entry >= 0 && user > entry) p.push('USER after ENTRYPOINT');
  if (user >= 0 && ins.slice(user + 1).some((l) => /^RUN /.test(l))) p.push('a RUN after USER (would run as the worker user / hide a root step)');
  if (idx(/^RUN groupadd --system --gid 10001 omnivyra && useradd --system --uid 10001 --gid omnivyra --home-dir \/home\/omnivyra --create-home/) < 0) {
    p.push('user omnivyra (uid/gid 10001, HOME /home/omnivyra) not created');
  }
  const bp = idx(/^ENV PLAYWRIGHT_BROWSERS_PATH=\/ms-playwright$/);
  const install = idx(/^RUN npx playwright install --with-deps chromium/);
  if (bp < 0) p.push('PLAYWRIGHT_BROWSERS_PATH=/ms-playwright not set as ENV (build AND runtime)');
  if (bp >= 0 && install >= 0 && bp > install) p.push('PLAYWRIGHT_BROWSERS_PATH set AFTER the Chromium install');
  if (install >= 0 && !/chmod -R a\+rX \/ms-playwright/.test(ins[install])) p.push('/ms-playwright not made world-readable');
  if (idx(/^ENV HOME=\/home\/omnivyra$/) < 0) p.push('HOME not set explicitly');
  const writable = ins.find((l) => /mkdir -p \/app\/tmp\/rpa-sessions/.test(l)) ?? '';
  for (const w of ['/app/tmp', '/app/tmp/rpa-sessions', '/app/.worker-bootstrap.log', '/app/.redis-usage-alert.json']) {
    if (!new RegExp(`chown omnivyra:omnivyra [^&]*${w.replace(/[./]/g, (c) => `\\${c}`)}(\\s|$)`).test(writable)) p.push(`${w} not owned by omnivyra`);
  }
  if (ins.some((l) => /chown -R \S+ \/app(\s|$)/.test(l))) p.push('chown -R /app makes the code writable by the worker user');
  if (/--no-sandbox/.test(src)) p.push('--no-sandbox in the image');
  if (/RAILWAY_RUN_UID/.test(ins.join('\n'))) p.push('RAILWAY_RUN_UID set in the image (overrides USER)');
  return p;
}

describe('Dockerfile.worker non-root user (BROWSER-ROOT-1)', () => {
  it('the real Dockerfile is conformant', () => {
    expect(nonRootProblems(SRC)).toEqual([]);
  });

  it('keeps tini as PID 1 and the CMD last, unchanged', () => {
    const ins = prodInstructions(SRC);
    expect(ins).toContain('ENTRYPOINT ["/usr/bin/tini", "--", "docker-entrypoint.sh"]');
    expect(ins[ins.length - 1]).toBe('CMD ["node", "dist/backend/workers/main.js"]');
  });

  it.each([
    ['no USER line (today\'s root image)', (s: string) => s.replace(/^USER 10001:10001\n/m, ''), 'USER must be exactly'],
    ['USER by name', (s: string) => s.replace('USER 10001:10001', 'USER omnivyra'), 'USER must be exactly'],
    ['USER root', (s: string) => s.replace('USER 10001:10001', 'USER 0'), 'USER must be exactly'],
    ['a RUN after USER', (s: string) => s.replace('USER 10001:10001\n', 'USER 10001:10001\nRUN echo x\n'), 'a RUN after USER'],
    ['browsers path unset', (s: string) => s.replace('ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright\n', ''), 'PLAYWRIGHT_BROWSERS_PATH=/ms-playwright not set'],
    ['browsers path only at runtime', (s: string) => s.replace('ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright\n', '').replace('ENV HOME=/home/omnivyra', 'ENV HOME=/home/omnivyra\nENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright'), 'AFTER the Chromium install'],
    ['browsers not world-readable', (s: string) => s.replace('  && chmod -R a+rX /ms-playwright \\\n', ''), 'not made world-readable'],
    ['HOME not explicit', (s: string) => s.replace('ENV HOME=/home/omnivyra\n', ''), 'HOME not set explicitly'],
    ['session dir not owned', (s: string) => s.replace('/app/tmp /app/tmp/rpa-sessions \\', '/app/tmp \\'), '/app/tmp/rpa-sessions not owned'],
    ['whole app chowned', (s: string) => s.replace('USER 10001:10001', 'RUN chown -R omnivyra /app\nUSER 10001:10001'), 'chown -R /app'],
    ['--no-sandbox baked in', (s: string) => s.replace('ENV HOME=/home/omnivyra', 'ENV HOME=/home/omnivyra\nENV CHROMIUM_FLAGS=--no-sandbox'), '--no-sandbox in the image'],
    ['RAILWAY_RUN_UID=0 baked in', (s: string) => s.replace('ENV HOME=/home/omnivyra', 'ENV HOME=/home/omnivyra\nENV RAILWAY_RUN_UID=0'), 'RAILWAY_RUN_UID'],
  ])('FAILING CONTROL: %s is caught', (_name, mutate, needle) => {
    const mutated = mutate(SRC);
    expect(mutated).not.toBe(SRC);
    const problems = nonRootProblems(mutated);
    expect(problems.some((x) => x.includes(needle))).toBe(true);
  });
});
