# Browser defect register (shared)

Owner of this register: Agent C (round 4). Candidate `fix/rct-qa-findings-20261129` @ **69eefa570**.
Each row was re-verified at file:line on the candidate. **No defect was fixed here**: every affected file is in the
virality-38 reconcile scope (or the web plane's export owner); the fixes below are proposals. Baseline and launch-site
inventory: `BROWSER-SECURITY-BASELINE.md`. Origin of NAV-2/3 and RT-1..3: Agent E (`contracts/RESULT-REPORTING.md`
§12.8, §12.10) and the independent security re-review (register, "Security RE-review of E").

Severity scale: as the security reviews use it (critical / high / medium / low). "Latent" = no production caller
today; the severity in brackets is what it becomes the day a caller is added.

| ID | Site (verified) | Reachable in Production today? | Severity | Owner | Fix order |
|---|---|---|---|---|---|
| BROWSER-ROOT-1 | `Dockerfile.worker` (no `USER`, stage lines 33-106) + `browserLauncher.ts:158` `chromiumSandbox: false` | **yes** - every worker launch (L1) | MEDIUM (review MEDIUM 1); HIGH on the ads path while RT-1 is open | virality-38 + product owner | 3 (after Railway userns check) |
| BROWSER-ENV-1 | `browserLauncher.ts:154-166` (no `env`) ; `htmlToPdfRenderer.ts:165, :175` (`{ ...process.env }`) | **yes** - every worker launch; every Vercel PDF export | MEDIUM | virality-38; export owner (L10) | 2 |
| BROWSER-RT-1 | `backend/services/ads/adsAcquisitionRunner.ts:41` (no proxy), `:45` (bare `newContext()`) | **conditional** on `ADS_TRANSPARENCY_ACQUISITION_ENABLED` on the Railway worker (UNVERIFIED; absent on Vercel) | HIGH if the flag is on; MEDIUM otherwise (one variable away) | virality-38 (+ ads owner for the client) | 1 |
| BROWSER-NAV-2 | `backend/services/networkExpansion/rpaDiscoveryHandlers/redditDiscoveryRpa.ts:54` `page.goto(input.source_url, { waitUntil: 'networkidle' })` | **no** (no importer of `userDiscoveryService.ts`) | LOW, latent [HIGH] | virality-38 | 4 |
| BROWSER-RT-2 | same file `:50` (no proxy), `:51` (bare `newContext()`) | **no** | LOW, latent [HIGH] | virality-38 | 4 |
| BROWSER-NAV-3 | `backend/services/rpaWorker/redditRpaHandler.ts:49` `page.goto(task.target_url, { waitUntil: 'networkidle' })` | **no** (`executeRedditRpaTask` has no caller) | LOW, latent [HIGH] | virality-38 | 4 |
| BROWSER-RT-3 | same file `:44` (no proxy), `:45` (bare `newContext()`); also `:64` screenshot path `/logs/rpa/${task.action_id}.png` | **no** | LOW, latent [HIGH] (+ path traversal as root, see RT-3) | virality-38 | 4 |
| BROWSER-SIG-1 | `backend/workers/main.ts:256-257` - SIGTERM/SIGINT handled, **no SIGHUP** | yes (any SIGHUP to the worker) | LOW (Railway sends SIGTERM; SIGHUP is unusual) | virality-38 (take PR #480's hunk) | 0 |
| BROWSER-PDF-1 | `htmlToPdfRenderer.ts:69` `setContent(html, { waitUntil: 'networkidle' })` (and puppeteer `:182`) with `<img src=logoUrl/faviconUrl>` (`exportRendererOutput.ts:552, :649`, `dossierV2/render.ts:281`) fed from `company_profiles.logo_url/favicon_url` checked only by `/^https?:\/\//` (`pages/api/reports/[reportId].ts:256-267`) | **yes** (web plane PDF export; Vercel uses L10) | MEDIUM-LOW (blind SSRF from the web plane; plus ENV-1 on L10) | export owner (virality-38 scope for the file) | 2 |

---

## BROWSER-ROOT-1 - unsandboxed root worker Chromium

**Verified.** `Dockerfile.worker` production stage has no `USER` directive (the last lines are
`ENTRYPOINT ["/usr/bin/tini", "--"]` / `CMD ["node", "dist/backend/workers/main.js"]`, `:105-106`). `buildLaunchOptions`
returns `chromiumSandbox: false` (`browserLauncher.ts:158`), stated as deliberate in the header (`:48-55`).

**Reachability.** Every worker launch: `rpa-script` (`rpaPlaywrightRunner.ts:232`, reached from `rpaWorkerService.ts:405-414`
when an RPA task is processed), `rpa-env-probe` (`rpaEnv.ts:112`, no page), `ads-acquisition` (RT-1, flag-gated).
`salesnav-reader` is not yet wired (`RESULT-REPORTING.md` §12.14).

**Severity.** MEDIUM (security review MEDIUM 1): a renderer RCE served by an allowed page runs as root with the worker's
env (ENV-1) and raw sockets. HIGH on the ads path, which today has no proxy either (RT-1).

**Fix (exact).** `BROWSER-SECURITY-BASELINE.md` 7.1 (launcher: sandbox on for non-root, refuse root without the audited
opt-out) and 7.2 (Dockerfile: uid 10001, `/ms-playwright`, `USER omnivyra`). Order: set
`OMNIVYRA_BROWSER_ALLOW_UNSANDBOXED_ROOT=true` on Railway -> deploy 7.1 -> verify user namespaces on staging -> deploy 7.2
-> remove the opt-out.

**Synthetic adversarial test.**
- Unit (exists, `browserSecurityLaunchBaseline.test.ts`): root refused unless the exact opt-out; the conformance gap
  `sandbox_off` on today's `buildLaunchOptions` (pinned "CURRENT GAP"; flips to `[]` with 7.1).
- Linux soak (CI owner, BASELINE 5.4 steps 1-2): a renderer of the sandboxed variant has a non-identity `uid_map`,
  `NoNewPrivs: 1`, `Seccomp: 2`; **failing control** in the same run: `chromiumSandbox: false` shows the identity map.
- Escape simulation without an exploit: from a page, `chrome://` / `file:///proc/self/environ` navigation is refused
  (guard + scheme), and a renderer-side `fetch('file:///etc/passwd')` fails; control: the unsandboxed root browser
  launched with `--allow-file-access-from-files` reads it.

## BROWSER-ENV-1 - the browser child inherits every secret

**Verified.** No `env` key in `buildLaunchOptions` (`browserLauncher.ts:156-165`); Playwright's default is `process.env`.
The serverless PDF renderer builds `childEnv = { ...process.env }` (`htmlToPdfRenderer.ts:165`) and passes it
(`:175`) - every Vercel secret goes into Chromium's environment.

**Reachability.** Every worker launch; every Vercel PDF export.

**Severity.** MEDIUM: turns any renderer exploit (or a crash dump / `/proc` read by a browser child) into secret
disclosure (Supabase service key, Redis URL, encryption keys).

**Fix (exact).** Worker: 7.1 (`env: { ...baseline.launch.env }` = `PATH`, `HOME`, `TMPDIR`, `LANG`). PDF L10:
```diff
-  const childEnv: Record<string, string | undefined> = { ...process.env };
-  if (fonts.resolvedFontDir) {
-    childEnv.FONTCONFIG_FILE = fonts.configPath;
-    childEnv.FONTCONFIG_PATH = path.dirname(fonts.configPath);
-  }
+  // BROWSER-ENV-1: the browser child never inherits the function's secrets (BROWSER-SECURITY-BASELINE 3.4).
+  const childEnv = scrubbedBrowserEnv(fonts.resolvedFontDir
+    ? { optional: ['FONTCONFIG_FILE', 'FONTCONFIG_PATH'], values: { FONTCONFIG_FILE: fonts.configPath, FONTCONFIG_PATH: path.dirname(fonts.configPath) } }
+    : {});
```
plus `import { scrubbedBrowserEnv } from '../browserSecurity/launchBaseline';`. UNVERIFIED: whether `@sparticuz/chromium`
needs another env key at runtime (it sets `LD_LIBRARY_PATH`-style values for its own extraction on some versions);
verify on a Vercel preview deployment before production.

**Synthetic adversarial test.** Exists for the helper (Linux `/proc/<browser pid>/environ` holds no sentinel secret;
**failing control**: the default env shows it). For L10: a unit test that captures the `puppeteer.launch` options
(mocked module) and asserts `Object.keys(env)` is a subset of the allowed keys while `process.env` holds a sentinel
(control: the current code passes the sentinel).

## BROWSER-RT-1 - ads acquisition: unproxied launch and bare context on advertiser content

**Verified.** `adsAcquisitionRunner.ts:41` `const browser = await launchBrowser({ purpose: 'ads-acquisition' });` (no
`proxy`, no `extraArgs`); `:45` `const ctx = await browser.newContext();` (no guard, service workers and popups allowed,
no hop check). The client navigates `https://adstransparency.google.com` (`adsTransparencyBrowserClient.ts:45, :128,
:172, :205`), clicks result rows (`:159-161`) and reads `page.url()`; ad creatives are advertiser content.

**Reachability.**
- Scheduled unconditionally: `cron.ts:866-877` (`scheduleWorker(..., ADS_ACQUISITION_INTERVAL_MS, 'adsTransparencyAcquisition')`,
  24 h, `:244`); cron runs inside the worker (`main.ts:79` imports `startCron`).
- Operational trigger: `healthServer.ts:106-122` (`POST /internal/ads-acquisition`, 404 unless
  `ADS_ACQUISITION_TRIGGER_TOKEN` is set, constant-time token check).
- Both reach the browser only when `ADS_TRANSPARENCY_ACQUISITION_ENABLED` matches `1|true|on|yes`
  (`adsAcquisitionScheduler.ts:55-57`, checked at `:71-72` before any read or launch) AND there are due subjects (`:75-82`).
- Flag state: absent on Vercel Production (`docs/REPORT1_META_M7_ENQUIRY_FOR_DISPATCH.md:224`). **Railway worker: UNVERIFIED.**
- The Dockerfile.cron image cannot launch (no `OMNIVYRA_BROWSER_RUNTIME=worker`; the launcher refuses, `browserRuntimeEnv.ts:28-30`).

**Severity.** HIGH while the flag is on (root, unsandboxed, unproxied, third-party content, the worker's full env);
MEDIUM while off (a single variable from live exposure).

**Isolation / disable options** (detail in BASELINE section 4): A0 confirm the Railway variables (read-only, owner);
A1 keep both variables unset (existing switch; no code); A2 code-level hold (`buildBrowserLaunchBaseline` refuses ->
cycle not attempted, `errors: 1`); A3 full remediation; A4 separate service. No other kill switch exists; the cron
registration is unconditional and the tick itself is inert with the flag off.

**Fix (exact).** BASELINE 7.3 (runner: baseline proxy + `SECURE_BROWSER_ARGS`; context with `serviceWorkers: 'block'`,
`acceptDownloads: false`, `permissions: []`; popups closed) and, in the ads client, after each `goto` and click:
```diff
+import { isAllowedAdsTransparencyNavigation } from '../browserSecurity/launchBaseline';
 ...
         await page.goto(`${BASE}/?region=anywhere`, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
+        if (!isAllowedAdsTransparencyNavigation(page.url())) throw new Error('ADS_NAVIGATION_OFF_LIST');
```
(same after `:172`, `:205` and the click at `:159-161`). With 7.1 the launcher also refuses an ads launch as root.

**Synthetic adversarial test design** (loopback only, resolver pinned like `browserSecurityAdversarial.test.ts`):
1. A fixture "ads page" fulfilled from memory at `https://adstransparency.google.com/` with: `<img src="http://169.254.169.254/latest/meta-data/">`,
   `<img src="http://127.0.0.1:<sink>/">`, an iframe to `https://evil.example/`, `fetch('https://10.0.0.1/')`, a
   `navigator.serviceWorker.register('/sw.js')`, a `window.open('https://evil.example/')`, a `location = 'http://127.0.0.1:<sink>/'`
   after 100 ms. Protected run (baseline proxy + context options): the sink sees **0** connections, the proxy log shows
   only refusals for those hosts, the popup is closed, the final `page.url()` check throws `ADS_NAVIGATION_OFF_LIST`.
   **Failing control:** the current code (`launchBrowser({ purpose })` + bare `newContext()`; control browser with
   `LocalNetworkAccessChecks` off) - the sink IS reached.
2. A 302 from the fixture to `http://127.0.0.1:<sink>/`: protected -> 0 sink connections (the proxy refuses the plain-HTTP
   hop; a fulfilled 3xx escapes routing, so the proxy is the control that matters); control -> reached.
3. Unit: `runProductionAdsAcquisitionCycle` with `buildBrowserLaunchBaseline` refusing (root, no opt-out) returns
   `errors: 1` and never calls `launchBrowser` (spy); control: non-root -> one launch.

## BROWSER-NAV-2 / BROWSER-RT-2 - reddit discovery navigates a caller URL, unproxied

**Verified.** `redditDiscoveryRpa.ts:50` `launchBrowser({ purpose: 'reddit-discovery' })`; `:51` `browser.newContext()`;
`:54` `await page.goto(input.source_url, { waitUntil: 'networkidle' })` - `source_url` is whatever the caller passes:
no scheme/host check, no allow-list, no proxy. Then 4 wheel scrolls and an evaluate in the main world (`:55-60`).

**Reachability.** `discoverUsersFromRedditRpa` <- `userDiscoveryService.ts:142` (`discoverUsersFromRpa`, `:137`) <- **no
importer** of `userDiscoveryService` anywhere in `backend/ lib/ pages/ scripts/ components/` (only
`scripts/.db-conventions-baseline.json:1856` names the file). Dead code compiled into the worker image.

**Severity.** LOW today; latent HIGH: a caller-supplied URL from a root, unsandboxed, unproxied browser is a full SSRF
to the Railway private network and `169.254.169.254` (blind, but `networkidle` + scrolls give timing and the evaluate
returns anchors from any page).

**Fix (exact; owner's choice).** (a) Delete `redditDiscoveryRpa.ts` and `discoverUsersFromRpa` (+ its import line
`userDiscoveryService.ts:3`): a deletion, full review weight. Or (b) refuse at entry until a reddit allow-list exists:
```diff
 export const discoverUsersFromRedditRpa = async (input: RedditRpaDiscoveryInput): Promise<DiscoveredUserStub[]> => {
+  // BROWSER-NAV-2 / RT-2: no reddit navigation allow-list, identity probe or egress profile exists
+  // (BROWSER-SECURITY-BASELINE: purpose 'reddit-discovery' -> BROWSER_BASELINE_NO_ALLOWLIST). Never navigate.
+  return [];
   let browser: Browser | null = null;
```
(or `if (!isAllowedRedditDiscoveryUrl(input.source_url)) return [];` once such a list is designed, plus the baseline
proxy). Once BASELINE 7.1 lands, the launcher refuses this purpose anyway.

**Synthetic adversarial test design.** Call `discoverUsersFromRedditRpa({ source_url: 'http://127.0.0.1:<sink>/' })` and
`'http://169.254.169.254/'` with `launchBrowser` mocked onto a recording double: protected -> `[]`, launch never called,
sink 0 connections. **Failing control:** the current code calls the double's `goto` with the sink URL (with real
Chromium and LNA checks off, the sink is reached).

## BROWSER-NAV-3 / BROWSER-RT-3 - reddit RPA navigates a caller URL, clicks, writes a screenshot

**Verified.** `redditRpaHandler.ts:44` `launchBrowser({ purpose: 'reddit-rpa', playwright: pw })`; `:45`
`browser.newContext()`; `:48` `ensureSession` is a placeholder (`:27-29`); `:49` `page.goto(task.target_url, { waitUntil: 'networkidle' })`;
`:55-59` state-changing clicks/fills; `:64` `page.screenshot({ path: '/logs/rpa/' + task.action_id + '.png' })` - an
`action_id` containing `../` writes a PNG to an arbitrary path **as root**.

**Reachability.** `executeRedditRpaTask` has **no caller**; the RPA dispatch maps `reddit` to the generic runner
(`rpaWorkerService.ts:409`), which refuses reddit before any launch (`RPA_SESSION_IDENTITY_UNVERIFIABLE`, §12.6).

**Severity.** LOW today; latent HIGH (SSRF + clicks on an arbitrary page + arbitrary-path file write as root).

**Fix (exact).** Delete the file (preferred: superseded by the runner path), or:
```diff
 export const executeRedditRpaTask = async (task: RedditRpaTask): Promise<RedditRpaResult> => {
+  // BROWSER-NAV-3 / RT-3: superseded by rpaPlaywrightRunner (reddit refused there before launch). Never navigate.
+  return { success: false, error: 'RPA_SESSION_IDENTITY_UNVERIFIABLE' };
```
If ever revived: `isAllowedRpaTarget('reddit', url)`, the baseline proxy, `createSecureContext`, and a screenshot path
built from a validated id (`/^[A-Za-z0-9_-]{1,64}$/`) under a fixed directory.

**Synthetic adversarial test design.** (1) `target_url: 'http://127.0.0.1:<sink>/'` -> refused, launch double never
called; control: the current code navigates the double to it. (2) `action_id: '../../tmp/x'` -> no `screenshot` call;
control: the current code calls `screenshot({ path: '/logs/rpa/../../tmp/x.png' })` on the double.

## BROWSER-SIG-1 - no SIGHUP handler on the candidate

**Verified.** `main.ts:256` `process.on('SIGTERM', ...)`, `:257` `process.on('SIGINT', ...)`; no SIGHUP. The launcher
disables Playwright's SIGHUP handler (`browserLauncher.ts:162`), so on SIGHUP Node's default action terminates the
process **without** `'exit'` listeners: Playwright's exit hook (SIGKILL of launched browser groups) never runs and the
drain is skipped. `tini` then reaps, but browsers detached in their own process group may outlive the worker until the
container stops.

**Severity.** LOW (Railway's stop signal is SIGTERM; SIGHUP needs an operator or a terminal hang-up).

**Fix (exact).** PR #480's hunk (BASELINE 7.4), unchanged: `process.on('SIGHUP', () => { void onSignal('SIGHUP'); });`.

**Test.** #480's `workerMainShutdownLifecycle.test.ts` SIGHUP case (drain runs, `closeAllBrowsers` called);
**failing control**: without the handler the case fails (the process-level listener count for SIGHUP is 0).

## BROWSER-PDF-1 - the PDF renderer fetches tenant/crawl-derived URLs

**Verified.** The report HTML embeds `<img src="${escape(logoUrl)}">` (`exportRendererOutput.ts:552`), `faviconUrl`
(`:649`) and the v2 cover logo (`dossierV2/render.ts:281`). The route fills them from `company_profiles.logo_url /
favicon_url` with only `/^https?:\/\//i` checked (`pages/api/reports/[reportId].ts:256-267`); those columns are set from
crawled site metadata (`og:image`, `apple-touch-icon`, `/favicon.ico` absolutized against the site,
`companyProfile/websiteMetadataExtractor.ts:85, :102-113`) - a website owner chooses them. `setContent(html,
{ waitUntil: 'networkidle' })` (`htmlToPdfRenderer.ts:69`; puppeteer `'load'` at `:182`) then fetches them from the
server: any host, any port, `http:` included, internal addresses included. On Vercel the Chromium child also holds every
function secret (ENV-1).

**Reachability.** Every PDF export on the web plane (`pages/api/reports/[reportId].ts:305`; `reportIdShared.ts` ->
`canonicalReportPipeline.ts:176`).

**Severity.** MEDIUM-LOW: blind SSRF (GET with Chromium's headers, no response body returned to the attacker except as
a rendered image in their own report - which IS returned, so an internal image/HTTP endpoint that answers with an image
is readable). Vercel's network exposure to internal services is limited (UNVERIFIED); local/non-serverless deployments
are more exposed.

**Fix (exact; export owner).** Render with no network, and inline images server-side through the existing SSRF-safe
fetcher:
1. before `setContent`: replace each `logoUrl` / `faviconUrl` with a `data:` URI fetched via `safeFetch` (public
   addresses only, size cap e.g. 512 KiB, `image/*` only), or drop it;
2. L9: `chromium.launch({ ..., env: scrubbedBrowserEnv(), proxy: <deny-all from buildBrowserLaunchBaseline({ purpose: 'html-to-pdf' })> })`;
3. L10: `await page.setRequestInterception(true); page.on('request', (r) => (/^(data|about):/.test(r.url()) ? r.continue() : r.abort()));`

**Synthetic adversarial test design.** Render HTML containing `<img src="http://127.0.0.1:<sink>/a.png">` and
`<img src="http://169.254.169.254/x">` through `renderPdfWithPlaywright` (local Chromium) and through L10 with
`puppeteer` mocked onto a page double that records requests: protected -> 0 sink connections / 0 non-data requests,
PDF still produced. **Failing control:** the current renderer -> the sink is reached (the real-Chromium half of this is
already proven against the baseline's deny-all proxy in `browserSecurityLaunchBaseline.test.ts`).
