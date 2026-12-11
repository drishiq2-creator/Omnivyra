# Browser security baseline (all browser launch paths)

Owner: Agent C (round 4, browser sandbox and infrastructure security), Runtime Control Tower programme.
Candidate: `fix/rct-qa-findings-20261129` @ **69eefa570** (worktree `C:/tmp/wsC3`, branch `wsC3/browser-sandbox-20261129`).
Status: DESIGN + reusable helper. Only `backend/services/browserSecurity/launchBaseline.ts` and its test are code.
**No launch site was changed.** Every launch site, `browserLauncher.ts`, `Dockerfile.worker`, `backend/workers/main.ts`
and `railway.json` are in the virality-38 reconcile scope; section 7 holds the proposed diffs for their owner.
Companion files: `BROWSER-DEFECT-REGISTER.md` (defects), `contracts/RESULT-REPORTING.md` §1, §12, §13 (Agent E's
in-browser boundary and the original sandbox proposal, which this baseline extends and does not replace).

Every claim is cited `file:line` at 69eefa570. **UNVERIFIED** marks a fact only the owner or a live dashboard can settle.

---

## 0. Summary

| # | Requirement | Today at 69eefa570 | Gap |
|---|---|---|---|
| B1 | Non-root execution | `Dockerfile.worker` has no `USER` (production stage, lines 33-106) -> worker and every Chromium run as **root** | all worker launches |
| B2 | Chromium's own sandbox ON | `browserLauncher.ts:158` `chromiumSandbox: false` for every worker launch; `htmlToPdfRenderer.ts:47, :172` pass `--no-sandbox` | all launches |
| B3 | Restricted privileges (no-new-privileges, dropped caps, default seccomp) | nothing configured in the repo; Railway's container runtime settings UNVERIFIED | owner / dashboard |
| B4 | Scrubbed child env (`PATH`, `HOME`, `TMPDIR`, `LANG` only) | `buildLaunchOptions` sets no `env` (`browserLauncher.ts:154-166`), so Playwright passes **all of `process.env`** (service key, Redis URL, encryption keys); the serverless PDF path copies `{ ...process.env }` on purpose (`htmlToPdfRenderer.ts:165, :175`) | all launches |
| B5 | Mandatory egress policy | only `rpa-script` (`rpaPlaywrightRunner.ts:232`) and `salesnav-reader` (`salesNavReaderSession.ts:88`) pass a proxy; ads / reddit / probe / soak / PDF launch with direct network | ads (live when flagged), reddit (dead code), PDF (live on web) |
| B6 | Internal network + metadata protection | the egress proxy refuses blocked addresses (`egressProxy.ts:21-30` + `lib/security/ssrfGuard.isBlockedIp`) - but only where the proxy is used | same as B5 |
| B7 | Redirect / frame validation | Agent E's `createSecureContext` + `navigationVerdict` (`secureBrowserContext.ts:138, :156, :275`) for LinkedIn paths only; ads / reddit use a bare `newContext()` | ads, reddit |
| B8 | Process cleanup | registry + force-kill (`browserLauncher.ts:138, :245-256, :304-324`), `tini` PID 1 (`Dockerfile.worker:76-78, :105`), drain calls `closeAllBrowsers` (`main.ts:224`) and `forceKillAllBrowsersSync` (`main.ts:194`) | PDF path (web) has its own close only |
| B9 | Resource limits | per-call timeouts exist; container memory/CPU/pids limits are Railway plan settings (UNVERIFIED); `railway.json` sets none | owner / dashboard |
| B10 | Tenant isolation (one context per tenant/run) | runner + reader: one secure context per task/drive; ads: one fresh context per page, no session; reddit: one context, no session | none on live paths |
| B11 | Signal ownership + shutdown | the launcher forces `handleSIGINT/SIGTERM/SIGHUP: false` (`browserLauncher.ts:160-162`); **`main.ts:256-257` handle SIGTERM and SIGINT but not SIGHUP** (PR #480 adds it) | SIGHUP |

The reusable helper (section 6) turns B1/B2/B4/B5/B11 into one fail-closed decision any launch site can adopt, and a
pure conformance check each owner's test can pin to `[]`.

---

## 1. Threat model (shared by every path)

The browser renders content we do not fully control: LinkedIn pages and their third-party scripts (Sales Navigator,
RPA), Google Ads Transparency pages that embed **advertiser-controlled creatives** (ads acquisition), reddit pages
(dead code today), and report HTML that embeds **crawl-derived image URLs** (PDF export, see D-PDF-1). A renderer
exploit (native code execution in a Chromium renderer) is the threat this baseline adds to Agent E's script- and
navigation-level boundary (`RESULT-REPORTING.md` §1, "Explicit limit"). Today such an exploit runs as root, with the
worker's full environment, raw sockets and the Railway private network. The baseline's goal: after the exploit, the
attacker holds an unprivileged, sandboxed renderer with no secrets in its environment and only the egress proxy as a
way out. A second bug (sandbox escape) is still a residual risk (section 8).

---

## 2. Launch-site inventory (every `chromium.launch` / `launchPersistentContext` / `launchBrowser(` / `puppeteer.launch`)

Found with `git grep` over the whole tree and pinned by `browserSecurityLaunchBaseline.test.ts` ("launch-site
inventory"): a new purpose or a new direct launch fails that test until this table and `BROWSER_LAUNCH_PROFILES` are
updated.

### 2.1 Product code

| # | Site | Purpose / owner | Reachable in Production? | Proxy | Sandbox | Env scrub | Signal ownership | Exact gap |
|---|---|---|---|---|---|---|---|---|
| L1 | `backend/services/browserRuntime/browserLauncher.ts:198` `chromium.launch(buildLaunchOptions(id, opts))` | the ONE worker launcher; virality-38 | yes (every worker launch below goes through it) | passes `opts.proxy` if given (`:164`), never requires it | **off** (`:158`) | **none** (no `env` key -> Playwright inherits `process.env`) | yes: `:160-162` all false; not spelled `withWorkerSignalOwnership(` so #480's scan flags it on rebase (2.3) | B2, B4, B5 (no runtime refusal of an unproxied launch), no root refusal |
| L2 | `backend/services/browserSecurity/salesNavReaderSession.ts:88` `(deps?.launch ?? launchBrowser)({ purpose: 'salesnav-reader', proxy, extraArgs })` | Sales Navigator reader; Agent E | **no** - not yet called by worker dispatch (`RESULT-REPORTING.md` §12.14) | yes (allow-list proxy, `secureLaunchOptions('salesnav_read')`) | off (via L1) | none (via L1) | via L1 | B2, B4 (inherited from L1) |
| L2b | `backend/services/browserSecurity/remoteLoginSession.ts` `(deps?.launch ?? launchBrowser)({ purpose: 'salesnav-login', proxy, extraArgs })` | Sales Navigator server-browser SIGN-IN (C5) | **no** - only through the worker WebSocket, mounted only when `SALESNAV_REMOTE_LOGIN_WS_ENABLED` is exactly `true` (default off) | yes (allow-list proxy, `secureLaunchOptions('linkedin_login')`; challenge hosts UNVERIFIED) | off (via L1) | none (via L1) | via L1 | B2, B4 (inherited from L1) |
| L3 | `backend/services/rpaWorker/rpaPlaywrightRunner.ts:232` `launchBrowser({ purpose: 'rpa-script', proxy, extraArgs })` | generic RPA runner; virality-38 (E's edits listed) | yes when an RPA task is queued (`rpaWorkerService.ts:405-414` dispatch; only `linkedin` passes identity, every other platform refused before launch, §12.6) | yes | off (via L1) | none (via L1) | via L1 | B2, B4 |
| L4 | `backend/services/ads/adsAcquisitionRunner.ts:41` `launchBrowser({ purpose: 'ads-acquisition' })` then `:45` `browser.newContext()` | PO-3 ads acquisition; virality-38 | **conditional**: cron `backend/scheduler/cron.ts:866-877` (daily) and `backend/workers/healthServer.ts:106-122` (token-gated POST), both behind `ADS_TRANSPARENCY_ACQUISITION_ENABLED` (`adsAcquisitionScheduler.ts:55-57, :71-72`). Absent on Vercel per `docs/REPORT1_META_M7_ENQUIRY_FOR_DISPATCH.md:224`; **Railway value UNVERIFIED** | **no** | off | none | via L1 | B2, B4, B5, B6, B7 (BROWSER-RT-1) |
| L5 | `backend/services/networkExpansion/rpaDiscoveryHandlers/redditDiscoveryRpa.ts:50` `launchBrowser({ purpose: 'reddit-discovery' })`, `:51` `newContext()`, `:54` `goto(input.source_url)` | reddit discovery; virality-38 | **no**: `discoverUsersFromRedditRpa` is called only by `userDiscoveryService.ts:142` (`discoverUsersFromRpa`, `:137`), which has **no importer** anywhere in `backend/ lib/ pages/ scripts/ components/` | no | off | none | via L1 | B5-B7 + caller URL (BROWSER-NAV-2, RT-2); latent |
| L6 | `backend/services/rpaWorker/redditRpaHandler.ts:44` `launchBrowser({ purpose: 'reddit-rpa', playwright })`, `:45` `newContext()`, `:49` `goto(task.target_url)` | reddit RPA; virality-38 | **no**: `executeRedditRpaTask` has **no caller**; the RPA dispatch maps `reddit` to the runner (`rpaWorkerService.ts:409`), which refuses reddit before launch | no | off | none | via L1 | B5-B7 + caller URL + writes a screenshot to `/logs/rpa/<action_id>.png` (`:64`) (BROWSER-NAV-3, RT-3); latent |
| L7 | `backend/services/rpaWorker/rpaEnv.ts:112` `launchBrowser({ purpose: 'rpa-env-probe', playwright })` | readiness probe; virality-38 | yes (launch + close, no page) | no (no page is opened) | off | none | via L1 | B2, B4; a deny-all proxy is the baseline for "no network" |
| L8 | `backend/services/creatorRenderDurableQueue.ts:209` `launchBrowser({ purpose: 'creator-render-soak' })`, `about:blank` | soak only; virality-38 | **no** unless `WORKER_SOAK_MODE === '1'` AND `job.data.__soak === true` (`:227`) | no | off | none | via L1 | B2, B4; deny-all proxy |
| L9 | `backend/services/export/htmlToPdfRenderer.ts:52` and `:58` `chromium.launch({ headless, args: [..., '--no-sandbox'] })` | report PDF, local / non-serverless; virality-38 | **web plane only** (`pages/api/reports/[reportId].ts:305`, `backend/apiHandlers/reports/reportIdShared.ts:19` via `canonicalReportPipeline.ts:176`); never the worker (L1 gate refuses there; #480 proves it unreachable from worker entries) | no | **off** (`--no-sandbox`, `:47`) | none | Playwright defaults (exempt in #480, web-only) | B2, B4, B5: `setContent(html, networkidle)` (`:69`) fetches remote `<img>` URLs from crawl-derived logo/favicon (D-PDF-1) |
| L10 | `backend/services/export/htmlToPdfRenderer.ts:171` `puppeteer.launch({ args: [..., '--no-sandbox'], env: childEnv })` | report PDF on Vercel (`@sparticuz/chromium`) | **yes** (Vercel production PDF export) | no | off | **explicit full copy** `{ ...process.env }` (`:165`) | Puppeteer defaults (exempt in #480, serverless) | B4 (every Vercel secret handed to Chromium), B5 (D-PDF-1); sandbox on Lambda/Vercel is not available (stated limit) |

Not product: `package.json:171` (`rpa:check` one-liner), `scripts/perf/journey.ts:125`, `scripts/prewarm-dev.js:33`,
`scripts/runtime-report.js:19` (`launchPersistentContext`), `scripts/validate-super-admin-analytics-e2e.ts:12`,
`scripts/browser-runtime/lifecycle-soak.js:214, :219` (soak harness, `DEAD_PROXY` at `:58`). Developer/CI tools: never
in the worker image's CMD path; out of the baseline except that the soak harness is where the sandbox variant is measured (5.4).

### 2.2 Tests (synthetic; never shipped)

| Site | What | Network |
|---|---|---|
| `backend/tests/unit/browserSecurityAdversarial.test.ts:115, :116, :315` | E's adversarial plan: secure, control and permissive browsers | loopback only, resolver pinned |
| `backend/tests/unit/qaGMaliciousPageChromium.test.ts:60` | G's malicious-page QA | `--host-resolver-rules=MAP * ~NOTFOUND` |
| `backend/tests/unit/salesNavPlaywrightSynthetic.test.ts:269` | synthetic reader | fixtures |
| `backend/tests/unit/browserLauncher.test.ts:100-279` | fake `chromium.launch` doubles | none |
| `backend/tests/unit/rpaSessionIdentity.test.ts:36`, `rpaSessionStoreReview2.test.ts:86`, `rpaTenantSessionStore.test.ts:109` | `launchBrowser` mocked onto a double | none |
| `backend/tests/unit/browserSecurityLaunchBaselineChromium.test.ts` (new; split from `browserSecurityLaunchBaseline.test.ts` in 3a7d3da8b) | `PW.chromium.launch` with the baseline values, and a control without proxy | loopback only |
| `tests/auth/authTestHarness.ts:172` | auth E2E harness (outside `backend/`) | test env |

### 2.3 Reconciliation with PR #480 (GI-NEW-1, `fix/gi-new1-playwright-sigterm-20261128` @ 771ac1055)

PR #480 is **not** an ancestor of 69eefa570. It was written against main `d9d047ae8`, where every site called
`chromium.launch(...)` directly; it wraps each in `withWorkerSignalOwnership(...)` (`backend/services/playwrightLaunchOptions.ts`)
and adds `process.on('SIGHUP', ...)` to `main.ts`. Its scan (`backend/tests/unit/playwrightSignalOwnership.test.ts`)
keys on `(chromium|firefox|webkit|puppeteer).launch(` and requires the argument to start with `withWorkerSignalOwnership(`.

On the candidate, the six worker sites go through `launchBrowser(`, so #480's scan sees only L1, L9 (x2) and L10:

| #480 assertion | On a rebase onto 69eefa570 | Required change (virality-38) |
|---|---|---|
| no unwrapped launch | **FAILS at `browserLauncher.ts:198`** (signals are false via `buildLaunchOptions`, but not spelled the wrapped way) | `chromium.launch(withWorkerSignalOwnership(buildLaunchOptions(id, opts)))` (7.1) |
| `sites.length >= 9` | **FAILS** (4 sites) | count `launchBrowser(` sites too, or lower the floor to 4 and add the `launchBrowser(` inventory of 2.1 |
| `sites.some(file === rpaPlaywrightRunner.ts)` | **FAILS** (the runner calls `launchBrowser(`) | assert the runner calls `launchBrowser(` (and every `launchBrowser(` purpose resolves through L1) |
| exemptions only in htmlToPdfRenderer (2 + 1) | passes (unchanged file) | none |
| SIGHUP handler in `main.ts` | **missing on the candidate** (`main.ts:256-257`) | take #480's `main.ts` hunk unchanged (7.4) |
| `withWorkerSignalOwnership` at the 6 old sites | conflicts (those lines are now `launchBrowser(`) | drop those hunks; L1 owns the flags for all of them |
| `salesNavReaderSession.ts` (G's rebase note, register line 182) | not seen by #480's regex (`(deps?.launch ?? launchBrowser)(`) | it reaches Chromium only through L1 (`launchBrowser` default) or a test double; record that in #480's scan as "covered by L1" |

`BASELINE_SIGNAL_OWNERSHIP` in `launchBaseline.ts` has exactly #480's three values, so adopting either never disagrees.

---

## 3. The baseline, requirement by requirement

### 3.1 Non-root execution (B1)
- The worker image runs as a dedicated uid (`omnivyra`, 10001), never root. Proposal: `RESULT-REPORTING.md` §13.1
  (Dockerfile diff), restated in 7.2 with the Playwright cache move (`PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`,
  readable by that uid) and `chown -R omnivyra /app`.
- The launch refuses as root (`browserSandboxDecision` -> `BROWSER_BASELINE_UNSANDBOXED_ROOT`), unless the audited
  opt-out `OMNIVYRA_BROWSER_ALLOW_UNSANDBOXED_ROOT` is exactly `true`. This is the switch that lets the code land before
  the image changes; it must be set in Railway **before** the code deploys, and removed once the image is non-root.
- `process.getuid` absent (Windows dev) means no root conflict: sandbox on.

### 3.2 Chromium sandbox (B2)
- `chromiumSandbox: true` whenever the process is not root; never `--no-sandbox` in `args`.
- Chromium's Linux sandbox needs **unprivileged user namespaces** (`clone(CLONE_NEWUSER)`) or the setuid helper
  (`chrome-sandbox`, root-owned, mode 4755; Playwright's headless shell does not ship it). **Whether Railway's runtime
  allows unprivileged user namespaces is UNVERIFIED** - an owner / dashboard check (7.6 step 1). If it does not,
  Chromium fails to start ("No usable sandbox!"), which fails closed (the launch errors; nothing navigates).
- What Railway must allow: `unshare -U true` exits 0 inside the deployed image as uid 10001. Nothing else (no
  `CAP_SYS_ADMIN`, no privileged mode).
- Serverless (L10, Vercel/Lambda): the platform gives no user namespaces; `@sparticuz/chromium` requires `--no-sandbox`.
  Stated limit; the compensating controls there are B4 and B5.

### 3.3 Restricted privileges (B3)
- `no-new-privileges`: Chromium's sandbox sets `PR_SET_NO_NEW_PRIVS` on its own sandboxed processes (verified in the
  soak by `/proc/<renderer>/status` `NoNewPrivs: 1`, 5.4). The container-level flag is a runtime setting (Docker
  `--security-opt no-new-privileges`); on Railway it is **UNVERIFIED** whether it is set or settable.
- Dropped capabilities: a non-root uid has an empty effective capability set; nothing in the image needs a capability.
  Container-level `--cap-drop=ALL` is a runtime setting (UNVERIFIED on Railway).
- seccomp: the container runtime's **default** profile, plus Chromium's own seccomp-bpf in the sandbox
  (`Seccomp: 2` in `/proc/<renderer>/status`). `seccomp=unconfined` is **never** shipped; it is allowed only in a local
  measurement run, never in CI artefacts or Railway.

### 3.4 Scrubbed child environment (B4)
- The browser child gets `PATH`, `HOME`, `TMPDIR`, `LANG` only, via Playwright's `env` launch option
  (`scrubbedBrowserEnv`). Optional, by name only: `FONTCONFIG_FILE`, `FONTCONFIG_PATH` (the PDF renderer's fonts).
  Any key matching a secret pattern is dropped even if listed. `LD_PRELOAD` and `NODE_OPTIONS` never pass.
- On Windows dev only, the OS start-up keys (`SYSTEMROOT`, `TEMP`, ...) are added; never on Linux.
- Why it matters even with B1/B2: a renderer exploit reads its own process's env first. It does not stop a sandbox
  escape from reading `/proc/<worker pid>/environ` (same uid; section 8).

### 3.5 Mandatory network policy (B5) - which paths need which
Every launch gets a proxy. The class decides which:

| Class | Paths | Why (evidence) | Proxy |
|---|---|---|---|
| `third_party_content` | `salesnav-reader`, `rpa-script` (LinkedIn), `ads-acquisition` (Ads Transparency), `reddit-*` | they navigate provider pages whose scripts, iframes and redirects we do not control; ads pages embed advertiser creatives (`adsTransparencyBrowserClient.ts:45, :128, :172, :205`) | allow-list CONNECT proxy (`egressProxy.ts`), host list per purpose; reddit has **no** list -> refused (`BROWSER_BASELINE_NO_ALLOWLIST`) |
| `local_content` | `html-to-pdf` | `setContent(html, { waitUntil: 'networkidle' })` (`htmlToPdfRenderer.ts:69`) loads every resource the HTML names; the report HTML embeds `<img src=logoUrl>` / `faviconUrl` (`exportRendererOutput.ts:552, :649`, `dossierV2/render.ts:281`), and those URLs come from crawled websites (`companyProfile/websiteMetadataExtractor.ts:113`) - **so it is NOT internal-only today** (D-PDF-1) | deny-all proxy; remote images are inlined server-side through `safeFetch` (or dropped) before rendering |
| `no_network` | `rpa-env-probe`, `creator-render-soak` | probe opens no page (`rpaEnv.ts:112-113`); soak uses `about:blank` (`creatorRenderDurableQueue.ts:210-211`) | deny-all proxy (a stray fetch is refused at the proxy, not trusted to "never happen") |

Proxy rules (all classes): loopback proxy, `bypass: '<-loopback>'` (so `127.0.0.1` / `localhost` also go through the
proxy and are refused), `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`, `--disable-quic`
(`SECURE_BROWSER_ARGS`, `secureBrowserContext.ts:60-63`). A proxy that cannot start refuses the launch
(`BROWSER_BASELINE_EGRESS_UNAVAILABLE`).

The runtime half belongs in the launcher (RESULT-REPORTING §13.3 Option C, 7.1): `launchBrowser` refuses a launch
without `proxy`. The static half is `check:ssrf` `browser-launch-no-proxy` (report-only outside E's files; widening it
is the owner's decision, `scripts/check-outbound-ssrf.js:73-90`).

### 3.6 Internal network and metadata protection (B6)
- Decisive: the proxy resolves the name itself, refuses when ANY address is blocked (`isBlockedEgressAddress`: ssrfGuard
  ranges incl. `169.254.169.254`, RFC1918, CGNAT, ULA, loopback, plus NAT64/6to4/Teredo, `egressProxy.ts:8-30`) and
  connects to the address it checked (no DNS-rebinding window). IP literals and non-443 ports are refused.
- Railway private network (`*.railway.internal`) resolves to private/ULA addresses -> refused by the same rule.
- What the proxy cannot stop: native code after a sandbox escape opening raw sockets (OS egress filtering by uid,
  RESULT-REPORTING §13.2 Option B, needs `CAP_NET_ADMIN`; UNVERIFIED on Railway).

### 3.7 Redirect and frame validation (B7)
- The proxy is decisive for every hop (a fulfilled 3xx escapes Playwright routing; memory rule). On top: Agent E's
  context guard checks every navigation request in every frame against the purpose's NAVIGATION list, aborts requests
  from other pages / workers, closes popups, and the caller checks every recorded hop (`navigationVerdict`).
- For ads (no `createSecureContext` purpose yet): each `goto` and the final `page.url()` must pass
  `isAllowedAdsTransparencyNavigation` (exported by `launchBaseline.ts`); a hop off it is an access failure, recorded
  as such (the ads client already records "could not look").

### 3.8 Process cleanup (B8) - existing, referenced
- Registry of every launched browser, bounded close then process-group SIGKILL by the `--omnivyra-browser-id=` marker
  (`browserLauncher.ts:78, :224-256, :275-291`); `closeAllBrowsers` on drain (`main.ts:224`); `forceKillAllBrowsersSync`
  on the hard-exit backstop (`main.ts:192-196`); `releaseBrowserResources` in every worker `finally`.
- `tini` is PID 1 (`Dockerfile.worker:76-78, :105`): orphaned zygote/renderer zombies are reaped (GI-07, PR #476).
- With the sandbox ON, Chromium adds namespace-sandbox helper processes; the soak's `--pids-limit` run (5.4 step 4)
  must show the same zero-leak result.
- The baseline's proxy is closed in the same `finally`, after the browser (`baseline.close()`, never throws).

### 3.9 Resource limits (B9)
| Limit | Value at 69eefa570 | Source |
|---|---|---|
| launch timeout | 60 s (Playwright kills a half-started browser) | `browserLauncher.ts:70, :155` |
| close per browser | 5 s, then SIGKILL | `browserLauncher.ts:71` |
| navigation | 30 s ads (`adsTransparencyBrowserClient.ts:49`); runner/reader caller-set; reddit default 30 s with `networkidle` | |
| isolated evaluation | 10 s, page closed on expiry | `isolatedPageEval.ts:33` |
| result size | 256 KiB | `isolatedPageEval.ts:32`, `pageReadResult.ts:20` |
| proxy concurrency / connect | 64 sockets, 15 s connect | `egressProxy.ts:91-92` |
| concurrency | ads: 1 browser, sequential (`cron.ts:863-864`, `adsAcquisitionRunner.ts:75-106`); A: 1 drive per org per worker, pool of 1 (register A-Q2) | |
| container memory / CPU / pids | Railway plan settings; **UNVERIFIED**; `railway.json` sets only replicas (1) and restart policy | owner / dashboard |
Requirement: memory limit >= (worker heap 4 GiB build-time only; runtime default) + 1 GiB per concurrent browser; a
pids limit that the sandboxed soak run passes; drain >= 100 s (register A-Q5).

### 3.10 Tenant isolation (B10)
One browser context per (organization, platform, provider account) and per task / drive, never persistent, never
shared (`createSecureContext`, RESULT-REPORTING §6); one fresh browser per runner task (`rpaPlaywrightRunner.ts`).
Ads is anonymous: one fresh context per page, no storage state can be supplied (`adsAcquisitionRunner.ts:11-14, :44-51`).
A single browser process is shared across contexts in the reader session only within one drive (one tenant).
Requirement for adopters: never reuse a context across organizations; never `launchPersistentContext` in product code.

### 3.11 Signal ownership and shutdown (B11)
- Playwright must install no signal handler (all three flags false). The worker's drain (`main.ts`) owns SIGTERM,
  SIGINT and - after #480's hunk - SIGHUP. Without a SIGHUP handler, Node's default action kills the worker without
  running `'exit'` listeners, so Playwright's exit hook (which SIGKILLs launched browser groups) never runs: orphaned
  browsers (#480 rationale). Today `main.ts:256-257` lacks SIGHUP: **gap**.
- Web/serverless renderers (L9, L10) keep Playwright/Puppeteer defaults (no drain exists there); #480 exempts them by marker.

---

## 4. Ads-acquisition: isolate or disable pending remediation

The ads job is the only path where an unsandboxed, root, **unproxied** Chromium browses third-party content in
Production, and only when the flag is on. Options, from least to most change (none executed; Production unchanged):

| # | Option | How (file:line) | Effect | Owner action |
|---|---|---|---|---|
| A0 | **Confirm it is off** | `ADS_TRANSPARENCY_ACQUISITION_ENABLED` read at `adsAcquisitionScheduler.ts:55-57`, checked first at `:71-72` before any subject read or launch; Vercel: absent (doc above); **Railway worker service variables: UNVERIFIED** | if unset / not `1|true|on|yes`, no browser is ever launched by ads | owner reads the Railway worker variables (dashboard, read-only) |
| A1 | **Keep it off** (existing switch) | leave the variable unset; also leave `ADS_ACQUISITION_TRIGGER_TOKEN` unset so `/internal/ads-acquisition` stays a 404 (`healthServer.ts:108-109`) | zero exposure; ads evidence goes stale (reports say "could not look") | none, if A0 shows it off; else unset both variables (a Production config change: owner decision) |
| A2 | Code-level hold until conformant | in `adsAcquisitionRunner.ts:41`, build `buildBrowserLaunchBaseline({ purpose: 'ads-acquisition' })` first and return `{ errors: 1 }` (cycle not attempted) when it refuses; root refuses unless the audited opt-out is set | even with the flag on, a root worker never launches the ads browser | virality-38 (diff 7.3) |
| A3 | Full remediation | A2 + pass `proxy`, `extraArgs`, `env`, `chromiumSandbox` through the launcher (7.1), + per-goto `isAllowedAdsTransparencyNavigation` in `adsTransparencyBrowserClient.ts` (`:128, :172, :205`) | the baseline for a third-party path | virality-38 + ads owner; live verification of the host list (UNVERIFIED) |
| A4 | Move off the worker | run acquisition in a separate Railway service with no secrets except its evidence-sink key | blast radius of an exploit = that service | owner (infrastructure; out of scope here) |

There is no existing per-job kill switch other than the flag: `scheduleWorker` registration at `cron.ts:866` is
unconditional, and `ALWAYS_RUN_JOBS` is not involved for this job (its tick returns `{ enabled: 0 }` with the flag off).
Recommendation: A0 now (read-only), A1 until A3 lands, with A2 as the code-level safety net that does not depend on a
dashboard variable.

---

## 5. Test plan

### 5.1 Unit (this round, green locally)
`backend/tests/unit/browserSecurityLaunchBaseline.test.ts`: sandbox decision (root refused, exact opt-out, uid
unreadable), env scrub (secrets / `LD_PRELOAD` / `NODE_OPTIONS` never pass; Windows keys only on win32), ads allow-list,
baseline build (unknown purpose incl. prototype keys, root refused before any proxy, reddit refused, proxy failure
refused), real proxy behaviour (deny-all refuses, control: the ads proxy reaches a local sink; an allowed name that
resolves to `169.254.169.254` is refused), conformance (single-defect table, each mutation exactly one gap), the
**current** launcher gaps pinned (the owner flips them to `[]`), and the launch-site inventory pin.

### 5.2 Real local Chromium (already installed; skipped locally without one, FAILS under CI=true)
- Render class: `setContent` with remote `<img>` -> 0 connections to the loopback listener, navigation to it fails, the
  proxy records refusals. **Failing control:** same HTML without the proxy -> the listener is hit.
- Env + sandbox decision launchable; on Linux, `/proc/<pid>/environ` of the marked browser has no sentinel secret.
  **Failing control:** the same launch with the default env shows the sentinel.

### 5.3 Adversarial designs per defect: `BROWSER-DEFECT-REGISTER.md`.

### 5.4 Linux soak (CI owner; `.github/workflows/browser-runtime-lifecycle.yml`) - RESULT-REPORTING §13.4, plus
1. `id` in the image prints `uid=10001(omnivyra)`.
2. Renderer `/proc/<pid>/uid_map` is NOT the identity map; `NoNewPrivs: 1`; `Seccomp: 2`. **Control** (same run):
   `chromiumSandbox: false` shows the identity map.
3. Env: neither browser nor renderer environ holds a `SUPABASE_`/`REDIS_`/`ENCRYPTION_` key. **Control**: no `env`.
4. `--pids-limit` launch/close cycles: zero leaked processes with the sandbox on.
5. Egress: with the deny-all proxy, a renderer `fetch('http://169.254.169.254/')` and a WebRTC STUN to a local UDP
   listener reach nothing. **Control**: no proxy -> reached.
6. Owner-run on Railway staging: `unshare -U true` as uid 10001 exits 0 (user namespaces available).

---

## 6. The reusable helper (`backend/services/browserSecurity/launchBaseline.ts`, owned by C this round)

| Export | Contract |
|---|---|
| `browserSandboxDecision({ getuid?, env? })` | `sandboxed` (non-root, or no getuid) / `unsandboxed_root_opt_out` (root + exact `true`) / `refused` (`unsandboxed_root`, `uid_unreadable`). Pure given inputs. |
| `scrubbedBrowserEnv({ source?, platform?, optional?, values? })` | a new object with `PATH`, `HOME`, `TMPDIR`, `LANG` (+ win32 OS keys on Windows, + named optional font keys); secret-looking keys always dropped |
| `BROWSER_LAUNCH_PROFILES` | purpose -> `{ networkClass, allowHost, owner }` for every inventory purpose plus `html-to-pdf` |
| `buildBrowserLaunchBaseline({ purpose, ... })` | `{ ok: true, launch: { chromiumSandbox, env, proxy, extraArgs, handleSIG*: false }, egress, close() }` or `{ ok: false, code }`; never throws; refuses before starting anything |
| `assessLaunchConformance({ options, platform?, sandbox? })` | the exact gaps (`sandbox_off`, `env_inherited`, `env_key_not_allowed`, `no_proxy`, `proxy_not_loopback`, `loopback_bypassed`, `webrtc_udp_not_disabled`, `quic_not_disabled`, `playwright_owns_signals`, `no_sandbox_switch`, `sandbox_off_root_opt_out`) |
| `isAllowedAdsTransparencyNavigation(url)`, `isAllowedAdsTransparencyHost(host)` | the ads allow-lists (candidate, UNVERIFIED live) |
| `BASELINE_SIGNAL_OWNERSHIP` | `{ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }` (= #480) |

It is wired nowhere. `check:ssrf` is unaffected (no `.goto`, no `launchBrowser(`, no `.newContext(` in it).

---

## 7. Proposed diffs for the owner of the reconcile-scope files (virality-38). NOT applied.

Order: 7.4 (SIGHUP) -> 7.1 (launcher accepts and enforces the baseline, with the root opt-out SET in Railway first)
-> 7.3 (ads) -> 7.5 (reddit) -> 7.2 (Dockerfile non-root, after the Railway user-namespace check) -> remove the opt-out.
The coordination brief (section 10) restates this with the test gate per step.

### 7.1 `backend/services/browserRuntime/browserLauncher.ts`
```diff
+import { buildBrowserLaunchBaseline } from '../browserSecurity/launchBaseline';
+import { withWorkerSignalOwnership } from '../playwrightLaunchOptions'; // once #480 lands; until then :160-162 stay
@@ export interface BrowserLaunchOptions {
   args: string[];
   proxy?: BrowserLaunchProxy;
+  env?: Record<string, string>;
 }
@@ export function buildLaunchOptions(id: string, opts: Omit<LaunchBrowserOptions, 'purpose' | 'playwright'> & { sandbox?: boolean; env?: Record<string, string> } = {})
   return {
     headless: true,
-    chromiumSandbox: false,
+    chromiumSandbox: opts.sandbox === true,
     timeout,
     handleSIGINT: false,
     handleSIGTERM: false,
     handleSIGHUP: false,
     args: [...CONTAINER_CHROMIUM_ARGS, ...(opts.extraArgs ?? []), `${BROWSER_MARKER_SWITCH}${id}`],
     ...(opts.proxy ? { proxy: opts.proxy } : {}),
+    ...(opts.env ? { env: opts.env } : {}),
   };
@@ export async function launchBrowser(opts: LaunchBrowserOptions): Promise<Browser>
   const decision = browserLaunchDecision();
   if (decision.allowed !== true) { throw new BrowserRuntimeRefusedError(...); }
+  // BROWSER-SECURITY-BASELINE 3.1-3.5: unknown purpose, root without the audited opt-out, a third-party purpose with
+  // no allow-list, or a non-conformant caller proxy -> refused BEFORE Playwright is imported (not attempted).
+  // A caller that runs its own egress proxy (runner, reader: secureLaunchOptions) keeps it (callerProxy); every
+  // other launch gets the baseline's proxy: deny-all for render/probe/soak, the purpose allow-list otherwise.
+  const baseline = await buildBrowserLaunchBaseline({ purpose: opts.purpose, callerProxy: opts.proxy ?? null });
+  if (baseline.ok === false) throw new BrowserRuntimeRefusedError(baseline.code, opts.purpose);
   const pw = opts.playwright ?? (await importPlaywright());
   const chromium = pw?.chromium;
-  if (!chromium || typeof chromium.launch !== 'function') {
+  if (!chromium || typeof chromium.launch !== 'function') {
+    await baseline.close();
     throw new Error('PLAYWRIGHT_MODULE_MISSING_CHROMIUM');
   }
   const id = randomUUID();
-  const browser = await chromium.launch(buildLaunchOptions(id, opts));
+  let browser: Browser;
+  try {
+    browser = await chromium.launch(withWorkerSignalOwnership(buildLaunchOptions(id, {
+      ...opts,
+      proxy: { ...baseline.launch.proxy },
+      sandbox: baseline.launch.chromiumSandbox,
+      env: { ...baseline.launch.env },
+      extraArgs: [...new Set([...baseline.launch.extraArgs, ...(opts.extraArgs ?? [])])],
+    })));
+  } catch (e) { await baseline.close(); throw e; }
   registry.set(id, { id, purpose: opts.purpose, browser, launchedAt: Date.now() });
   const b = browser as unknown as { on?: (event: string, fn: () => void) => unknown };
   if (typeof b.on === 'function') {
-    b.on('disconnected', () => { registry.delete(id); });
+    b.on('disconnected', () => { registry.delete(id); void baseline.close(); });
   }
```
Purposes outside `BROWSER_LAUNCH_PROFILES` are refused. Test-only purposes (`unit`, `adversarial-*`, `qaG-malicious-page`,
the soak harness's `soak`) need either a profile entry (`soak` -> `no_network`; the harness's `DEAD_PROXY` then becomes
redundant and, being non-conformant, must be dropped) or a test-only `__setBrowserLaunchProfilesForTests` hook in the
launcher that passes `profiles` through. Owner's choice; the test hook keeps production's table closed.
Also update the header comment at `:48-55` (sandbox now ON for non-root). Tests:
- `browserLauncher.test.ts:153` ("passes exactly buildLaunchOptions(id)") changes expectation: assert
  `assessLaunchConformance({ options: <captured options> })` is `[]` for a non-root fake uid, and the root case throws
  `BROWSER_RUNTIME_REFUSED` with reason `BROWSER_BASELINE_UNSANDBOXED_ROOT` (failing control: opt-out `true` launches).
- flip the two "CURRENT GAP" expectations in `browserSecurityLaunchBaseline.test.ts` to `[]`.
- the soak harness (`lifecycle-soak.js:214-219`) passes `DEAD_PROXY`; with 7.1 it may drop it (deny-all is built in).

Behaviour change to report: every worker launch now refuses as root unless `OMNIVYRA_BROWSER_ALLOW_UNSANDBOXED_ROOT=true`
is set on the Railway worker. **Set it before deploying 7.1**, else the RPA probe and every browser path refuse
(fail closed, nothing navigates; `rpaEnv` reports `BROWSER_RUNTIME_REFUSED:...`).

### 7.2 `Dockerfile.worker` (production stage) - as RESULT-REPORTING §13.1
```diff
+RUN groupadd --system --gid 10001 omnivyra \
+ && useradd --system --uid 10001 --gid omnivyra --home-dir /home/omnivyra --create-home omnivyra
+ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
-RUN npx playwright install --with-deps chromium \
+RUN PLAYWRIGHT_BROWSERS_PATH=/ms-playwright npx playwright install --with-deps chromium \
+  && chmod -R a+rX /ms-playwright \
   && rm -rf /var/lib/apt/lists/*
 ...
+RUN chown -R omnivyra:omnivyra /app
+USER omnivyra
 ENTRYPOINT ["/usr/bin/tini", "--"]
 CMD ["node", "dist/backend/workers/main.js"]
```
`HOME=/home/omnivyra` and `TMPDIR` (unset -> `/tmp`, world-writable) are what the scrubbed env passes.

### 7.3 `backend/services/ads/adsAcquisitionRunner.ts:40-46` (A2 + A3 partial; full proxy via 7.1)
```diff
         const { launchBrowser, releaseBrowserResources } = await import('../browserRuntime/browserLauncher');
-        const browser = await launchBrowser({ purpose: 'ads-acquisition' });
+        const { buildBrowserLaunchBaseline } = await import('../browserSecurity/launchBaseline');
+        // BROWSER-RT-1: never an unproxied / root Chromium on advertiser content. A refusal is "not attempted".
+        const baseline = await buildBrowserLaunchBaseline({ purpose: 'ads-acquisition' });
+        if (baseline.ok === false) throw new Error(`ADS_BROWSER_BASELINE_REFUSED:${baseline.code}`);
+        const browser = await launchBrowser({ purpose: 'ads-acquisition', proxy: baseline.launch.proxy, extraArgs: baseline.launch.extraArgs })
+          .catch(async (e) => { await baseline.close(); throw e; });
         return {
           session: {
             async withPage(fn) {
-              const ctx = await browser.newContext();
+              const ctx = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false, permissions: [] }); // ssrf-ok: anonymous, proxied
               const page = await ctx.newPage();
+              page.on('popup', (p) => { void p.close().catch(() => undefined); });
```
and `close: async () => { await releaseBrowserResources({ browser }); await baseline.close(); }`. A throw inside
`openSession` is already counted as `errors: 1` without any subject work (`adsAcquisitionScheduler.ts:84-88`).
In `adsTransparencyBrowserClient.ts` (ads owner), after each `goto` (`:128, :172, :205`) and click (`:159-161`):
`if (!isAllowedAdsTransparencyNavigation(page.url())) throw new Error('ADS_NAVIGATION_OFF_LIST')`.

### 7.4 `backend/workers/main.ts:256-257` - take PR #480's hunk unchanged
```diff
 process.on('SIGTERM', () => { void onSignal('SIGTERM'); });
 process.on('SIGINT',  () => { void onSignal('SIGINT'); });
+process.on('SIGHUP',  () => { void onSignal('SIGHUP'); });
```
Test: #480's `workerMainShutdownLifecycle.test.ts` hunk (SIGHUP drains like SIGTERM).

### 7.5 reddit (L5, L6): dead code - delete or hard-refuse
No allow-list, no identity probe and no caller exist. Proposal (owner's choice): delete `redditRpaHandler.ts` and
`redditDiscoveryRpa.ts` + `discoverUsersFromRpa` (a deletion: full review weight), or make both refuse at entry until a
reddit allow-list exists (diffs in `BROWSER-DEFECT-REGISTER.md` NAV-2/NAV-3). The baseline already refuses their
purposes (`BROWSER_BASELINE_NO_ALLOWLIST`), so once 7.1 lands they cannot launch at all.

### 7.6 `htmlToPdfRenderer.ts` (web plane; D-PDF-1)
- L9: `chromium.launch({ headless: true, args, env: scrubbedBrowserEnv(), proxy: { server: <deny-all>, bypass: '<-loopback>' } })`
  and drop `--no-sandbox` / `--disable-gpu-sandbox` where the host allows the sandbox (local dev: yes).
- L10: `env: scrubbedBrowserEnv({ optional: ['FONTCONFIG_FILE', 'FONTCONFIG_PATH'], values: { ... } })` instead of
  `{ ...process.env }` (keep the font keys; verify `@sparticuz/chromium` needs nothing else from env: UNVERIFIED, test
  on a Vercel preview); request interception `page.setRequestInterception(true)` aborting every non-`data:`/`about:`
  request; and inline logo/favicon images server-side through `safeFetch` (`lib/security`) as `data:` URIs before
  `setContent`, or omit them.

---

## 8. Residual risk after the full baseline (stated)
- Two bugs (renderer RCE + sandbox escape) reach uid 10001: everything the worker process can read, including
  `/proc/<worker pid>/environ` (same uid). Closing that needs the browser under a different uid (Option B) or `hidepid`
  (UNVERIFIED on Railway).
- Without kernel egress filtering (Option B, needs `CAP_NET_ADMIN`, UNVERIFIED), escaped native code can open raw
  sockets; the proxy is a cooperating control.
- Serverless PDF (L10) cannot be sandboxed; it relies on env scrub + no network.
- Page scripts on allowed LinkedIn pages can still act as the logged-in member against LinkedIn (RESULT-REPORTING §12.12).

## 9. Owner / dashboard checks (UNVERIFIED items)
1. Railway worker: are unprivileged user namespaces available (`unshare -U true` as non-root in a staging deploy)?
2. Railway worker variables: `ADS_TRANSPARENCY_ACQUISITION_ENABLED` and `ADS_ACQUISITION_TRIGGER_TOKEN` present? (read-only)
3. Railway container: memory / CPU / pids limits; `no-new-privileges`, capability set, seccomp profile.
4. Railway SIGTERM -> SIGKILL grace (register A-Q5).
5. Ads Transparency sub-resource hosts (live check of the candidate list in `launchBaseline.ts`).
6. Whether report logo/favicon URLs are ever internal or attacker-chosen in Production data (D-PDF-1 severity).

---

## 10. Coordination brief for virality-38 (relay verbatim)

Context: Agent C (round 4) owns only `backend/services/browserSecurity/*` and docs. Everything below is in your
reconcile scope and is a PROPOSAL; nothing was edited. Helper to adopt: `backend/services/browserSecurity/launchBaseline.ts`
(tests: `backend/tests/unit/browserSecurityLaunchBaseline.test.ts`). Defects: `BROWSER-DEFECT-REGISTER.md`.

| Step | File(s) | Change | Gate (each with its failing control) | Production precondition |
|---|---|---|---|---|
| 0 | `backend/workers/main.ts:256-257` | add `process.on('SIGHUP', ...)` (#480 hunk, 7.4) | #480 `workerMainShutdownLifecycle` SIGHUP case | none |
| 0b | PR #480 rebase onto this line | drop the 6 `withWorkerSignalOwnership` hunks at the old `chromium.launch` sites (they are `launchBrowser(` now); wrap `browserLauncher.ts:198`; scan floor 9 -> count `launchBrowser(` sites (inventory 2.1) and replace the runner assertion (2.3) | #480 scan green on the candidate; planted controls unchanged | none |
| 1 | ads: `adsAcquisitionRunner.ts:40-54` (+ client `adsTransparencyBrowserClient.ts:128, :159-161, :172, :205`) | 7.3: baseline before launch; proxy + secure args; context options; popups closed; per-hop `isAllowedAdsTransparencyNavigation` | RT-1 adversarial design 1-3 (sink 0 vs control reached) | A0: owner confirms the Railway flag state; keep it OFF (A1) until this step ships |
| 2 | `browserLauncher.ts` (7.1) | sandbox on for non-root; root refused unless `OMNIVYRA_BROWSER_ALLOW_UNSANDBOXED_ROOT=true`; scrubbed env; mandatory proxy (caller's conformant one, else the baseline's) | `browserLauncher.test.ts` (conformance `[]` for non-root; root refused; control: opt-out launches); flip the two CURRENT GAP pins in `browserSecurityLaunchBaseline.test.ts` to `[]`; E's `browserSecurityAdversarial` and G's `qaGMaliciousPageChromium` still green (test purposes need the profile hook) | **set `OMNIVYRA_BROWSER_ALLOW_UNSANDBOXED_ROOT=true` on the Railway worker BEFORE deploying** |
| 2b | `htmlToPdfRenderer.ts` (7.6) | L10 scrubbed env; L9 deny-all proxy + scrubbed env; inline images via `safeFetch` (PDF-1) | PDF-1 design (sink 0 vs control reached); a Vercel preview renders a real report PDF with fonts and logo | Vercel preview check |
| 3 | `Dockerfile.worker` (7.2) | uid 10001, `/ms-playwright`, `USER omnivyra` | soak `sandboxed-nonroot` variant (5.4 steps 1-5, control in the same run) | owner: `unshare -U true` exits 0 as uid 10001 on Railway staging |
| 4 | remove the opt-out | unset `OMNIVYRA_BROWSER_ALLOW_UNSANDBOXED_ROOT` | worker boots; `rpaEnv` probe ready; a launch as root (old image) is refused | step 3 deployed |
| 5 | reddit (7.5) | delete `redditRpaHandler.ts`, `redditDiscoveryRpa.ts` + `discoverUsersFromRpa`, or hard-refuse at entry | NAV-2/NAV-3 designs; deletion = full review weight | none |

Rules carried: never `seccomp=unconfined` outside a local measurement; `KNOWN_OPEN` in `check-outbound-ssrf.js` stays
empty and `sec91FSsrfScanner` is not loosened; widening `browser-launch-no-proxy` / `browser-context-outside`
enforcement to your files (`BROWSER_NAV_ENFORCED`) is your decision and becomes possible after steps 1, 2 and 5.
Behaviour changes for the owner: step 2 refuses every worker browser as root without the opt-out (fail closed); step 1
makes ads pages that need an unlisted host record "could not look" (host list UNVERIFIED live); step 2b drops
logos that cannot be fetched safely from PDFs.
