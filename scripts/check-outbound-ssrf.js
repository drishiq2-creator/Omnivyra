#!/usr/bin/env node
/**
 * HARDEN-005A — outbound-SSRF CI guard.
 *
 * Fails the build when server-side code performs an outbound request with a
 * DYNAMIC URL (a bare variable / member expression) via a raw client instead of
 * the centralized SSRF layer (lib/security/safeFetch).
 *
 * What it flags:
 *   - fetch(<identifier>)                    e.g. fetch(url), fetch(input.sourceUrl)
 *   - axios.get|post|put|patch|delete|request|head(<identifier>)
 *   - http(s).request(<identifier>)
 *   - (STEP 3AH-91, W2F-4) the same through a fetch ALIAS or an injected fetch
 *     implementation: `const doFetch = fetch; doFetch(url)`,
 *     `cfg.fetchImpl(url)`, and a raw fetch injected as another module's fetch
 *     implementation (`{ fetchImpl: fetch }`)
 * where the first argument is a variable (NOT a string/template literal).
 *
 * What it ALLOWS (by design — the rule targets user/DB-controlled URLs):
 *   - Constant URLs: string literals and template literals (fixed host built
 *     from constants/env; interpolation is normally path/params, and flagging
 *     every `${BASE}/x` call would be noise, not signal).
 *   - The centralized wrappers: safeFetch / safeFetchBuffer / assertUrlSafe,
 *     and observedFetch (observability wrapper).
 *   - Trusted SDKs (openai, @supabase, stripe, googleapis, etc.) — they are not
 *     matched because they are not raw fetch/axios calls.
 *   - Files on the ALLOWLIST below (the SSRF layer itself + audited fixed-host
 *     clients) and any line carrying a `// ssrf-ok: <reason>` suppression
 *     comment (on the call line or the line above).
 *
 * Scope: backend/** and pages/api/** (server-side). Client bundles (browser
 * fetch of relative /api paths) are not an SSRF surface and are out of scope.
 *
 * Usage: node scripts/check-outbound-ssrf.js
 * Env:   SSRF_GUARD_STRICT=0 to warn instead of fail (default: fail).
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
// STEP 3AH-91 (F3): lib/** is scanned too (server modules only — see
// isBrowserOnly), because server code imports lib helpers that fetch.
const SCAN_DIRS = ['backend', path.join('pages', 'api'), 'lib'];

// Files/dirs allowed to use raw fetch/axios/undici with any argument shape.
// Each entry is documented: it is the SSRF layer itself, or an audited path
// whose host is a trusted constant that the variable merely carries.
const ALLOWLIST = [
  // The centralized SSRF layer + observability wrapper (they ARE the wrappers).
  'lib/security/safeFetch.ts',
  'lib/security/ssrfGuard.ts',
  'backend/observability/externalObservability.ts',
  // Pre-existing SSRF-guarded dispatcher (undici SafeAgent — blocks private IPs).
  'backend/services/domainCanonicalService.ts',
  'backend/services/domainVerificationService.ts',
].map((p) => p.replace(/\//g, path.sep));

// Known, OPEN findings the scanner now sees (STEP 3AH-91). They are NOT
// "ssrf-ok" — each is a tracked vulnerability owned by a remediation
// workstream. Listing one keeps it visible on every run without failing
// unrelated PRs; the line must keep matching `contains`, and an entry that no
// longer matches prints a WARN asking for its removal (i.e. it was fixed).
// (Empty since STEP 3AH-91 integration: the only entry — propose-frequency-rebalance's
// fetch to the caller-supplied Origin — was fixed by SEC-E, which removed the outbound
// call entirely.)
const KNOWN_OPEN = [];

// Agent E (2026-11-29, RESULT-REPORTING.md 7): browser navigations `.goto(<variable>)` (the `browser-goto` patterns).
// ENFORCED only in the files under the browser security boundary's ownership (Agent E); a hit anywhere else is
// REPORT-ONLY (`node scripts/check-outbound-ssrf.js --browser-nav-report` lists them; the default run prints a count)
// and never changes this guard's verdict - widening enforcement to other owners' files is their decision.
const BROWSER_NAV_ENFORCED = [
  'backend/services/browserSecurity/',
  'backend/services/rpaWorker/salesNavPlaywrightReader.ts',
  'backend/services/rpaWorker/salesNavReaderScript.ts',
  'backend/services/rpaWorker/rpaSessionIdentity.ts',
  'backend/services/rpaWorker/rpaPlaywrightRunner.ts',
];
const browserNavEnforced = (rel) => BROWSER_NAV_ENFORCED.some((p) => (p.endsWith('/') ? rel.startsWith(p) : rel === p));

// Agent E (security review LOW 6): automation browsers must leave only through the egress proxy and only from the
// one secure context. Flagged:
//   browser-launch-no-proxy   a launchBrowser( call whose own argument object has no `proxy:` (purposes on
//                             LAUNCH_PURPOSES_WITHOUT_PROXY never browse the network: the readiness probe launches and
//                             closes; the creator-render soak renders local HTML);
//   browser-context-outside   a .newContext( call outside createSecureContext (browserSecurity/secureBrowserContext.ts).
// Same scope rule as browser-goto: ENFORCED in BROWSER_NAV_ENFORCED, report-only elsewhere (owner decision).
// The runtime half (the launcher refusing an unproxied launch) is the RESULT-REPORTING 13.3 proposal.
const LAUNCH_PURPOSES_WITHOUT_PROXY = ['rpa-env-probe', 'creator-render-soak'];
const SECURE_CONTEXT_FILE = 'backend/services/browserSecurity/secureBrowserContext.ts';

/** The browser-runtime findings of one source (pure; exported for tests). */
function scanBrowserRuntime(src) {
  const out = [];
  const lineOf = (idx) => src.slice(0, idx).split(/\r?\n/).length;
  const isCommentAt = (idx) => {
    const ls = src.lastIndexOf('\n', idx) + 1;
    const t = src.slice(ls, idx).trim();
    return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*');
  };
  const launchRe = /\blaunchBrowser\s*\)?\s*\(/g;
  let m;
  while ((m = launchRe.exec(src)) !== null) {
    if (isCommentAt(m.index)) continue;
    const before = src.slice(Math.max(0, m.index - 20), m.index);
    if (/function\s+$/.test(before) || /typeof\s+$/.test(before)) continue;
    // the call's argument text: up to the matching close paren (bounded)
    let depth = 0; let j = m.index + m[0].length - 1; const end = Math.min(src.length, j + 2000);
    for (; j < end; j++) { const c = src[j]; if (c === '(') depth++; else if (c === ')') { depth--; if (depth === 0) break; } }
    const call = src.slice(m.index, j + 1);
    const purpose = (/purpose\s*:\s*['"`]([^'"`]+)['"`]/.exec(call) || [])[1] || null;
    if (/\bproxy\s*:/.test(call)) continue;
    if (purpose && LAUNCH_PURPOSES_WITHOUT_PROXY.includes(purpose)) continue;
    out.push({ line: lineOf(m.index), call: 'browser-launch-no-proxy', arg: purpose || '?' });
  }
  const ctxRe = /\.\s*newContext\s*\(/g;
  while ((m = ctxRe.exec(src)) !== null) {
    if (isCommentAt(m.index)) continue;
    out.push({ line: lineOf(m.index), call: 'browser-context-outside', arg: 'newContext' });
  }
  return out;
}

// Suppression comment token (with a required reason after the colon).
const SUPPRESS_RE = /\/\/\s*ssrf-ok:/;

// Raw-client call patterns whose FIRST argument is a bare identifier/member
// expression (i.e. a variable), which is the dynamic-URL signature.
const IDENT = '[A-Za-z_$][\\w$]*(?:\\s*[.?!]?\\.\\s*[A-Za-z_$][\\w$]*|\\s*\\[[^\\]]+\\])*';
const PATTERNS = [
  { name: 'fetch', re: new RegExp(`(?<![.\\w])fetch\\s*\\(\\s*(${IDENT})\\s*[,)]`) },
  { name: 'axios', re: new RegExp(`\\baxios\\s*\\.\\s*(?:get|post|put|patch|delete|request|head)\\s*\\(\\s*(${IDENT})\\s*[,)]`) },
  { name: 'http.request', re: new RegExp(`\\bhttps?\\s*\\.\\s*request\\s*\\(\\s*(${IDENT})\\s*[,)]`) },
  // Agent E: a browser navigation (Playwright page / frame .goto) to a dynamic URL. The match starts at the receiver
  // (`page.goto`, `input.page.goto`) so the await / return context check sees the same prefix as for fetch.
  { name: 'browser-goto', re: new RegExp(`(?<![\\w$.])(?:[A-Za-z_$][\\w$]*\\s*\\??\\.\\s*)+goto\\s*\\(\\s*(${IDENT})\\s*[,)]`) },
];

// The same raw clients called with a TEMPLATE LITERAL first argument (the
// match ends just after the opening backtick).
const TEMPLATE_PATTERNS = [
  { name: 'fetch', re: /(?<![.\w])fetch\s*\(\s*`/ },
  { name: 'axios', re: /\baxios\s*\.\s*(?:get|post|put|patch|delete|request|head)\s*\(\s*`/ },
  { name: 'http.request', re: /\bhttps?\s*\.\s*(?:request|get)\s*\(\s*`/ },
  { name: 'browser-goto', re: /(?<![\w$.])(?:[A-Za-z_$][\w$]*\s*\??\.\s*)+goto\s*\(\s*`/ },
];

// STEP 3AH-91 (W2F-4): fetch ALIASES. The same outbound request, under
// another name:
//   - a name bound to the RAW fetch (`const doFetch = fetch`,
//     `const f = cfg.fetchImpl || globalThis.fetch`, `= window.fetch.bind(…)`);
//   - an injected fetch implementation called directly (`cfg.fetchImpl(url)`,
//     `customFetch(url)` — the conventional injection names);
//   - the raw fetch INJECTED as another module's fetch implementation
//     (`{ fetchImpl: fetch }`, `fetchFn: globalThis.fetch`) — flagged at the
//     injection site, because the receiving module cannot know it is raw.
// Values that merely CALL fetch (`const r = await fetch(u)`) are not aliases;
// an alias of the SSRF layer itself (`= safeFetch`) is safe. Generic
// `fetcher`/`fetchFn` parameters are NOT treated as raw (in this codebase they
// are DB page loaders or SSRF-layer fetchers injected by their callers; the
// injection-site rule covers a raw fetch being passed in).
const FETCH_REF = /(?:\b(?:globalThis|window|global|self)\s*\.\s*fetch|(?<![\w$.])fetch|\bundici\s*\.\s*fetch|\bnodeFetch|\bcrossFetch)(?![\w$])(?!\s*\()/;
const INJECTED_FETCH_CALL = '(?:[A-Za-z_$][\\w$]*\\s*\\??\\.\\s*)?(?:fetchImpl|customFetch)';
const RAW_FETCH_INJECTION = /\b(?:fetchImpl|fetchFn|fetcher|customFetch|fetch)\s*:\s*(?:(?:globalThis|window|global|self)\s*\.\s*)?fetch\b(?!\s*\()(?:\s*\.\s*bind\s*\([^)]*\))?\s*[,}\n]/;

// Reviewed alias call sites (line-scoped; each must keep matching, else WARN).
// Not open findings: the request is not server-side with a caller-influenced
// URL. Adding an entry requires security review.
const REVIEWED_ALIAS_CALLS = [
  { file: 'lib/instrumentation/fetchInstrumentation.ts', contains: 'originalFetch(input, init)', reason: 'transparent global-fetch instrumentation wrapper: forwards the ORIGINAL call, whose URL is scanned at its own call site' },
  { file: 'backend/services/threadRuntime/threadRuntimeClientTransport.ts', contains: 'await doFetch(endpoint', reason: 'browser trace transport: doFetch is window.fetch (undefined server-side unless injected) posting to the fixed same-origin /api/threadRuntime/trace endpoint' },
];

/** Names bound to a raw fetch in this source (`const doFetch = fetch`, …). */
function fetchAliases(src) {
  const names = new Set();
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*([^;\n]+)/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const value = m[2];
    if (/^\s*(?:await\s+)?(?:safeFetch|safeFetchBuffer|observedFetch)\b/.test(value)) continue;
    if (FETCH_REF.test(value)) names.add(m[1]);
  }
  names.delete('fetch');
  return names;
}

// Identifiers that are NOT URLs even though they syntactically match (reduce
// false positives): request/response objects, options, etc. are never the URL.
const NON_URL_IDENTS = new Set(['options', 'opts', 'init', 'config', 'params', 'req', 'request', 'res', 'response']);

/**
 * Core detection: return the list of dynamic-URL outbound violations in a
 * single source string. Exported so the CI guard's behavior is unit-testable.
 */
// A trusted base inside `${…}`: an UPPER_SNAKE constant or an env var
// (operator configuration), optionally with a literal fallback.
const TRUSTED_BASE_EXPR = /^\s*(?:[A-Z][A-Z0-9_]*|process\.env\.[A-Z0-9_]+|process\.env\[['"][A-Z0-9_]+['"]\])(?:\s*(?:\|\||\?\?)\s*(?:['"][^'"]*['"]|[A-Z][A-Z0-9_]*|process\.env\.[A-Z0-9_]+))*\s*$/;

/**
 * STEP 3AH-91 (F3): is the HOST of a URL built by this template literal (the
 * text after the opening backtick) fixed? Relative same-origin paths, a
 * literal scheme://host, and a leading `${CONST}` / `${process.env.X}` /
 * `${knownConstVar}` base are fixed; `https://${host}/…` and `${url}/…`
 * are dynamic.
 */
function templateHostIsFixed(tpl, constUrlVars) {
  if (/^\/(?!\/)/.test(tpl) || tpl.startsWith('`')) return true; // same-origin path / empty
  const scheme = tpl.match(/^[a-z][a-z0-9+.-]*:\/\/([^/`?#]*)/i);
  if (scheme) return !scheme[1].includes('${') && scheme[1].length > 0;
  if (tpl.startsWith('${')) {
    let depth = 1; let j = 2;
    while (j < tpl.length && depth > 0) { if (tpl[j] === '{') depth++; else if (tpl[j] === '}') depth--; j++; }
    const expr = tpl.slice(2, j - 1);
    if (TRUSTED_BASE_EXPR.test(expr)) return true;
    // A known fixed-host const, or a same-file zero-arg function returning only constants.
    if (/^\s*[A-Za-z_$][\w$]*(?:\(\s*\))?\s*$/.test(expr) && constUrlVars.has(expr.replace(/\s+/g, ''))) return true;
    return false;
  }
  return true; // literal text without a scheme (e.g. a relative path segment)
}

/** `const x = <value>`: does the value fix the URL's host? (string/template literal with a literal host, or a trusted base). */
function valueFixesHost(value, constUrlVars) {
  const v = value.trim();
  if (/^['"]/.test(v)) {
    const q = v[0];
    const lit = v.slice(1, v.indexOf(q, 1) < 0 ? undefined : v.indexOf(q, 1));
    const m = lit.match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i);
    return Boolean(m && m[1].length > 0);
  }
  if (v.startsWith('`')) {
    const body = v.slice(1);
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(body) || body.startsWith('${')) return templateHostIsFixed(body, constUrlVars);
    return false;
  }
  return false;
}

function scanSource(src) {
  const lines = src.split(/\r?\n/);
  const hasLocalFetch = /\b(?:async\s+)?function\s+fetch\s*\(|(?:const|let|var)\s+fetch\s*=/.test(src);
  const constUrlVars = new Set();
  // Only `const` (a `let` can be reassigned to anything), and only when the
  // value fixes the host: `const u = \`https://${host}/x\`` or
  // `const u = 'https://' + host` does NOT qualify (STEP 3AH-91).
  const assignRe = /\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*([`'"][^\n]*)/g;
  for (let pass = 0; pass < 2; pass++) {
    let am;
    assignRe.lastIndex = 0;
    while ((am = assignRe.exec(src)) !== null) {
      const value = am[2];
      if (/^['"]/.test(value)) {
        // `'https://' + host` — the literal must carry the whole host.
        const q = value[0];
        const close = value.indexOf(q, 1);
        const rest = close < 0 ? '' : value.slice(close + 1).trim();
        if (valueFixesHost(value, constUrlVars) && (!rest.startsWith('+') || /^[a-z][a-z0-9+.-]*:\/\/[^/?#'"]+\//i.test(value.slice(1, close)))) constUrlVars.add(am[1]);
      } else if (valueFixesHost(value, constUrlVars)) {
        constUrlVars.add(am[1]);
      }
    }
  }

  // `function baseUrl() { return live ? PROD_BASE : SANDBOX_BASE; }` — a
  // zero-arg function whose only statement returns trusted constants.
  const fnRe = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(\s*\)\s*(?::\s*string\s*)?\{\s*return\s+([^;{}]+);\s*\}/g;
  let fm;
  while ((fm = fnRe.exec(src)) !== null) {
    const expr = fm[2].trim();
    const tern = expr.match(/^[^?]+\?\s*([^:]+?)\s*:\s*(.+)$/);
    const isConst = (e) => TRUSTED_BASE_EXPR.test(e) || constUrlVars.has(e.trim());
    if (isConst(expr) || (tern && isConst(tern[1]) && isConst(tern[2]))) constUrlVars.add(`${fm[1]}()`);
  }

  // STEP 3AH-91 (W2F-4): calls through a fetch alias or an injected fetch
  // function, with a dynamic first argument (a bare/member identifier,
  // optionally `.trim()`-ed) or a template literal whose host is dynamic.
  const aliasAlt = [...fetchAliases(src)].map((a) => a.replace(/\$/g, '\\$')).concat([INJECTED_FETCH_CALL]).join('|');
  const callPatterns = PATTERNS.concat([{ name: 'fetch-alias', re: new RegExp(`(?<![.\\w$])(?:${aliasAlt})\\s*\\(\\s*(${IDENT})(?:\\s*\\.\\s*(?:trim|toString|valueOf)\\s*\\(\\s*\\))?\\s*[,)]`) }]);
  const templatePatterns = TEMPLATE_PATTERNS.concat([{ name: 'fetch-alias', re: new RegExp(`(?<![.\\w$])(?:${aliasAlt})\\s*\\(\\s*\``) }]);

  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
    if (/\b(safeFetch|safeFetchBuffer|assertUrlSafe|observedFetch)\s*\(/.test(line)) continue;
    if (SUPPRESS_RE.test(line) || (i > 0 && SUPPRESS_RE.test(lines[i - 1]))) continue;
    let flagged = false;
    const inj = RAW_FETCH_INJECTION.exec(line);
    if (inj) {
      const before = line.slice(0, inj.index);
      if ((before.match(/`/g) || []).length % 2 === 0 && !before.includes('//')) {
        out.push({ line: i + 1, call: 'raw-fetch-injection', arg: inj[0].replace(/[,}\n]\s*$/, '').trim() });
        continue;
      }
    }
    for (const { name, re } of callPatterns) {
      if (name === 'fetch' && hasLocalFetch) continue;
      const m = re.exec(line);
      if (!m) continue;
      const before = line.slice(0, m.index);
      const backticks = (before.match(/`/g) || []).length;
      if (backticks % 2 === 1 || before.includes('//')) continue;
      if (!/(?:await|return|=>|[=(,:?]|\|\||&&)\s*$/.test(before)) continue;
      const arg = m[1].trim();
      const head = arg.split(/[.[]/)[0];
      if (NON_URL_IDENTS.has(head)) continue;
      if (constUrlVars.has(head)) continue;
      out.push({ line: i + 1, call: name, arg });
      flagged = true;
      break;
    }
    if (flagged) continue;
    // STEP 3AH-91 (F3): a template literal whose HOST is dynamic
    // (`https://${host}/x`, `${baseUrl}/x`) is the same dynamic-URL signature.
    for (const { name, re } of templatePatterns) {
      if (name === 'fetch' && hasLocalFetch) continue;
      const m = re.exec(line);
      if (!m) continue;
      const before = line.slice(0, m.index);
      const backticks = (before.match(/`/g) || []).length;
      if (backticks % 2 === 1 || before.includes('//')) continue;
      if (!/(?:await|return|=>|[=(,:?]|\|\||&&)\s*$/.test(before)) continue;
      const tpl = line.slice(m.index + m[0].length);
      if (templateHostIsFixed(tpl, constUrlVars)) continue;
      out.push({ line: i + 1, call: name, arg: '`' + tpl.split('`')[0].slice(0, 60) + '`' });
      break;
    }
  }
  return out;
}

function walk(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name === 'tests' || e.name === '__tests__') continue;
      walk(full, out);
    } else if (/\.(ts|tsx|js)$/.test(e.name) && !/\.(test|spec)\.[tj]sx?$/.test(e.name) && !/\.d\.ts$/.test(e.name)) {
      out.push(full);
    }
  }
}

/**
 * lib/** also holds browser-only modules that fetch same-origin /api paths
 * (not an SSRF surface: the browser, not our server, issues the request).
 * A lib module is browser-only when it declares 'use client', lives under
 * lib/client/ or lib/hooks/, or imports a browser-only dependency (react,
 * next/router, next/navigation, the browser Supabase client). Everything
 * else in lib/** is treated as server-reachable and scanned.
 */
function isBrowserOnly(rel, src) {
  const r = rel.split(path.sep).join('/');
  if (!r.startsWith('lib/')) return false;
  if (/^lib\/(client|hooks)\//.test(r)) return true;
  if (/^\s*['"]use client['"]/m.test(src)) return true;
  return /from\s+['"](?:react|react-dom|next\/router|next\/navigation|[^'"]*supabaseBrowser)['"]/.test(src);
}

function isAllowlisted(file) {
  const rel = path.relative(ROOT, file);
  return ALLOWLIST.some((a) => rel === a);
}

function main() {
  const files = [];
  for (const d of SCAN_DIRS) walk(path.join(ROOT, d), files);
  // Agent E: a failing control can add ONE out-of-tree file scanned AS IF it were at a repo path
  // (SSRF_GUARD_EXTRA_FILE=<absolute file>::<repo-relative path>) - never a file planted in the working tree,
  // which would race any concurrent run of this guard.
  const asRel = new Map();
  const extra = String(process.env.SSRF_GUARD_EXTRA_FILE || '');
  if (extra.includes('::')) {
    const [abs, rel] = extra.split('::');
    if (abs && rel && fs.existsSync(abs)) { files.push(abs); asRel.set(abs, rel.split('\\').join('/')); }
  }
  const relOf = (file) => asRel.get(file) || path.relative(ROOT, file).split(path.sep).join('/');

  const violations = [];
  const knownHits = [];
  const browserNavReport = [];
  const browserRuntimeReport = [];
  let browserOnly = 0;
  for (const file of files) {
    if (isAllowlisted(file)) continue;
    const src = fs.readFileSync(file, 'utf8');
    if (isBrowserOnly(relOf(file).split('/').join(path.sep), src)) { browserOnly++; continue; }
    const lines = src.split(/\r?\n/);
    for (const v of scanSource(src)) {
      const rel = relOf(file);
      const text = (lines[v.line - 1] || '').trim();
      if (v.call === 'browser-goto' && !browserNavEnforced(rel)) { browserNavReport.push({ rel, line: v.line, arg: v.arg }); continue; }
      const known = KNOWN_OPEN.find((k) => k.file === rel && text.includes(k.contains));
      if (known) { known.hit = true; knownHits.push({ rel, line: v.line, known }); continue; }
      const reviewed = v.call === 'fetch-alias' && REVIEWED_ALIAS_CALLS.find((k) => k.file === rel && text.includes(k.contains));
      if (reviewed) { reviewed.hit = true; continue; }
      violations.push({ file: relOf(file), line: v.line, call: v.call, arg: v.arg, text: text.slice(0, 140) });
    }
    {
      const rel = relOf(file);
      for (const v of scanBrowserRuntime(src)) {
        if (v.call === 'browser-context-outside' && rel === SECURE_CONTEXT_FILE) continue;
        const text = (lines[v.line - 1] || '').trim();
        if (SUPPRESS_RE.test(text) || (v.line > 1 && SUPPRESS_RE.test(lines[v.line - 2] || ''))) continue;
        if (!browserNavEnforced(rel)) { browserRuntimeReport.push({ rel, line: v.line, call: v.call, arg: v.arg }); continue; }
        violations.push({ file: relOf(file), line: v.line, call: v.call, arg: v.arg, text: text.slice(0, 140) });
      }
    }
  }

  const strict = String(process.env.SSRF_GUARD_STRICT ?? '1') !== '0';
  console.log('── outbound SSRF guard ──');
  console.log(`scanned: ${files.length - browserOnly} server files (backend/**, pages/api/**, lib/**); ${browserOnly} browser-only lib module(s) skipped`);
  for (const h of knownHits) console.log(`KNOWN OPEN (tracked, not a pass): ${h.rel}:${h.line} — ${h.known.finding}`);
  for (const k of KNOWN_OPEN.filter((x) => !x.hit)) console.log(`WARN: known-open entry no longer matches (fixed?) — remove it: ${k.file} (${k.finding})`);
  const reviewedHits = REVIEWED_ALIAS_CALLS.filter((x) => x.hit).length;
  for (const k of REVIEWED_ALIAS_CALLS.filter((x) => !x.hit)) console.log(`WARN: reviewed alias call no longer matches — remove it: ${k.file} (${k.contains})`);
  console.log(`fetch aliases (W2F-4): alias / injected-fetch calls checked; ${reviewedHits} reviewed alias call site(s)`);
  console.log(`browser navigations (Agent E): .goto(<variable>) enforced in ${BROWSER_NAV_ENFORCED.length} browser-security path(s); ${browserNavReport.length} report-only site(s) elsewhere (--browser-nav-report lists them)`);
  console.log(`browser runtime (Agent E): launchBrowser without proxy / newContext outside createSecureContext enforced in the same paths; ${browserRuntimeReport.length} report-only site(s) elsewhere`);
  if (process.argv.includes('--browser-nav-report')) {
    for (const r of browserNavReport) console.log(`BROWSER-NAV REPORT-ONLY: ${r.rel}:${r.line} [goto(${r.arg})]`);
    for (const r of browserRuntimeReport) console.log(`BROWSER-RUNTIME REPORT-ONLY: ${r.rel}:${r.line} [${r.call}(${r.arg})]`);
  }
  if (violations.length === 0) {
    console.log(`RESULT: PASS — no raw dynamic-URL outbound calls outside the SSRF layer${knownHits.length ? ` (${knownHits.length} known open finding(s) tracked above)` : ''}.`);
    process.exit(0);
  }

  console.log(`\nFound ${violations.length} raw dynamic-URL outbound call(s) that bypass lib/security/safeFetch:\n`);
  for (const v of violations) {
    console.log(`  ${v.file}:${v.line}  [${v.call}(${v.arg})]`);
    console.log(`      ${v.text}`);
  }
  console.log('\nFix: route the URL through safeFetch/safeFetchBuffer (or assertUrlSafe');
  console.log('for axios/SDK paths that must keep their mechanics). If the URL is a');
  console.log('proven trusted constant carried by a variable, add a `// ssrf-ok: <reason>`');
  console.log('comment on the call line (or the line above) explaining why.');

  if (strict) {
    console.log(`\nRESULT: FAIL (${violations.length} violation(s)). Set SSRF_GUARD_STRICT=0 to warn only.`);
    process.exit(1);
  }
  console.log(`\nRESULT: WARN (${violations.length} violation(s)) — SSRF_GUARD_STRICT=0.`);
  process.exit(0);
}

// Export the detection core for unit tests; run as CLI when invoked directly.
module.exports = { scanSource, templateHostIsFixed, isBrowserOnly, fetchAliases, REVIEWED_ALIAS_CALLS, browserNavEnforced, BROWSER_NAV_ENFORCED, scanBrowserRuntime, LAUNCH_PURPOSES_WITHOUT_PROXY };
if (require.main === module) main();
