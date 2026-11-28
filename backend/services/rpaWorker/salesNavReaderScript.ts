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
 * PACKAGING GAP (reported, not fixed here): Dockerfile.worker copies only dist/ and templates/ into the production
 * image, and tsconfig.worker.json compiles only the backend TypeScript - lib/salesnav/*.js is NOT in the worker image. In the
 * image this loader therefore answers null and every caller fails closed (identity unreadable / reader missing)
 * until the image copies lib/salesnav (one COPY line in Dockerfile.worker, owned by another session).
 */

export const SALESNAV_READER_FILES = ['profileUrlClass.js', 'salesNavPageReader.js'] as const;

/** Directories searched, in order: the source tree (tests, local), then the image working directory. */
export function salesNavReaderDirs(): string[] {
  return [
    path.resolve(__dirname, '..', '..', '..', 'lib', 'salesnav'),
    path.resolve(__dirname, '..', '..', '..', '..', 'lib', 'salesnav'),
    path.resolve(process.cwd(), 'lib', 'salesnav'),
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
