import fs from 'fs';
import path from 'path';

/**
 * The ONE Sales Navigator page reader (lib/salesnav/salesNavPageReader.js + its one dependency profileUrlClass.js),
 * loaded as page-script SOURCE for the Playwright worker. The reader is never re-implemented server-side: the worker
 * evaluates exactly these bytes in the page (the extension vendors the same bytes, pinned by sha256 on both sides -
 * backend/tests/unit/salesNavPageReader.shared.test.ts).
 *
 * The script is EVALUATED (page.evaluate over CDP), not injected as a <script> tag: a page Content-Security-Policy
 * blocks an inline script tag but not a DevTools-protocol evaluation (unverified against the live site).
 *
 * PACKAGING: tsconfig.worker.json compiles only the backend TypeScript, so lib/salesnav/*.js reaches the worker image
 * ONLY through `COPY lib/salesnav ./lib/salesnav` in Dockerfile.worker (Agent E, 2026-11-28; pinned by
 * backend/tests/unit/workerImageSalesNavReader.test.ts). In the image (WORKDIR /app, this file compiled to
 * /app/dist/backend/services/rpaWorker) the second and third candidates below resolve /app/lib/salesnav. Without the
 * files this loader answers null and every caller fails closed (identity unreadable / reader missing).
 */

export const SALESNAV_READER_FILES = ['profileUrlClass.js', 'salesNavPageReader.js'] as const;

/**
 * Directories searched, in order: the source tree (tests, local), then the image layout (dist/../lib), then the working
 * directory. `dirname` / `cwd` are parameters only so the image layout can be proven in a test.
 */
export function salesNavReaderDirs(dirname: string = __dirname, cwd: string = process.cwd()): string[] {
  return [
    path.resolve(dirname, '..', '..', '..', 'lib', 'salesnav'),
    path.resolve(dirname, '..', '..', '..', '..', 'lib', 'salesnav'),
    path.resolve(cwd, 'lib', 'salesnav'),
  ];
}

/** The reader's page-script source (both files, dependency first), or null when it is not on disk. */
export function loadSalesNavReaderScript(dirs: string[] = salesNavReaderDirs()): string | null {
  for (const dir of dirs) {
    try {
      const parts = SALESNAV_READER_FILES.map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
      const src = parts.join('\n;\n');
      if (src.includes('omnivyraSalesNavReader') && src.includes('omnivyraProfileUrl')) return src;
    } catch { /* next candidate */ }
  }
  return null;
}

/**
 * A page-script expression that installs the reader, runs `call` (which sees the reader as `R`), and REMOVES the
 * reader's two globals again before returning, so they do not stay on the page.
 *
 * page.evaluate runs in the page's MAIN world, unlike the extension's isolated content script. So if the page already
 * defines either global (a page impersonating the reader), the expression answers null and runs nothing: the reader
 * would otherwise return early and the page's own object would answer. Every caller treats null as fail-closed
 * (identity unreadable; page unconfirmed). LIMIT: the page's own scripts still share that world and could tamper
 * with DOM built-ins. The extension avoids this with its isolated world; this worker path cannot.
 */
export function readerExpression(script: string, call: string): string {
  return '(function () {\n'
    + '  if (globalThis.omnivyraSalesNavReader !== undefined || globalThis.omnivyraProfileUrl !== undefined) return null;\n'
    + `${script}\n;`
    + '  var R = globalThis.omnivyraSalesNavReader;\n'
    + `  try { return R ? (${call}) : null; }\n`
    + '  finally { try { delete globalThis.omnivyraSalesNavReader; delete globalThis.omnivyraProfileUrl; } catch (e) { /* non-configurable: leave */ } }\n'
    + '})()';
}
