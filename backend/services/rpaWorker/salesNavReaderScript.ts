import fs from 'fs';
import path from 'path';

/**
 * The ONE Sales Navigator page reader (lib/salesnav/salesNavPageReader.js + its one dependency profileUrlClass.js),
 * loaded as page-script SOURCE for the Playwright worker. The reader is never re-implemented server-side: the worker
 * evaluates exactly these bytes in the page (the extension vendors the same bytes, pinned by sha256 on both sides -
 * backend/tests/unit/salesNavPageReader.shared.test.ts).
 *
 * The script is EVALUATED over CDP (Runtime.evaluate in an isolated world), not injected as a <script> tag: a page
 * Content-Security-Policy blocks an inline script tag but not a DevTools-protocol evaluation (unverified against the
 * live site).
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
 * Agent E (RESULT-REPORTING.md section 2): the expression is evaluated ONLY in a fresh CDP ISOLATED WORLD
 * (browserSecurity/isolatedPageEval.ts) - the same separation the extension's content script has - never in the
 * page's main world, so page scripts cannot see or tamper with the reader, its globals or its built-ins. (In the
 * main world the "already defined" guard below was bypassable with an accessor property; a fresh world has no page
 * globals, so the guard is now only a harmless check.) Every caller treats null as fail-closed (identity unreadable;
 * page unconfirmed).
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
