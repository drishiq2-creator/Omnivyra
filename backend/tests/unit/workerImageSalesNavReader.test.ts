/**
 * Agent E task 5 - the Sales Navigator page reader ships in the WORKER image.
 * The Playwright identity check (rpaSessionIdentity) and the reader (salesNavPlaywrightReader) evaluate THE ONE reader
 * (lib/salesnav/*.js) loaded by salesNavReaderScript.loadSalesNavReaderScript; tsconfig.worker.json compiles only the
 * backend TypeScript, so without a COPY the image has no reader and every caller fails closed. Pins:
 *   - Dockerfile.worker copies lib/salesnav into the RUNTIME stage working directory (after the builder output);
 *   - .dockerignore does not exclude it from the build context;
 *   - the copied path is one the loader searches from the image layout (/app/dist/backend/services/rpaWorker), and the
 *     loader finds the reader there (a laid-out copy in a temp dir), with a red control for a layout without the copy.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadSalesNavReaderScript, SALESNAV_READER_FILES, salesNavReaderDirs } from '../../services/rpaWorker/salesNavReaderScript';

const ROOT = path.join(__dirname, '..', '..', '..');
const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile.worker'), 'utf8');
const lines = dockerfile.split(/\r?\n/).map((l) => l.trim());

describe('Dockerfile.worker ships lib/salesnav', () => {
  it('the runtime stage copies lib/salesnav to ./lib/salesnav under WORKDIR /app, after the builder output', () => {
    const copy = lines.indexOf('COPY lib/salesnav ./lib/salesnav');
    expect(copy).toBeGreaterThan(-1);
    const lastFrom = lines.map((l, i) => (/^FROM\s/i.test(l) ? i : -1)).filter((i) => i >= 0).pop()!;
    expect(copy).toBeGreaterThan(lastFrom);                                     // the RUNTIME stage, not the builder
    expect(copy).toBeGreaterThan(lines.indexOf('COPY --from=builder /app/dist ./dist'));
    const workdirs = lines.slice(lastFrom, copy).filter((l) => /^WORKDIR\s/i.test(l));
    expect(workdirs.pop()).toBe('WORKDIR /app');
  });
  it('.dockerignore does not exclude lib/ or lib/salesnav from the build context', () => {
    const ignore = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    expect(ignore.filter((l) => /^\/?lib(\/|$|\*)/.test(l) || l === 'lib/salesnav')).toEqual([]);
  });
  it('the reader files exist in the repo path the COPY names', () => {
    for (const f of SALESNAV_READER_FILES) expect(fs.existsSync(path.join(ROOT, 'lib', 'salesnav', f))).toBe(true);
  });
});

describe('the loader finds the copied reader from the image layout', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-image-'));
  const app = path.join(tmp, 'app');
  const compiledDir = path.join(app, 'dist', 'backend', 'services', 'rpaWorker');      // where the compiled loader lives
  const dirsFrom = (dirname: string, cwd: string) => salesNavReaderDirs(dirname, cwd);
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('red control: an image WITHOUT the COPY has no reader (every caller fails closed)', () => {
    fs.mkdirSync(compiledDir, { recursive: true });
    expect(loadSalesNavReaderScript(dirsFrom(compiledDir, app))).toBeNull();
  });
  it('with ./lib/salesnav copied under /app the loader resolves it (dist/../lib and cwd/lib)', () => {
    fs.mkdirSync(path.join(app, 'lib', 'salesnav'), { recursive: true });
    for (const f of SALESNAV_READER_FILES) fs.copyFileSync(path.join(ROOT, 'lib', 'salesnav', f), path.join(app, 'lib', 'salesnav', f));
    const src = loadSalesNavReaderScript(dirsFrom(compiledDir, app));
    expect(src).toContain('omnivyraSalesNavReader');
    expect(src).toContain('omnivyraProfileUrl');
  });
});
