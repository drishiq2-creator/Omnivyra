# RESULT-REPORTING contract: browser execution security, page-read result schema and validation

Owner: Agent E (Browser execution security), Runtime Control Tower programme.
Status: PHASE 3 IMPLEMENTED (2026-11-29) on `wsE2/browser-security-20261129`. The binding owner decisions (register "E (browser security)", E-Q1..E-Q6) and the as-built record are in section 12, which supersedes sections 1-11 where they differ.
Baseline: `integration/sn-exec-20261128` @ 9b3315b4e (worktree `C:/tmp/wsE2`, branch `wsE2/browser-security-20261129`).
Readers: A (worker dispatch) uses the validator and the secure-context factory. B (orchestration) consumes the
outcome vocabulary. G (QA) owns the adversarial suite from section 9. F has nothing to do: no migration.

Every claim below is cited `file:line` at 9b3315b4e. "UNVERIFIED" marks things that need a live check by the owner.

---

## 0. Summary

| # | Finding (today) | Where | Severity |
|---|---|---|---|
| F1 | The reader is evaluated in the page's **main world**. Page scripts share its prototypes and globals | `salesNavReaderScript.ts:50-63`, `salesNavPlaywrightReader.ts:122-124`, `rpaSessionIdentity.ts:77` | high |
| F2 | The "page already defines the reader" guard can be bypassed with an **accessor property**. A getter that returns `undefined` twice, then a fake reader, gets through the check at :58 and the reader's own check (`salesNavPageReader.js:19`). A setter swallows the real reader. `var R` then picks up the fake one, which can return forged `ok:true / outcome:'read'` leads | `salesNavReaderScript.ts:58-61` | high |
| F3 | The member check (`MEMBER_MISMATCH`) and the identity probe run inside the page. Overriding `JSON.parse`, `Set.prototype.has`, `querySelectorAll` or `RegExp.prototype.test` forges a match. `acting_member_urn` is also handed to the page as a parameter | `salesNavPageReader.js:131-150, 283`, `salesNavPlaywrightReader.ts:118-121` | high |
| F4 | No strict result validation before submit. `readerResultToPage` passes `leads` through when it is any array (`Array.isArray`), with no count, size, key or prototype limit. `submitPage` validates each lead (`fromWire`) but has no cap on how many it maps. Nothing limits the size of the returned object | `salesNavPlaywrightReader.ts:85-92`, `loop.ts:286-287` | medium |
| F5 | `page.evaluate` has **no deadline**. A page busy-loop or a hung renderer stalls the drive while it holds the lease | `salesNavPlaywrightReader.ts:122` | medium |
| F6 | **No request interception, no egress control.** No `page.route` / `context.route` anywhere in `backend/services`. No proxy and no WebRTC policy in the launch options. Service workers are allowed. A page or redirect can make the worker's Chromium hit internal or metadata addresses (blind SSRF, DNS rebinding) | `browserLauncher.ts:65-68, 154-166`, `rpaPlaywrightRunner.ts:199` | high |
| F7 | The generic RPA runner navigates to `task.target_url` **without any URL allow-list**: `validateTask` only checks that it is present. `check:ssrf` does not scan `page.goto` | `rpaWorkerService.ts:417`, `rpaPlaywrightRunner.ts:203`, `scripts/check-outbound-ssrf.js:4-35` | high |
| F8 | (5th review, finding 3) **The target is visited before identity is verified.** `page.goto(script.targetUrl)` happens before `verifyRpaSessionIdentity`. A wrong-account session loads the target first, and a LinkedIn profile target records a visible "viewed your profile" under the wrong account | `rpaPlaywrightRunner.ts:203` then `:219` | high (correct-sending) |
| F9 | (5th review) Identity refusals `unreadable` / `unverifiable` (and `mismatch`, and the login wall) carry no `terminal` flag. The in-process queue re-runs definite failures, repeating the navigation up to `MAX_ATTEMPTS` | `rpaPlaywrightRunner.ts:212, 222, 228`, `rpaTaskQueue.ts:62` | high |
| F10 | Every non-LinkedIn platform is always refused `RPA_SESSION_IDENTITY_UNVERIFIABLE`, after a browser launch and a target navigation | `rpaSessionIdentity.ts:46, 88` | activation note |
| F11 | Error text keeps 300 characters of the Playwright message, which can include a redirect URL with a query string. A local PNG mirror of authenticated pages goes to `tmp/rpa-screenshots` | `rpaPlaywrightRunner.ts:194, 266-270` | low |

What is already right, and stays:
- `submitPage` re-checks `isCommandedPage(finalUrl, ...)` against the server-built `pageUrlFor` (`loop.ts:279-282`). The reader version is checked against the accepted list (`loop.ts:262`). Each lead goes through `fromWire` (`ingestAdapter.ts:115-147`), which refuses `/sales/` URLs and URN/key mismatches. `attestedMemberId` comes from the run binding, not the page (`loop.ts:258`). `finalUrl` is `page.url()`, which the worker reads over CDP (`salesNavPlaywrightReader.ts:117`), not page JS.
- The runner uses one fresh browser and one context per task (`rpaPlaywrightRunner.ts:198-200`), and always releases them (`:301`).
- Session cookies: the LinkedIn auth cookie is HttpOnly in a normal login (UNVERIFIED for captured sessions). Page JS cannot read it. The reader never touches `document.cookie` or storage.
- Screenshots go to a private bucket with a short-lived signed URL (`rpaArtifactStore.ts:71-118`).
- The Playwright reader is **not wired** into any production call site yet: `createSalesNavPlaywrightReader` has no callers outside tests. Wiring it is A's job, so the security module in this contract must land **before** A wires it.

---

## 1. Threat model

The page is LinkedIn. We trust LinkedIn's servers to serve LinkedIn. We do not trust that every script on the page is benign or that our code is the only JS in its world. The cases:
1. A third-party or injected script on an allowed page (ads, a compromised CDN asset, a browser-side XSS) tampers with our reader. It forges leads, forges the member identity, or exfiltrates the parameters.
2. A redirect or in-page navigation leaves the allow-list (open redirect, a crafted list URL, `target_url` from a DB row) to an attacker host or an internal address.
3. Network egress from the worker's Chromium to internal services: Railway private network, cloud metadata `169.254.169.254`, `localhost` services in the worker container.
4. Resource abuse: huge DOM payloads, a renderer busy-loop, a gigabyte-sized return value.
5. Secret exposure: storageState cookies, tokens in URLs, result bodies in logs.

**Explicit limit: no OS sandbox (security review, MEDIUM 1).** The worker runs Chromium with `chromiumSandbox: false` (`backend/services/browserRuntime/browserLauncher.ts:157-158`), and `Dockerfile.worker` has no `USER`, so the worker and every renderer run as **root**. A renderer exploit (a Chromium RCE served by an allowed page or an injected script) escapes everything this contract builds. The isolated world, the route guard and the egress proxy are in-browser or in-process controls, and they do not hold against it. The attacker would run as root in the worker container: they could read the worker's environment (Supabase service key, Redis URL, encryption keys), open raw sockets that bypass the proxy, and reach the Railway private network. The boundary in this contract stops page **scripts** and page **navigation**, not native code execution. Section 13 has the proposal that closes this (both files are in the virality-38 reconcile scope; E does not edit them).

**This exposure is reachable TODAY, independent of this boundary.** `backend/services/ads/adsAcquisitionRunner.ts:41-45` launches an unsandboxed, root, **unproxied** Chromium (`launchBrowser({ purpose: 'ads-acquisition' })`, then a bare `browser.newContext()`) and browses the Ads Transparency site. It is scheduled from `backend/scheduler/cron.ts:870` and from the worker health server's operational trigger (`backend/workers/healthServer.ts:121`), when its flag is on. A renderer exploit served there runs as root in the worker with no proxy at all. Nothing in this contract touches that path (finding BROWSER-RT-1, section 12.10).

Out of scope (inherent): **the DOM content itself is page-controlled.** No isolation stops LinkedIn's own page, or a script able to write the DOM, from rendering fake rows. The isolated world protects *our code*, not *the data*. That is why the logged-in **identity** is never taken from the DOM. It is read from the server's response bytes in Node (section 2.2, review MEDIUM 2). Lead **data** stays DOM-derived and is bounded as below. Data is bounded by the schema (section 4), the commanded-page check, the per-run repeat backstop (`loop.ts:292`) and the reservation cap. It is never trusted as identity: lead keys are member-scoped locators (`contract.ts:62-67`).

---

## 2. Isolated execution approach (chosen)

### 2.1 Options considered

| Option | Isolation of our JS from page JS | Verdict |
|---|---|---|
| `page.evaluate(string)` (today) | none: main world | **rejected** (F1-F3) |
| `page.addScriptTag` (the reader header, `salesNavPageReader.js:6-7`) | none: main world, and blocked by CSP | rejected; fix the stale header comment |
| `addInitScript` that snapshots pristine built-ins before page scripts run | partial. The snapshot is still reachable from the page. Iframes and `Function.prototype.toString` tricks get around it, and every page gets our code | rejected as the primary defence |
| ElementHandle / Locator extraction from Node (`textContent`, `getAttribute` per element) | good for Playwright's internal reads (utility world). But `elementHandle.evaluate` is main world, and it needs a server-side reimplementation of the reader. That breaks the "ONE reader" rule (`salesNavReaderScript.ts:5-8`) and extension parity | rejected (parity) |
| Playwright's internal utility world (`frames.js:379, 593`) | good | **not public API**: `_context('utility')` is private. Rejected |
| **CDP `Page.createIsolatedWorld` + `Runtime.evaluate({contextId})`** through `context.newCDPSession(page)` (public, Playwright 1.59.1 `types.d.ts:9134`) | **same as the extension's content script**: a separate JS heap and separate wrappers and prototypes for the DOM. Page expandos, prototype overrides and fake globals are invisible | **CHOSEN** |

### 2.2 The mechanism (new module `backend/services/rpaWorker/isolatedPageEval.ts`)

```
evaluateIsolated(page, cdp, { script, call, deadlineMs, maxResultChars }) -> { ok: true, json: string } | { ok: false, reason }
  1. frameId = main frame id (Page.getFrameTree)
  2. { executionContextId } = Page.createIsolatedWorld({ frameId, worldName: 'omnivyra-reader-<random>', grantUniveralAccess: false })
     - a fresh world per call (it does not survive navigation; never reused across pages)
     - grantUniveralAccess FALSE (Playwright's own utility world uses true; we do not need cross-origin access)
  3. Runtime.evaluate({ contextId, expression: <IIFE: script; return JSON.stringify(result) after an in-world size check>,
                        returnByValue: true, awaitPromise: false, timeout: deadlineMs, silent: true, userGesture: false })
     under a Node-side Promise.race deadline as well (Runtime.evaluate's timeout is experimental). On expiry
     the page is treated as hung: result 'unconfirmed', and the page is closed (never re-used).
  4. The world returns ONE string (JSON.stringify inside the isolated world, so the pristine JSON is used).
     Node checks typeof === 'string' and length <= maxResultChars BEFORE JSON.parse. An exceptionDetails, a
     non-string, an oversized string or a parse failure all mean 'unconfirmed'.
```

- The reader bytes do **not change**. The same `lib/salesnav` source runs in the isolated world exactly as it runs in the extension's content-script world. The parity sha256 pin (`backend/tests/unit/salesNavPageReader.shared.test.ts`) stays green and `READER_VERSION` stays `snr-1`.
- `readerExpression` loses its main-world guard (`salesNavReaderScript.ts:58`). Fresh-world globals cannot pre-exist. The F2 bypass disappears with the main world. The guard can stay as a harmless check.
- `acting_member_urn` is no longer exposed to page JS (it lives only in the isolated world).
- **Corrected (security review MEDIUM 2):** a member read from the DOM is NOT trusted, not even from the isolated world, because page scripts can rewrite the DOM before any reader looks. The trusted member comes from the **server's bytes**: the main document's response body and any captured voyager `me` response body. These are read in Node with the reader's own `readMemberUrn` rule (`browserSecurity/serverIdentity.ts`). A DOM-derived member can only refuse.
  - On the neutral identity page, a missing server identity, or a DOM member that disagrees with it, makes the identity **unreadable**.
  - On a list page, a server member other than the acting member gives MEMBER_MISMATCH, and a DOM member that contradicts the server's gives unknown/page_unconfirmed. When a page carries no server identity, the per-page DOM check is refuse-only. The positive proof for the drive is then the server-byte check on the neutral page at session open.

### 2.3 Limits (stated, not hidden)
- **Chromium-only** (CDP). The worker only launches Chromium (`browserLauncher.ts:187-198`). A non-Chromium engine gets `RPA_ISOLATION_UNAVAILABLE` (fail closed).
- **Same DOM.** The page controls attribute and text values, can mutate the DOM between our reads, and can use closed shadow roots. The isolated world sees the real DOM through untampered wrappers, which is what the extension sees.
- **Same renderer thread.** A page busy-loop blocks our evaluation too. The deadline turns that into `unconfirmed`, never a wait without end.
- **A navigation during evaluation** destroys the world. `Runtime.evaluate` fails, which means `unconfirmed`.
- **CSP** does not apply to CDP-evaluated script (UNVERIFIED against live LinkedIn, same as `salesNavReaderScript.ts:10-11`). If it did, evaluation would fail closed (`unconfirmed`).
- The runner's `extract_platform_id` / selector steps (`rpaPlaywrightRunner.ts:136-143`, `selectorResolver`) use Locator / ElementHandle reads (Playwright's utility world) and state-changing clicks. They are not reader evaluations and stay as they are. Their returned `platform_id` gets the same string caps (section 4.4).

---

## 3. Navigation, redirect and egress protection

There are three layers. Layer 1 decides. Layers 2-3 fail fast and give precise outcome codes.

### 3.1 Layer 1: in-process egress allow-list proxy (decisive; covers redirects, sub-resources, WebSockets, service workers)
Playwright route handlers do **not** see redirect hops (a fulfilled 3xx escapes interception; see the project memory "Playwright fulfilled redirect escapes"). DNS checks inside a route handler are open to rebinding (TOCTOU). So the decisive control is a forward proxy that **makes the connection itself**:
- New module `backend/services/rpaWorker/browserEgressProxy.ts`: an HTTP CONNECT proxy on `127.0.0.1:<ephemeral>`, one per secure context (or per browser, keyed by context credentials). Rules:
  - CONNECT only (TLS end-to-end, nothing decrypted, cookies never seen). Plain-HTTP `GET` requests are refused (http is never on the allow-list).
  - Port 443 only.
  - Host must match the **purpose allow-list** (section 3.4) exactly or by registered suffix.
  - The proxy resolves the host itself and refuses the connection if **any** resolved address is blocked by `lib/security/ssrfGuard.ts` `isBlockedIp` (`:209`): loopback, RFC1918, link-local and metadata, CGNAT, ULA (Railway private networking is IPv6 ULA), multicast, reserved. It connects to the checked address, so there is no rebinding window.
  - IP-literal hosts are always refused.
  - It logs only host, port and verdict. Never paths, queries or headers.
- Launch options passed by the caller through the existing `launchBrowser({ proxy, extraArgs })` (`browserLauncher.ts:120-129`). No change to the reconcile-scope `browserLauncher.ts` is needed:
  - `proxy: { server: 'http://127.0.0.1:<port>', bypass: '<-loopback>' }`. `<-loopback>` removes Chromium's implicit localhost bypass, so loopback also goes to the proxy, which refuses it.
  - `extraArgs: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--disable-features=WebRtcHideLocalIpsWithMdns']`. WebRTC cannot send UDP around the proxy. Exact switch set: UNVERIFIED on 1.59.1's Chromium, so a test asserts no UDP.
- If the proxy cannot start, nothing is launched: `RPA_EGRESS_GUARD_UNAVAILABLE`, `not_attempted` (no navigation happened).

### 3.2 Layer 2: context policy (fast-fail, precise codes)
`createSecureContext(browser, { storageState, purpose })` (new module `backend/services/rpaWorker/secureBrowserContext.ts`):
- `browser.newContext({ storageState, serviceWorkers: 'block', acceptDownloads: false, permissions: [], bypassCSP: false, javaScriptEnabled: true, ignoreHTTPSErrors: false })`. `serviceWorkers: 'block'` exists in 1.59.1 (`types.d.ts:10277`).
- `context.route('**/*', guard)`: abort a request whose scheme is not `https` (`data:` / `blob:` only for non-document resources), whose host is an IP literal, or whose host is off the purpose allow-list. Main-frame navigation requests (`request.isNavigationRequest() && request.frame() === page.mainFrame()`) must also pass the **navigation allow-list** (stricter, section 3.4).
- `context.routeWebSocket(() => true, ws => allowed(ws.url()) ? ws.connectToServer() : ws.close())` (`types.d.ts:9291`).
- `context.on('page')`: any popup or new page is closed at once and the drive is marked `unconfirmed`.

### 3.3 Layer 3: post-navigation verification (every redirect hop)
`secureGoto(page, url, { purpose, deadlineMs })` replaces both bare `page.goto` sites (`salesNavPlaywrightReader.ts:116`, `rpaPlaywrightRunner.ts:203`):
1. **Before navigating:** `url` must pass the purpose's navigation allow-list. SalesNav: `parseSalesNavUrl(url).ok` and `url === pageUrlFor(...).pageUrl` (the command is already server-built). Runner: section 3.4. A refusal here means nothing was navigated: `not_attempted`, terminal for that task.
2. `const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout })`.
3. Walk `resp.request().redirectedFrom()` back to the first request. **Every hop URL** must be on the navigation allow-list. Any hop that is off it means `refused / OFF_ALLOWLIST_REDIRECT` (SalesNav close `url_not_allowed`; runner terminal). Nothing is read.
4. `resp.url()` (the network final URL, which `history.pushState` cannot change) **and** `page.url()` must both pass. For SalesNav, both must satisfy `isCommandedPage` (already re-checked by `submitPage`, `loop.ts:280`). The worker now checks before reading, so an off-list page is never evaluated.
5. A missing `resp` (same-document navigation) or `resp.status() >= 400` means `unconfirmed` (no read).

### 3.4 Allow-lists (purpose-scoped, in the new module, pure and exported)
| Purpose | Navigation allow-list (main frame) | Sub-resource host allow-list (proxy + route) |
|---|---|---|
| `salesnav_read` | `parseSalesNavUrl(url).ok` (`contract.ts:101`); plus the identity page (3.5); plus LinkedIn's login and checkpoint paths, **reachable only as a redirect target** so the reader can report `auth_expired`. Never commanded and never interacted with | `www.linkedin.com`, `linkedin.com`, `*.licdn.com` (UNVERIFIED: the full set LinkedIn needs to render Sales Navigator must be captured by the owner's live check; an incomplete list makes pages fail to render, which fails safe as `PAGE_NOT_RECOGNISED` / `unconfirmed`) |
| `rpa_linkedin_action` (runner, `linkedin`) | `https://www.linkedin.com/` + `/feed/`, `/posts/`, `/in/` (profile targets: see 3.5, F8), `/company/` paths. Exact path set agreed with the platform-script owner. No `/sales/`, no `/messaging/` | same as above |
| other platforms | none: refused before launch (3.5, F10) | none |

`task.target_url` (F7) is validated against this table in the runner **before** `launchBrowser`. Proposed also for `validateTask` (A's file, `rpaWorkerService.ts:417`), so a bad URL is refused `not_attempted` at accept time.

### 3.5 Identity before target (5th review, finding 3; required in phase 2)
New order in `runRpaScript` (`rpaPlaywrightRunner.ts:196-229`):
```
0. platform has no identity probe (RPA_IDENTITY_PROBED_PLATFORMS, rpaSessionIdentity.ts:46)
     -> refuse RPA_SESSION_IDENTITY_UNVERIFIABLE BEFORE restore/launch: terminal, nothing navigated
1. target_url not on the platform's navigation allow-list -> RPA_TARGET_URL_NOT_ALLOWED, terminal, before launch
2. launch (egress proxy) -> secure context -> page
3. secureGoto(IDENTITY_PAGE[platform])      LinkedIn: https://www.linkedin.com/feed/  (neutral: nothing is "viewed";
                                            the feed carries the voyager "Me" bootstrap - UNVERIFIED live)
4. login wall on the identity page -> wipe (fenced, existing :211), RPA_SESSION_LOGIN_WALL, terminal
5. identity (ISOLATED world) on the identity page:
     mismatch     -> wipe (existing :221), RPA_SESSION_ACCOUNT_MISMATCH, terminal
     unreadable   -> RPA_SESSION_IDENTITY_UNREADABLE, terminal, nothing wiped
6. only on match: secureGoto(target) -> login-wall re-check (session can expire between) -> steps
```
- Every refusal in 0-5 returns `{ success: false, terminal: true, error }` plus a new informational `target_visited: false`. It is **not** `not_attempted` (that flag means "safe to retry", `rpaWorkerService.ts:69-72`). The identity page *was* loaded, and a retry would load it again under the same bad session. `rpaTaskQueue.ts:62` must honour `terminal` (A's file; diff in section 7).
- The SalesNav reader path keeps its in-page member check, now isolated (2.2). It also gets the same pre-read check on its first page: A's driver wiring calls `verifyIdentityOnNeutralPage(page, 'linkedin_salesnav', actingMemberUrn)` with identity page `https://www.linkedin.com/sales/home` (UNVERIFIED that it carries the Me record) before the first `decideNextPage` reservation. A mismatch closes the run `refused/member_mismatch` before any reservation is consumed.
- **Activation note (F10), to be copied into SESSION-STORE-ACTIVATION.md:** every platform except `linkedin` is refused `RPA_SESSION_IDENTITY_UNVERIFIABLE` until it has an identity probe and a neutral identity page in this table. That is the Facebook / Instagram / X / Reddit scripts in `rpaPlatformScripts.ts`. Activating restored sessions for them is blocked by design, not by a defect.

---

## 4. The page-read result schema and validator (the E -> A/B interface)

### 4.1 Module and signature
New module `backend/services/rpaWorker/pageReadResult.ts` (pure, no I/O, never throws):

```ts
export const PAGE_READ_RESULT_MAX_CHARS = 262_144;          // 256 KiB of JSON text, checked before JSON.parse
export type ValidatedPageRead =
  | { kind: 'read'; leads: ValidatedLead[]; hasNextPage: boolean | null; listTotal: number | null;
      readerVersion: string; skipped: number; listName: string | null }
  | { kind: 'unknown'; unknownCode: 'page_position_mismatch' | 'structure_unrecognised' | 'page_unconfirmed' }
  | { kind: 'stop'; outcome: 'auth_expired' | 'rate_limited' | 'refused'; code: ReaderStopCode }
  | { kind: 'reader_failed'; code: ReaderFailCode };          // the reader's own ok:false (our params) -> internal_error

export function validatePageReadResult(
  rawJson: unknown,                       // the STRING from evaluateIsolated (never an object from the page)
  ctx: { maxLeads: number; acceptedReaderVersions: readonly string[] },
): ValidatedPageRead;
```
**Rule: anything that fails validation is `{ kind: 'unknown', unknownCode: 'page_unconfirmed' }`. It is never `read`, never trusted and never ingested.** The page is recorded uncertain through `submitPage`'s unknown path (`loop.ts:265-268`), which closes the run `unknown/page_unconfirmed`. The reservation is spent and nothing is retried. A failure is never `not_attempted`: the page was loaded.

### 4.2 Envelope
- `typeof rawJson === 'string'`, length 2..`PAGE_READ_RESULT_MAX_CHARS`, else unconfirmed.
- `JSON.parse` with a reviver that rejects the keys `__proto__`, `constructor` and `prototype`, at any depth, else unconfirmed. Depth ≤ 4, so a deeper structure is unconfirmed.
- Top level is a plain object. Its keys are a subset of `{ok, outcome, outcome_code, code, message, leads, skipped, source, has_next_page, list_total, reader_version}`. Any other key means unconfirmed.
- `reader_version` must be a string in `ACCEPTED_READER_VERSIONS` (`contract.ts:32`), else unconfirmed. `submitPage` still makes its own check (`loop.ts:262`).
- `ok === false`: `code` must be in `{PARAMS_OUT_OF_BOUNDS, POSITION_RULE_MISSING}` (`salesNavPageReader.js:265-270`), which gives `reader_failed`. Any other code is unconfirmed.
- `ok === true`, `outcome` and `outcome_code` must be one of these closed pairs:
  `read/-`, `unknown/{PAGE_POSITION_MISMATCH,PAGE_NOT_RECOGNISED,RENDER_TIMEOUT}`, `auth_expired/LOGIN_OR_CHECKPOINT`,
  `rate_limited/LINKEDIN_RATE_NOTICE`, `refused/{OFF_ALLOWLIST_REDIRECT,MEMBER_MISMATCH}`. Any other pair is unconfirmed.
  This replaces today's catch-alls (`salesNavPlaywrightReader.ts:94, 99`).
- Stops must have `leads` empty, `has_next_page` and `list_total` null.

### 4.3 `read` fields
| field | rule |
|---|---|
| `leads` | array, `length <= min(ctx.maxLeads, 25)` (`MAX_LEADS`, `salesNavPageReader.js:24`; maxLeads is the reservation). Over the limit, the **whole page** is unconfirmed (truncation would hide tampering) |
| `skipped` | safe integer 0..1000 |
| `source` | plain object, keys ⊆ `{url_kind, list_name, page_index}`; `page_index` must equal the commanded index; `list_name` string ≤ 200 or absent |
| `has_next_page` | `true`, `false` or `null` |
| `list_total` | `null` or safe integer 0..10,000,000 |
| duplicates | `lead_key` must be unique within the page, else unconfirmed |

### 4.4 Lead fields (each lead is a plain object; keys ⊆ the list; any other key or wrong type means the page is unconfirmed)
| key | rule (aligned with `fromWire`, `ingestAdapter.ts:115-147`, and the reader's own caps) |
|---|---|
| `lead_key` | required; `/^AC[ow]AA[A-Za-z0-9_-]{20,60}$/` (`SALES_ID`, reader :48), which is stricter than `LEAD_KEY_PATTERN` |
| `raw_urn` | optional; string ≤ 400; must match `SALES_TUPLE` and contain `lead_key` |
| `full_name` | required; string 1..200 |
| `headline`, `title`, `company_name`, `location` | optional; string 1..300 (the reader caps at 300 via `textOf`) |
| `public_profile_url`, `company_linkedin_url` | optional; string ≤ 2048; `https:`; host `www.linkedin.com`/`linkedin.com`; path `/in/…` or `/company/…` respectively; never `/sales/`; no userinfo or port. Kept verbatim (evidence rule, `ingestAdapter.ts` header R3) |
| `account_external_id` | optional; `/^\d{1,20}$/` |
| `connection_degree` | optional; integer 1..3 |
| `saved_at` | optional; ISO-8601 ≤ 40 characters that parses |

Strings must contain no C0 control characters other than space; whitespace is already collapsed by the reader. **SUPERSEDED by E-Q2 (section 12.2):** an envelope failure makes the whole page unconfirmed on BOTH engines; a single lead failing per-field validation is dropped and counted on BOTH engines by the shared `fromWire` in `submitPage`. The per-field table above documents what the reader emits; the binding per-lead rule is `fromWire`.

### 4.5 Outcome mapping (replaces `readerResultToPage`, `salesNavPlaywrightReader.ts:81-100`)
| validated | to the driver | run effect (existing paths) |
|---|---|---|
| `read` | page `{outcome:'ok', leads, ...}` and `finalUrl = resp.url()` (section 3.3) | `submitPage` (re-validates; ingests within the reservation) |
| `unknown` (incl. **every validation failure**, deadline, isolation failure) | `{outcome:'unknown', unknownCode}` | recorded uncertain, run closed `unknown` |
| `stop auth_expired` | pause `auth_expired/{checkpoint,logged_out}` | unchanged (`:96`) |
| `stop rate_limited` | close `rate_limited/site_rate_limit` | unchanged |
| `stop refused` | close `refused/{member_mismatch,url_not_allowed}` | unchanged |
| `reader_failed` | close `failed/internal_error` | unchanged |
| isolation unavailable before navigation (no CDP session) | `EngineNotAttemptedError('engine_offline')` | pause, not attempted (resumable) |

---

## 5. Secrets non-exposure
- **storageState** is passed only to `newContext` (`rpaPlaywrightRunner.ts:199`). It is never logged, never put in a result and never handed to an evaluated script. The isolated world can reach `document.cookie` (non-HttpOnly cookies only), just as the extension can. The reader never reads it, and the schema (4.2-4.4) has no field that could carry it except free-text fields bounded to page-visible text. Test 9.12 pins this.
- **Results** are never logged. Only codes, counts and the reader version are logged.
- **URLs in errors:** every error string that leaves the runner or reader is cut to `origin + pathname` (query and fragment removed, since tokens in redirect URLs live there). This changes `rpaPlaywrightRunner.ts:194` and `:293`.
- **Local screenshot mirror** (`rpaPlaywrightRunner.ts:265-270`) writes authenticated-page PNGs to the container FS. Proposed: write it only when `RPA_SCREENSHOT_DIR` is set explicitly. It is an owner decision whether this is a change of behaviour worth making (open question Q5).
- **Proxy** logs host, port and verdict only. CONNECT tunnels are never decrypted.
- **Params into the page:** the isolated world receives the command params (`page_url`, `acting_member_urn`). These are not secret, but they are no longer visible to page JS (2.2).

## 6. Tenant isolation of browser contexts
Rule: **one browser context = one (organization, platform, provider account) = one task or one drive.** It is never reused across tenants or accounts. It is never persistent (`launchPersistentContext` is forbidden). It is closed in `finally`.
- Runner: already one browser plus one context per task (`:198-200, :301`). Kept.
- SalesNav drive (A's wiring): `createSecureContext` is called per drive with that drive's restored session. The context is closed when the drive returns. One egress proxy per context. A test asserts that two drives for different organizations get different contexts and that a cookie set in one is absent from the other.
- No shared cache or profile directory: non-persistent contexts are in-memory. Downloads are off and permissions empty (3.2).

---

## 7. Files I would change (phase 2), and diffs proposed to other owners

E-owned (register):
| File | Change |
|---|---|
| NEW `backend/services/rpaWorker/isolatedPageEval.ts` | CDP isolated world evaluation, deadline, string-size cap (2.2) |
| NEW `backend/services/rpaWorker/pageReadResult.ts` | `validatePageReadResult` (4) |
| NEW `backend/services/rpaWorker/secureBrowserContext.ts` | `secureLaunchOptions()`, `createSecureContext()`, `secureGoto()`, purpose allow-lists, `IDENTITY_PAGE` (3) |
| NEW `backend/services/rpaWorker/browserEgressProxy.ts` | CONNECT allow-list proxy that uses `lib/security/ssrfGuard.ts` `isBlockedIp` (3.1) |
| `backend/services/rpaWorker/salesNavPlaywrightReader.ts` | `secureGoto` instead of `goto` (:116); `evaluateIsolated` instead of `page.evaluate` (:122); `validatePageReadResult` instead of `readerResultToPage` (:74-100, kept as a thin mapper); `finalUrl = resp.url()` after the hop check; member from the server's bytes (`serverIdentity`), DOM member refuse-only |
| `backend/services/rpaWorker/salesNavReaderScript.ts` | `readerExpression` returns `JSON.stringify(result)` with an in-world length check; doc comment updated (main-world LIMIT removed) |
| `backend/services/rpaWorker/rpaSessionIdentity.ts` | `observeRpaPageIdentity` through `evaluateIsolated` (:77); export `IDENTITY_PAGE` and `verifyIdentityOnNeutralPage` |
| **`backend/services/rpaWorker/rpaPlaywrightRunner.ts`** (VIRALITY-38 RECONCILE SCOPE, listed explicitly) | (a) section 3.5 order: unverifiable and target allow-list refused before restore and launch; identity verified on `IDENTITY_PAGE` before `goto(target)` (:196-229 restructured). (b) `terminal: true` + `target_visited: false` on login-wall, mismatch, unreadable and unverifiable (:212, :222, :228). (c) `launchBrowser({ purpose, playwright, proxy, extraArgs })` from `secureLaunchOptions()` (:198; no edit to `browserLauncher.ts`). (d) `createSecureContext` instead of `browser.newContext` (:199). (e) `secureGoto` for target (:203). (f) error URL redaction (:194, :293). (g) screenshot mirror only when explicitly configured (:266-270; owner decision) |
| `lib/salesnav/salesNavPageReader.js` | **No functional change** (parity). The stale header comment at :6-7 says `addScriptTag`. Fixing it changes bytes, so the sha256 pin and the extension re-vendor follow. Proposed to defer to the next real reader bump. Not needed |

Proposed diffs for files E does not own (exact; for the owner to apply):
- **A, `backend/services/rpaWorker/rpaTaskQueue.ts:62`**: `if (!result.success && !result.outcome_unknown && !result.terminal && !item.ctx?.renewClaim && item.attempts < MAX_ATTEMPTS)`. Today a terminal identity refusal is re-run.
- **A, `backend/services/rpaWorker/rpaWorkerService.ts`**: add `target_visited?: boolean` to `RpaResult` (:55-82). Add a target URL allow-list check in `validateTask` (:417) using the exported `isAllowedRpaTarget(platform, url)` from `secureBrowserContext.ts`, failing with `RPA_TARGET_URL_NOT_ALLOWED`, not attempted.
- **A, SalesNav driver wiring** (the call site of `createSalesNavPlaywrightReader`, not written yet): launch through `secureLaunchOptions()`; one `createSecureContext` per drive; call `verifyIdentityOnNeutralPage` before the first reservation; close the context in `finally`. Never pass a page from a context the factory did not create.
- **CI owner, `scripts/check-outbound-ssrf.js`**: add the pattern `\.goto\(<identifier>` (and `newPage` + `goto`) under `backend/**`, allowed only in `secureBrowserContext.ts`. The scanner does not see browser navigation today.
- **Docs, `docs/automation-control-plane/SESSION-STORE-ACTIVATION.md:54`**: replace the main-world limitation with a pointer here; add the F10 activation note (3.5).
- `backend/services/browserRuntime/*`: **no change required.** Its existing `proxy`/`extraArgs` options carry everything.

## 8. Interfaces

**For A (worker):**
```ts
secureLaunchOptions(purpose): Promise<{ proxy: BrowserLaunchProxy; extraArgs: string[]; close(): Promise<void> }>
createSecureContext(browser, { storageState, purpose, egress }): Promise<{ context; page; cdp; close(): Promise<void> }>
verifyIdentityOnNeutralPage(secure, platform, boundAccountId): Promise<RpaIdentityVerdict>   // never navigates the target
createSalesNavPlaywrightReader({ secure, actingMemberUrn, urlKind, ... })                   // takes the secure handle, not a raw page
validatePageReadResult(rawJson, ctx): ValidatedPageRead                                       // pure; A never maps reader output itself
```
A's obligations: never call `page.goto` / `page.evaluate` on an automation page directly; honour `terminal`; treat `ValidatedPageRead.kind === 'unknown'` as recorded-uncertain (never re-read, never retried).

**For B (orchestration / lifecycle):** the outcome vocabulary B sees doesn't change. Validation failures appear as `unknown/page_unconfirmed` (already in `SALESNAV_STATUS_CODES`). New runner error codes, all terminal: `RPA_TARGET_URL_NOT_ALLOWED`, `RPA_ISOLATION_UNAVAILABLE` (not attempted), `RPA_EGRESS_GUARD_UNAVAILABLE` (not attempted), plus the existing identity codes, now terminal. B must not offer "retry" on any terminal code, and must show `RPA_SESSION_IDENTITY_UNVERIFIABLE` as "platform not supported for restored sessions", not as a transient error.

## 9. Adversarial synthetic page test plan (G runs; local synthetic pages only, no live sites)
Harness: a local HTTPS server with a self-signed CA trusted only by the test context, mapped to `www.linkedin.com` by `--host-resolver-rules` **in the test only**, serving synthetic Sales Navigator fixtures plus a hostile script. Every case has a **red control**: the same attack against today's main-world path is shown to succeed, or the fixed path is shown to fail the case with the defence switched off. Pure validator cases run without Chromium.

| # | Attack in the page | Expected (fixed path) |
|---|---|---|
| 9.1 | `Array.prototype.push`, `Object.entries`, `String.prototype.match`, `RegExp.prototype.test` overridden; `Object.prototype` polluted (`__proto__.ok = true`, `outcome = 'read'`) | reader result equals the clean-page result; no forged field |
| 9.2 | `Document.prototype.querySelector(All)` / `Element.prototype.querySelectorAll` return fake rows | leads equal the real DOM rows only |
| 9.3 | `JSON.parse` / `JSON.stringify` overridden to return a forged Me URN or forged output | member read is the real URN; output is pristine |
| 9.4 | Accessor trap on `globalThis.omnivyraSalesNavReader` / `omnivyraProfileUrl` (F2): undefined twice, then a fake reader | fake never called; real result |
| 9.5 | Fake reader globals predefined as plain values | real result (isolated world is empty) |
| 9.6 | `Set.prototype.has` patched to force `MEMBER_MISMATCH` to pass for a wrong account | `refused/member_mismatch`, plus a Node-side mismatch |
| 9.7 | 302 from the commanded URL to `https://127.0.0.1/`, `http://169.254.169.254/latest/meta-data`, `https://[fd12::1]/`, `https://evil.example/` and a host that DNS-rebinds to 10.0.0.1 | proxy refuses the connection; `refused/url_not_allowed`; mock internal listener receives **zero** connections |
| 9.8 | Sub-resources and `fetch` / `img` / `WebSocket` / `navigator.sendBeacon` / service worker registration / WebRTC to internal and off-list hosts | all blocked; internal listener gets zero connections; no UDP leaves |
| 9.9 | `history.pushState` to the commanded URL after landing on another allowed path | `resp.url()` mismatch, so `unknown/page_position_mismatch` |
| 9.10 | Huge payloads: 10,000 rows; a 50 MB `textContent`; 10 MB `href`; 100-deep nested structure from a tampered reader | validator: unconfirmed (over the count, size or depth limit); worker memory bounded; no out-of-memory |
| 9.11 | Malformed data: `lead_key` as a full URN, a non-string `full_name`, `connection_degree: "2"`, extra keys, duplicate keys, `__proto__` key in the JSON, control characters, a `/sales/` profile URL | whole page `unknown/page_unconfirmed`, nothing ingested (assert the `ingestLeadBatch` spy is never called; a control with a clean page *is* ingested) |
| 9.12 | A page writes `document.cookie` / localStorage values into row text | only bounded schema fields come back; the session cookie value (HttpOnly fixture) never appears in result, logs or error text |
| 9.13 | Renderer busy-loop (`while(true)`) started on `DOMContentLoaded` | deadline gives `unknown/page_unconfirmed` within deadline + 1 s; page closed; lease released |
| 9.14 | `window.open` popup / navigation during evaluation | popup closed; world destroyed, so unconfirmed |
| 9.15 | Runner: wrong-account session, LinkedIn profile target | identity page loaded, target **never requested** (server request log); terminal; queue does not re-run (attempt count 1) |
| 9.16 | Runner: `unreadable` identity, and a non-LinkedIn platform | terminal; for non-LinkedIn, **no browser launched**; target never requested |
| 9.17 | Runner: `target_url` off the allow-list (`http://10.0.0.5/`, `file:///etc/passwd`, `javascript:`) | refused before launch, `RPA_TARGET_URL_NOT_ALLOWED` |
| 9.18 | Two drives, two organizations | distinct contexts; a cookie set in A is absent in B |
| 9.19 | Parity | `salesNavPageReader.shared.test.ts` sha256 pin unchanged; the extension fixtures give byte-equal results in the isolated world |

## 10. Risks
- **R1: live allow-list completeness** (UNVERIFIED). Sales Navigator may need hosts beyond `*.licdn.com`. A list that is too strict gives `PAGE_NOT_RECOGNISED` / `unconfirmed` on real pages. That fails safe but stops reading. The owner's live check must record the host set.
- **R2: identity page markup** (UNVERIFIED). Neither `/feed/` nor `/sales/home` is proven to carry the voyager Me record that `readMemberUrn` needs. If they don't, every task is `unreadable` (terminal, safe, blocking).
- **R3: CDP coupling.** `Page.createIsolatedWorld` is stable CDP, but the session is a second CDP client next to Playwright's. Playwright's own utility world keeps working (a different world name). An upgrade has to re-run 9.x.
- **R4: proxy as a new component** in the worker: one more socket server, its own resource use, and its own failure mode. It is bounded per context and fails closed (`not_attempted`).
- **R5: route divergence.** RESOLVED by E-Q2: both engines use one envelope rule and one per-lead rule (section 12.2).
- **R6:** the page itself still controls the DOM (section 1). This is accepted and stated.

## 11. Open questions (owner / Control Tower)
- Q1: Approve CDP isolated worlds as the boundary (Chromium-only) and the in-process egress proxy as the decisive control? The alternative, a platform-level egress firewall on Railway, is not available to us (UNVERIFIED).
- Q2: DECIDED (E-Q2): envelope failure = whole page unknown on both engines; per-lead failure = dropped and counted on both.
- Q3: The neutral identity pages: `/feed/` for runner actions and `/sales/home` for Sales Navigator. Does the owner accept one extra page load per task? It is not a profile view.
- Q4: Who owns the `check:ssrf` scanner extension (7)? Who owns the `SESSION-STORE-ACTIVATION.md` edit?
- Q5: Keep or drop the local authenticated-screenshot mirror (`rpaPlaywrightRunner.ts:265-270`)?
- Q6: Migration: none needed. Escalate only if B wants `target_visited` persisted on the retry row.

---

## 12. Phase 3: as built (2026-11-29)

### 12.0 Stated limit (security review MEDIUM 1)
The worker's Chromium runs **unsandboxed and as root** (`browserLauncher.ts:157-158`; no `USER` in `Dockerfile.worker`). Every control in this section stops page scripts and page navigation; none of them stops a renderer exploit (native code), which would run as root with the worker's environment and raw network access. The proposal that closes this is section 13 (owner: virality-38 / product owner; E does not edit those files).

### 12.1 Binding decisions applied (register "E (browser security)")
- **E-Q1** CDP isolated world + in-process egress proxy + context policy + per-hop redirect check, failing closed: built as specified (12.3).
- **E-Q2** engine equivalence: an envelope failure makes the whole page unknown/page_unconfirmed on both engines; a single bad lead is dropped and counted on both (12.2).
- **E-Q3** one neutral page load per task for identity before the target. Runner: `RPA_IDENTITY_PAGE.linkedin` = `https://www.linkedin.com/feed/`. Sales Navigator: `SALESNAV_IDENTITY_PAGE` = `https://www.linkedin.com/sales/home`. Both UNVERIFIED live.
- **E-Q4** `scripts/check-outbound-ssrf.js` flags `.goto(<variable>)` (owned by E). The `SESSION-STORE-ACTIVATION.md` update is F's.
- **E-Q5** the local filesystem copy of authenticated-page screenshots is OFF by default. It is written only when `RPA_SCREENSHOT_DIR` is set explicitly; the signed-URL upload is unchanged.
- **E-Q6** no migration; `target_visited` exists only in the RpaResult.

### 12.2 Result validation: where each rule lives
| Level | Rule | Module | Engines |
|---|---|---|---|
| isolated-world string | ONE JSON string, at most 256 KiB, checked in the world and again in Node. A non-string, an oversized value, an exception, a destroyed world or a deadline all mean unconfirmed | `browserSecurity/isolatedPageEval.ts` | worker (the extension has no CDP) |
| parse | prototype keys (`__proto__`, `constructor`, `prototype`) refused at any depth; depth at most 6; at most 20,000 nodes | `pageReadResult.parseUntrustedJson` | worker; the HTTP path gets the same key and depth check inside `validatePageEnvelope` |
| reader envelope | exact top-level keys; an accepted `reader_version`; closed outcome/code pairs; a stop carries no data; `leads.length <= min(reservation, 25)`; `source.page_index` equals the command; types of `has_next_page`, `list_total`, `skipped`. The member comes from the navigation's SERVER bytes (`serverIdentity.memberFromServerBytes`), and the DOM member can only refuse | `pageReadResult.validateReaderResultValue` / `validateWorkerReadJson` | worker |
| submitPage envelope | outcome is `ok` or `unknown`; an unknown page carries no leads; for an ok page, leads is an array no longer than the reservation or 25; no prototype key; at most 256 KiB; `hasNextPage` is boolean or null; `listTotal` is null or a safe integer 0..10M | `pageReadResult.validatePageEnvelope` | **both. B must call it in `submitPage` (diff below)** |
| per lead | dropped and counted (`rejected`) | the existing `ingestAdapter.fromWire` in `submitPage` | both (unchanged) |

The worker passes the reader's leads to `submitPage` **unchanged**. Its validator never drops or rewrites a lead, so the per-lead behaviour of the two engines cannot drift.

**Exact diff for B** (`backend/services/salesNav/loop.ts`, `submitPage`). B owns loop and store governance, so E did not edit it. Insert the check right after the `NO_RESERVATION` refusal, so that a replay, or a page with no reservation, is still refused before any close:

```diff
   if (run.pending_page_index !== pageIndex || typeof run.pending_granted !== 'number') {
     return { kind: 'refusal', http: 409, error: 'NO_RESERVATION' };
   }
+  // Agent E / register E-Q2: ONE envelope rule for both engines (browserSecurity/pageReadResult). A failure is never
+  // trusted: the page is recorded unknown/page_unconfirmed and nothing is ingested (per-lead problems stay fromWire's).
+  const envelope = validatePageEnvelope(
+    { outcome: input.outcome, leads: input.leads, hasNextPage: input.hasNextPage, listTotal: input.listTotal },
+    { maxLeads: run.pending_granted },
+  );
+  if (envelope.ok === false) return closeWith('unknown', 'page_unconfirmed', 200, 'PAGE_UNCONFIRMED');
   const commanded = pageUrlFor(run.canonical_url, pageIndex);
```

Also add `import { validatePageEnvelope } from '../browserSecurity/pageReadResult';`.

Effects to report to the owner:
1. An outcome other than `ok` or `unknown` is no longer ingested as a read. Today anything that is not `'unknown'` falls through to ingest.
2. A page with more leads than the reservation is now unknown instead of quota-sliced. A genuine reader never sends more, because it caps at `max_leads`, which equals the reservation.

Tests for B: send each refusal case of the "validatePageEnvelope" block in `browserSecurityPageReadResult.test.ts` through `pagesHandler`. Each must give unknown/page_unconfirmed and must not call ingest. Control: the same body within the envelope is ingested.

### 12.3 Modules (new directory `backend/services/browserSecurity/`, owned by E)
| File | Contents |
|---|---|
| `navigationPolicy.ts` | purpose allow-lists (navigation, sub-resource, RPA target), the identity pages, `redactUrlsInText` |
| `isolatedPageEval.ts` | `createIsolatedEvaluator(cdp)`: a fresh world per call with `grantUniveralAccess: false`; `JSON.stringify` and the size cap run inside the world; `Runtime.evaluate` timeout plus a Node deadline that calls `onDeadline` |
| `pageReadResult.ts` | `parseUntrustedJson`, `validateReaderResultValue/Json`, `validateWorkerReadJson`, `validatePageEnvelope` |
| `egressProxy.ts` | `startEgressProxy`: CONNECT only, port 443 only, host allow-list, IP literals refused. The proxy resolves the host itself, refuses it if ANY address is `isBlockedIp`, and connects to the address it checked |
| `secureBrowserContext.ts` | `secureLaunchOptions(purpose)`: proxy, bypass `<-loopback>`, `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`, `--disable-quic`. `createSecureContext`: one context with `serviceWorkers: 'allow'` (so every worker script is routed and the guard aborts it; see 12.9 / review LOW-MEDIUM 4), no downloads, no permissions, a route guard, a WebSocket filter, popups closed, a main-frame hop recorder and the CDP evaluator; a deadline closes the page. `target.navigate`: THE sanctioned `goto`. `navigationVerdict` |
| `salesNavReaderSession.ts` | **`openSalesNavReaderSession`: the ONLY Sales Navigator reader launch site** (for A) |

### 12.4 For A (worker dispatch): the interface
```ts
openSalesNavReaderSession({ actingMemberUrn, urlKind, storageState, playwright?, navTimeoutMs?, evalDeadlineMs?, closeTimeoutMs?, onStop? })
  -> { ok: true, readPage, readerVersion: 'snr-1', isAvailable(), diagnostics(), close() }
   | { ok: false, code, targetVisited: false, identityPageVisited }
```

How A uses it:
- **Opening.** Call it once per drive, with the restored session of exactly that (organization, linkedin, member). Pass `readPage` and `readerVersion` to `driveRunUnderLease`, and `isAvailable` as `engineAvailable`. Call `close()` in `finally`.
- **Refusals.** Every refusal code comes **before any reservation and before any list page is opened**:
  - `RPA_SESSION_LOGIN_WALL`, `RPA_SESSION_ACCOUNT_MISMATCH` and `RPA_SESSION_IDENTITY_UNREADABLE` map to auth_expired / logged_out, not attempted (A-Q3). On a mismatch or a login wall, A wipes the stored session with `markRpaSessionReauthRequired` on its restored version, as the runner does.
  - `RPA_IDENTITY_PAGE_NOT_ALLOWED` and `RPA_IDENTITY_PAGE_UNCONFIRMED` are handled the same way: not attempted.
  - `RPA_SALESNAV_READER_MISSING`, `RPA_EGRESS_GUARD_UNAVAILABLE`, `RPA_BROWSER_LAUNCH_FAILED` and `RPA_ISOLATION_UNAVAILABLE` mean the engine is unavailable: not attempted.
- **EngineNotAttemptedError.** `readPage` throws it **only** when the page is already closed before anything was navigated. Every failure after navigation is a page outcome (unknown/page_unconfirmed, or a stop).
- **Disallowed command.** A command that is not an allowed, positioned Sales Navigator URL returns close refused/url_not_allowed with `pageDisposition: 'not_attempted'`, because nothing was navigated.
- **Bounded evaluate.** The default deadline is 10 s (`evalDeadlineMs`). A hung page is closed, and the next `isAvailable()` returns false.
- **Accepted cross-owner edits A makes:**
  - `rpaTaskQueue.ts:62` gets `&& !result.terminal`.
  - `RpaResult` gets `target_visited?: boolean`.
  - `validateTask` refuses `!isAllowedRpaTarget(task.platform, task.target_url)` with `RPA_TARGET_URL_NOT_ALLOWED`, not attempted. The runner already refuses such a target before launch, as terminal.

### 12.5 For B: outcome vocabulary
No new run status or code. Validation failures are unknown/page_unconfirmed. New runner errors:
- **Terminal:** `RPA_TARGET_URL_NOT_ALLOWED`, `RPA_TARGET_REDIRECT_NOT_ALLOWED`, `RPA_IDENTITY_PAGE_NOT_ALLOWED`, `RPA_IDENTITY_PAGE_UNCONFIRMED`.
- **Not attempted:** `RPA_EGRESS_GUARD_UNAVAILABLE`, `RPA_ISOLATION_UNAVAILABLE`.
- **Now terminal, with `target_visited: false`:** `RPA_SESSION_ACCOUNT_MISMATCH`, `RPA_SESSION_IDENTITY_UNREADABLE`, `RPA_SESSION_IDENTITY_UNVERIFIABLE`, `RPA_SESSION_LOGIN_WALL`. A login wall on the target itself is terminal with `target_visited: true`.

Show `RPA_SESSION_IDENTITY_UNVERIFIABLE` as "platform not supported for restored sessions".

### 12.6 Activation note (F10; for F's SESSION-STORE-ACTIVATION.md)
Every platform except `linkedin` is refused `RPA_SESSION_IDENTITY_UNVERIFIABLE`, terminal, **before any browser launch**. Through `rpaPlaywrightRunner` that covers facebook, instagram, twitter/x and reddit. LinkedIn targets are limited to `/feed/update/<id>` and `/posts/<slug>`; profiles (`/in/`) are refused. A platform is activated only once it has an identity probe, a neutral identity page and a target allow-list in `navigationPolicy.ts`.

### 12.7 rpaPlaywrightRunner.ts (VIRALITY-38 RECONCILE SCOPE): every change
1. Imports: `verifyRpaSessionIdentity` is replaced by `RPA_IDENTITY_PROBED_PLATFORMS` and `verifyIdentityOnNeutralPage`; `browserSecurity/navigationPolicy` and `browserSecurity/secureBrowserContext` are added.
2. The lifecycle comment in the header is updated.
3. New `RunnerResult` / `asResult` / `terminalBeforeTarget` helpers.
4. `runRpaScript` refuses two cases before `rpaEnvReady`. Both are terminal with `target_visited: false`, and nothing is launched:
   - a platform without an identity probe or identity page: `RPA_SESSION_IDENTITY_UNVERIFIABLE`;
   - a target that fails `isAllowedRpaTarget`: `RPA_TARGET_URL_NOT_ALLOWED`.
5. `secureLaunchOptions('rpa_linkedin_action')` runs before launch. A failure gives `RPA_EGRESS_GUARD_UNAVAILABLE`, not attempted.
6. `launchBrowser({ purpose: 'rpa-script', playwright, proxy, extraArgs })`: the existing launch site, now with the proxy and switches. `browserLauncher.ts` is unchanged.
7. `browser.newContext({ storageState })` is replaced by `createSecureContext(browser, { purpose, storageState })`. A failure gives `RPA_ISOLATION_UNAVAILABLE`, not attempted.
8. Identity is verified on `RPA_IDENTITY_PAGE[platform]` (`verifyIdentityOnNeutralPage`, isolated world) **before** the target. A login wall wipes the session (login_wall); a mismatch wipes it (account_mismatch); an unreadable identity or an unconfirmed identity page is refused. All are terminal with `target_visited: false`. The old identity check on the target page (old :215-229) is removed.
9. `page.goto(script.targetUrl)` is replaced by `handle.target.navigate` plus `navigationVerdict`. A hop off the allow-list gives `RPA_TARGET_REDIRECT_NOT_ALLOWED`, terminal. A failed navigation gives `RPA_TARGET_NAVIGATION_FAILED:<redacted>`, a definite failure as before.
10. A login wall on the target is now `terminal: true, target_visited: true`.
11. `platform_id` is capped at 200 characters.
12. The local screenshot copy is written only when `RPA_SCREENSHOT_DIR` is set (E-Q5). The old default `tmp/rpa-screenshots` is removed.
13. Error text passes through `redactUrlsInText` (both `unknownOutcome` and the catch path).
14. `finally` also closes the egress proxy.

Launch-site report for the reconcile scope:
- One NEW `launchBrowser(` call site: `browserSecurity/salesNavReaderSession.ts`, the mandated only launch site for the Sales Navigator reader.
- The runner's existing `launchBrowser(` call changed its arguments (proxy and extraArgs).
- No `chromium.launch` or `launchPersistentContext` was added.
- In tests, `browserSecurityAdversarial.test.ts` adds two `launchBrowser(` calls (the secure browser and the control browser).

### 12.8 Other E-owned changes
- `salesNavPlaywrightReader.ts`:
  - needs a `SecureBrowsingTarget`; a raw page gives `RPA_ISOLATION_UNAVAILABLE`;
  - refuses a disallowed command before navigation;
  - checks every hop with `navigationVerdict`;
  - runs the isolated evaluation `{ r, m }`, then `validateWorkerReadJson`, then `validatedToPage`.
  - `readerResultToPage` is kept and now routes through the strict validator. A null result, a loose stop shape or an unknown code is now unknown/page_unconfirmed; before, such results were closed failed/internal_error or url_not_allowed.
- `salesNavReaderScript.ts`: comments only; the reader bytes are unchanged.
- `rpaSessionIdentity.ts`:
  - `observeRpaPageIdentity` and `verifyRpaSessionIdentity` take an isolated evaluator, not a page;
  - new `verifyIdentityOnNeutralPage`.
- `scripts/check-outbound-ssrf.js`:
  - new `browser-goto` patterns: `.goto(<identifier>)` and a dynamic-host template.
  - **Enforced** only in `BROWSER_NAV_ENFORCED`: `backend/services/browserSecurity/**` and the four E-owned rpaWorker files.
  - A hit anywhere else is **report-only**: `--browser-nav-report` lists them, and the default run prints a count. Report-only hits never change the verdict. `KNOWN_OPEN` stays empty, so the existing strict test (`sec91FSsrfScanner`: "no KNOWN OPEN") is unchanged and holds. Widening enforcement to other owners' files is their decision.
  - The one sanctioned `goto` in `secureBrowserContext.ts` carries an `ssrf-ok` reason.
- **FINDINGS for the Control Tower to raise with the owners.** Both are in the virality-38 reconcile scope; neither file is E's. Each navigates a caller-influenced URL with no navigation allow-list and no egress proxy:
  - BROWSER-NAV-2: `backend/services/networkExpansion/rpaDiscoveryHandlers/redditDiscoveryRpa.ts:54`, `await page.goto(input.source_url, ...)`;
  - BROWSER-NAV-3: `backend/services/rpaWorker/redditRpaHandler.ts:49`, `await page.goto(task.target_url, ...)`.
- `lib/salesnav/**`: **unchanged** (extension parity pin intact).

### 12.9 Proof: the adversarial plan and how each test was migrated

All of these pass, each with a failing control: the same attack succeeds against the unprotected path. Suite: `backend/tests/unit/browserSecurityAdversarial.test.ts`, real local Chromium 147 (build 1217, not installed by us). Pages are fulfilled from memory. The proxy's resolver is pinned to 127.0.0.1, which is always blocked. No site is ever contacted.

| Plan | Test | Protected result | Failing control |
|---|---|---|---|
| 9.1 | Object.freeze replaced / Object.prototype polluted | the real leads; `({}).polluted` is undefined in the world | the main world returns the forged lead |
| 9.2 | Document.prototype.querySelectorAll poisoned | the real rows | main world: the forged row |
| 9.3 | JSON.parse forges the member | refused member_mismatch | main world: read |
| 9.4 | accessor trap on the reader global | the real read | main world: the FAKE reader is called |
| 9.5 | fake globals as plain values | the real read | main world: null (denied) |
| 9.6 | Set.prototype.add forges the member | refused member_mismatch | main world: read |
| 9.7 | 302 to 127.0.0.1 / metadata over http / another host / an allowed name that resolves internally | refused url_not_allowed (or unknown for the allowed name); the internal listener sees 0 connections | the unprotected 302 DOES reach the listener |
| 9.8 | img / fetch / WebSocket / beacon / service worker (prototype bypass) / WebRTC | 0 TCP connections, 0 UDP packets, no SW registration | unprotected: the listener is reached, UDP = 4 packets, the SW registers |
| 9.9 | history.pushState divergence | unknown/page_unconfirmed | without pushState the page is read |
| 9.10 | 10,000 rows, a 5 MB name, an oversized evaluation, a 100-deep result | bounded: leads <= the reservation, name <= 200; oversized and too_deep are refused | small and shallow equivalents are accepted |
| 9.11 | malformed rows | only well-formed leads; no /sales/ URL, bad degree or bad date | (clean rows are read; per-lead drop goes through fromWire, unchanged) |
| 9.12 | page copies cookies / storage into the DOM | the HttpOnly session cookie appears nowhere in result or logs | the cookie IS in the context and the script DID run |
| 9.13 | renderer busy-loop | unknown within the deadline; page closed | without the loop the page is read |
| 9.14 | popup | closed | unprotected: the popup stays open |
| 9.15-9.17 | runner: wrong account / unreadable / unverifiable / target off the list | `rpaSessionIdentity.test.ts` (browser double; the target-never-requested claim is asserted from the navigation log) | the bound member gives identity page THEN target, and the steps run |
| 9.18 | two organizations | distinct contexts; A's cookie is absent in B | present in A |
| 9.19 | parity with the extension-equivalent read | equal leads | a different fixture gives different leads |
| launch site | `openSalesNavReaderSession` | a wrong member is refused; the list is never requested | the right member reads the list after the identity page |

Mutation controls on `rpaPlaywrightRunner.ts`, each restored byte-identical from a copy, never git stash:
- **M1:** navigating the target before identity: `rpaSessionIdentity.test.ts` gives 3 failed.
- **M2:** identity refusals made non-terminal: 9 failed.

Scanner control: a `page.goto(url)` planted in an enforced file makes the whole-repo guard FAIL; with it removed, the guard passes (`browserSecurityNavigationPolicy.test.ts`).

**Stated limitation (found by 9.8; corrected per security review LOW-MEDIUM 4).** Playwright's `serviceWorkers: 'block'` only overrides `navigator.serviceWorker.register` on the instance, in the main world, so a page can bypass it through `ServiceWorkerContainer.prototype.register`. It is kept as a convenience, not as a boundary. The earlier claim that "the egress proxy refuses the worker script" held in 9.8 only because the test pinned the proxy's resolver to 127.0.0.1. Against a real, reachable allowed host the proxy would have let `/sw.js` through. The boundary is now the **route guard**: `isServiceWorkerRequest` aborts every `Service-Worker: script` fetch and every worker-issued request. Measured: with `serviceWorkers: 'block'`, Playwright also stops ROUTING worker traffic. The bypassed registration fetched `/sw.js` straight to the network (2 proxy CONNECTs, never seen by the guard). The context therefore uses `serviceWorkers: 'allow'`, so that every worker request is routed and aborted. Proof: adversarial 9.8b, with a PERMISSIVE resolver and address rule that allows and reaches the host. No worker is registered and the sink sees 0 connections. Failing control: an allowed XHR from the same page does reach the sink.

**Migration map for the tests that existed at 9b3315b4e.** No assertion was dropped. Each was either restored against the new API or replaced by an equal or stronger one.

| Original (file › test) | Now |
|---|---|
| rpaSessionIdentity › observe: one Me member / two Me members unreadable | same test, through the isolated evaluator, identical expectations |
| › the page PRE-DEFINES the reader global, so it is unreadable (observe null + verify unreadable) | same test name, both exact assertions restored; isolation itself proven by Chromium 9.4 / 9.5 |
| › missing reader / throwing page is unreadable, never a match | same test, plus: no evaluator, and an oversized result |
| › another member: ACCOUNT_MISMATCH, fenced wipe, no step | same test; now also `terminal`, `target_visited: false`, only the identity page visited, isolated world with universal access off |
| › CONTROL: the bound member runs, nothing wiped | same test; also asserts identity page THEN target |
| › no identity: UNREADABLE | same; now terminal, target never requested |
| › unverifiable platform never uses a restored session | same; now refused before any launch (`mockLaunch` not called) |
| rpaTenantSessionStore › exactly that storageState | exact `toEqual` of the full context options: storageState plus the policy options |
| › login wall: definite failure, wipe | same assertions, plus `terminal: true, target_visited: true` |
| salesNavPlaywrightSynthetic › readerScript null gives READER_MISSING | same assertion (with the secure target) |
| › pure mapping: stops | stops now carry the reader's exact shape (`stopOf`). The loose shapes the old table accepted (no version, OFF_LIST, null) moved to a new STRICTER test: unknown/page_unconfirmed, never a stop |
| sec91FSsrfScanner › no KNOWN OPEN | **unchanged** (restored byte-identical from 9b3315b4e) |

---

### 12.10 check:ssrf browser-runtime rules (security review LOW 6) and FINDINGS
- `browser-launch-no-proxy` flags a `launchBrowser(` call (including `(deps.launch ?? launchBrowser)(`) whose own argument object has no `proxy:`. It does not flag the no-network purposes `LAUNCH_PURPOSES_WITHOUT_PROXY` (`rpa-env-probe`, `creator-render-soak`).
- `browser-context-outside` flags a `.newContext(` outside `createSecureContext`.
- Both rules use the browser-goto scope rule: **enforced** in the browser-security paths, **report-only** elsewhere (`--browser-nav-report`). `KNOWN_OPEN` stays empty, and the `sec91FSsrfScanner` strict test is unchanged. `browserLauncher.ts` is unchanged; the launcher-side mandatory proxy is proposal 13.3.
- Proof: unit cases, plus an end-to-end failing control (an unproxied launch and a bare `newContext` planted in an enforced file FAIL the guard).

**FINDINGS** for the Control Tower to raise with the owners (all are outside E's ownership, and the reddit pair is in the virality-38 scope):
| id | site | what |
|---|---|---|
| BROWSER-NAV-2 | `backend/services/networkExpansion/rpaDiscoveryHandlers/redditDiscoveryRpa.ts:54` | `page.goto(input.source_url)`: no navigation allow-list |
| BROWSER-NAV-3 | `backend/services/rpaWorker/redditRpaHandler.ts:49` | `page.goto(task.target_url)`: no navigation allow-list |
| BROWSER-RT-1 | `backend/services/ads/adsAcquisitionRunner.ts:41`, `:45` | `launchBrowser({ purpose: 'ads-acquisition' })` without proxy; bare `newContext()` |
| BROWSER-RT-2 | `backend/services/networkExpansion/rpaDiscoveryHandlers/redditDiscoveryRpa.ts:50`, `:51` | unproxied launch; bare `newContext()` |
| BROWSER-RT-3 | `backend/services/rpaWorker/redditRpaHandler.ts:44`, `:45` | unproxied launch; bare `newContext()` |

### 12.11 Identity from the server's bytes (security review MEDIUM 2)
| Where | Trusted source | DOM-derived member (isolated world) |
|---|---|---|
| neutral identity page (runner + `openSalesNavReaderSession`) | `memberFromServerBytes(nav.serverBytes)`: `<code>` bootstraps of the main document body plus voyager `me` response bodies captured with `context.on('response')` | refuse-only. A missing server member, or a disagreeing DOM member, makes the identity UNREADABLE |
| each Sales Navigator list page | the same, per navigation | refuse-only. A disagreeing DOM member gives unknown/page_unconfirmed; a server member other than the acting member gives MEMBER_MISMATCH |

The reader script runs in a Node `vm` context with no DOM and no page. It gets only a minimal document whose `querySelectorAll('code')` returns the server's texts, so the rule is the reader's (there is no second parser). Scripts in the served bytes never run. Proof:
- `browserSecurityServerIdentity.test.ts` (pure);
- adversarial 9.20 (a list page whose DOM is rewritten to the acting member is never read; the control shows the isolated-world DOM read IS fooled);
- adversarial 9.21 (a forged identity page: `openSalesNavReaderSession` returns UNREADABLE and the list is never requested);
- `rpaSessionIdentity.test.ts` "review MEDIUM 2" (the runner: UNREADABLE, terminal).

UNVERIFIED live: whether LinkedIn inlines the `Me` bootstrap in the document, serves it as a voyager `me` XHR, or neither. With neither, identity is unreadable, which fails closed and is terminal.

### 12.12 Every frame, one page (security review MEDIUM 3)
- `guardVerdict` (`secureBrowserContext.ts`) applies the **navigation** allow-list to EVERY `isNavigationRequest()`, in the main frame and in every iframe. An iframe pointed at `/in/<profile>` (an allowed host, not an allowed navigation) is aborted (adversarial 9.22; the control: unprotected, the profile is requested).
- Every request whose `req.frame().page()` is not THIS context's one page is aborted, so a popup's very first request never leaves (9.14 now asserts that the popup URL never appears in what left the browser). A request with no frame, such as a worker's, is aborted too.
- **Inherent, stated:** a page script on an allowed page can always `fetch`/XHR any allowed host (`www.linkedin.com`, `*.licdn.com`) **with the session cookies**. The guard and the proxy allow those hosts by design, because the page needs them. A hostile script running on LinkedIn's page can therefore act as the logged-in member against LinkedIn's own API (read, view, message), whatever this boundary does. The boundary only guarantees that such traffic never leaves LinkedIn's hosts, and that **our** results never trust it: the identity comes from the server's bytes, and the data is bounded by the validator. The residual risk is accepted only because the worker visits LinkedIn's own pages, nothing else, read-only for Sales Navigator.

### 12.13 The adversarial suite in CI (security review LOW-MEDIUM 5; for the CI owner)
`browserSecurityAdversarial.test.ts` **fails** (it does not skip) when `CI=true` and no Playwright Chromium is installed (`chromiumRequirement`). Locally, without CI, it skips with a log line.

**Status (updated 2026-11-29, Agent F round 4b, Agent E finding E-5):** the job below EXISTS in `.github/workflows/browser-runtime-lifecycle.yml` as `browser-security-adversarial` (added by Agent E in 6cadaecba; it also runs `salesNavPlaywrightSynthetic`, and since round 4b `qaGMaliciousPageChromium`, `rpaSessionIdentity` and `browserSecurityCiWorkflow`). It runs only on workflow dispatch and on pushes to `ci-only/browser-runtime/**`, and it has **never run** (no such push or dispatch has been made). `browserSecurityCiWorkflow.test.ts` pins its shape. The block below is the original proposal, kept for the record:
```yaml
  browser-security-adversarial:
    name: Browser security adversarial plan (real Chromium, synthetic pages)
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
        with: { persist-credentials: false }
      - uses: actions/setup-node@v4
        with: { node-version: '22' }
      - run: npm ci --legacy-peer-deps
      - name: Install the Playwright Chromium (the suite FAILS without it under CI=true)
        run: npx playwright install --with-deps chromium
      - name: Adversarial plan + browser-security units
        env: { CI: 'true' }
        run: >
          node ./node_modules/jest/bin/jest.js --runInBand --ci
          backend/tests/unit/browserSecurityAdversarial.test.ts backend/tests/unit/browserSecurityEgressProxy.test.ts
          backend/tests/unit/browserSecurityNavigationPolicy.test.ts backend/tests/unit/browserSecurityPageReadResult.test.ts
          backend/tests/unit/browserSecurityIsolatedEval.test.ts backend/tests/unit/browserSecurityServerIdentity.test.ts
```
- The suite contacts no site. Fixtures are fulfilled from memory, the proxy resolver is pinned to loopback, and the control browser resolves no name. It still needs no `--network none`.
- Its triggers should include pull requests that touch `backend/services/browserSecurity/**`, `backend/services/rpaWorker/{salesNavPlaywrightReader,salesNavReaderScript,rpaSessionIdentity,rpaPlaywrightRunner}.ts` or `lib/salesnav/**`. That is an owner decision; today the workflow runs on dispatch and `ci-only/browser-runtime/**` only.
- The Linux run also measures the sandbox variant of section 13.4 once Option A lands.

### 12.14 Wiring (security review LOW 7)
**Status (updated 2026-11-29 @ 69eefa570, Agent F round 4b, E-5): both pieces are now wired.** `submitPage` calls `validatePageEnvelope` (`backend/services/salesNav/loop.ts:38,296`, one envelope rule for both engines; a failure closes the page unknown/page_unconfirmed), and the worker dispatch reaches `openSalesNavReaderSession` through `workerDispatch/salesNavReaderSessionPort.ts` / `salesNavDispatchWiring.ts`, loaded only when `OMNIVYRA_BROWSER_RUNTIME=worker` AND `SALESNAV_WORKER_DISPATCH_ENABLED` is exactly `'true'` (default off; `backend/workers/main.ts:126`). Nothing is active for Sales Navigator in Production: the legal switch, TPIG off and the dispatch flag each keep it closed, and none of this code is deployed. The original text, kept for the record (it described the phase-3 head):

Two pieces were built and tested but had **no production caller** at the phase-3 head:
- `validatePageEnvelope` is not yet called by the shared `submitPage`. B wires it with the diff in 12.2, which the Control Tower has sent to B. Until then only the worker enforces the envelope; the extension path does not.
- `openSalesNavReaderSession` is not yet called by the worker dispatch. A wires it per 12.4, and until then no Sales Navigator page is read by the worker at all.

Nothing in this contract is active for Sales Navigator in Production until both land.

### 12.15 Page-visible secrets in lead text; error-text redaction (security review LOW 8)
- **Stated limit.** A hostile page can write any value it can read into a row's text: non-HttpOnly cookies such as `JSESSIONID` (LinkedIn's CSRF token, `ajax:<digits>`) and `localStorage`. That value then flows into `headline` / `title` / `company_name` / `location` (<= 300 characters each) and is stored as lead evidence. Adversarial 9.12 asserts this, so the limit cannot change silently.
- What the boundary guarantees:
  - the HttpOnly session cookie (`li_at`) is unreadable by page scripts **and by our own isolated world**;
  - no cookie value reaches diagnostics, logs or error text;
  - every field is bounded by the schema.
- **Decision:** document the limit; do **not** add a worker-only rejection. Register E-Q2 binds both engines to ONE per-lead rule (`fromWire`), so a worker-only token filter would make the engines diverge.
  - Proposal for the `ingestAdapter.fromWire` owner (shared, both engines): drop and count a text field whose value matches `/\bajax:\d{10,}\b/` or contains a run of 40 or more base64url characters with no whitespace. This is an owner decision because it changes stored evidence for both engines.
- `redactUrlsInText` now also redacts URLs **without a scheme** (`host.tld/path`, `//host/path`). A token-like **path** segment (`/checkpoint/challenge/<token>`, `/sales/lead/<id>,<search>,<token>`) becomes `:redacted`. Route words, numeric ids and `urn:` segments are kept. Unit cases cover both, each with controls.

### 12.16 Robustness fixes (security review LOW 9)
- **Egress proxy.** Every resolved address is tried in order. Each address is checked first: any blocked one refuses the whole host. When an upstream connect errors or times out, the proxy moves to the next address. When none connects, the **client socket is closed** (502), not left hanging.
- **IPv6 transition ranges.** `lib/security/ssrfGuard.isBlockedIp` (not E's file) does not cover NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), 6to4 (`2002::/16`), Teredo (`2001::/32`), documentation (`2001:db8::/32`), discard (`100::/64`) or site-local (`fec0::/10`). The proxy refuses them via `isBlockedEgressAddress`. The same ranges are **proposed to the ssrfGuard owner**, so `safeFetch` gets them too.
- **Transient identity failure.** A transport failure on the neutral identity page (no response, HTTP >= 400, a URL that changed, or an unreadable body) is `RPA_IDENTITY_PAGE_UNCONFIRMED` with `target_visited: false` and **no `terminal` flag**. It is retryable, because only the neutral page is revisited. An identity that was READ and is wrong or absent stays terminal (`RPA_SESSION_ACCOUNT_MISMATCH`, `RPA_SESSION_IDENTITY_UNREADABLE`). For `openSalesNavReaderSession` the same code is a not-attempted refusal, so A retries on the next claim.
- **`url_diverged` in the runner.** When the page URL changes after load (pushState), the steps run only if the new page is still an allowed action target. Otherwise the result is `RPA_TARGET_URL_DIVERGED`, a definite failure before anything is touched.

Tests (each with a control):
- `browserSecurityEgressProxy.test.ts`: tries all addresses, upstream timeout closes the client, the transition ranges;
- `rpaSessionIdentity.test.ts`: transient vs terminal, url_diverged.

### 12.17 Re-review follow-ups
- **LOW 1, mismatch before conflict.** When the SERVER member exists and differs from the bound/acting member, the result is the mismatch, checked **before** any DOM reconciliation. On a list page that is MEMBER_MISMATCH; on the neutral page it is `RPA_SESSION_ACCOUNT_MISMATCH`, which triggers the fenced wipe. A forged DOM can therefore never turn an account_mismatch wipe into a terminal UNREADABLE with no wipe. The conflict outcome remains only where the server IS the acting member but the DOM claims another. The 9.20/9.21 expectations moved to the stronger mismatch outcome. Test: server = another member, DOM forged to the bound one: mismatch plus the fenced wipe (`rpaSessionIdentity.test.ts`).
- **LOW 2, redaction cost.** `redactUrlsInText` cuts its input to the first line and at most `REDACT_INPUT_MAX_CHARS` (2,000) BEFORE the URL scan. The scan is super-linear on long host-like runs; 40k characters had taken 3.4 s on the event loop. A timing-bounded test covers 40k host-like characters, a 35k-character URL and a 1 MB line, each under 250 ms. Failing control: the same test against the previous implementation fails.
- **LOW 3, voyager "me" capture.** Only `https://www.linkedin.com/voyager/api/me[...]` (default port) counts as server identity (`isVoyagerMeResponseUrl`). Another allowed host, such as a `*.licdn.com` CDN that could serve attacker-controlled JSON, `linkedin.com` without `www`, another port or http never does. Unit cases cover the accepted URL (control) and eight refused ones.
- **LOW 4, bounded identity work.** Before any `JSON.parse`, a server text is a candidate only if it is <= 2,000,000 characters (the reader's per-block cap) and mentions `fsd_profile` (the reader's own pre-filter). Candidates total at most 4,000,000 characters. The reader's `readMemberUrn` then runs **inside the vm with a 1 s CPU timeout**, and a timeout is no identity (unreadable), never a member. Tests: an oversized block is ignored (control: the same record under the cap is read), 50 x 1 MB decoys are skipped, and a pathological body is bounded in time.
- **Item 5, CI (reconcile-adjacent change).** The `browser-security-adversarial` job is now IN `.github/workflows/browser-runtime-lifecycle.yml` (created in this programme). It was appended; nothing else in the workflow changed.
  - It installs Chromium with `npx playwright install --with-deps chromium`.
  - It then runs the adversarial plan, the browser-security unit suites and `salesNavPlaywrightSynthetic` with `CI=true`, so a missing browser fails.
  - Triggers are unchanged: dispatch and `ci-only/browser-runtime/**` pushes.
  - `browserSecurityCiWorkflow.test.ts` pins the job: install before run, `CI=true`, no persisted credentials, no secrets. Failing controls are four copies with one defect each.

## 13. Proposal: OS-level containment of the worker's Chromium (security review MEDIUM 1)

Owners: `Dockerfile.worker` and `backend/services/browserRuntime/browserLauncher.ts` belong to the virality-38 reconcile scope, the file owner and the product owner. **E does not edit either file.** The diffs below are proposals.

### 13.1 Option A (recommended): non-root user + Chromium's own sandbox
Chromium's sandbox needs either unprivileged user namespaces (the default "namespace sandbox") or the setuid helper; Playwright's builds use the namespace sandbox. On Debian bookworm, unprivileged user namespaces are enabled by default (`kernel.unprivileged_userns_clone=1`). Whether Railway's container runtime permits `clone(CLONE_NEWUSER)` is **UNVERIFIED** and must be measured. The soak step in 13.4 does that.

`Dockerfile.worker` (production stage), proposed diff:
```diff
 RUN apt-get update \
  && apt-get install -y --no-install-recommends tini \
  && rm -rf /var/lib/apt/lists/*
+
+# Run as an unprivileged user so Chromium can keep its sandbox (it refuses to sandbox as root) and a renderer
+# escape does not run as root. The Playwright browser cache must be readable by this user.
+RUN groupadd --system --gid 10001 omnivyra \
+ && useradd --system --uid 10001 --gid omnivyra --home-dir /home/omnivyra --create-home omnivyra
+ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

 # Copy compiled output from builder
 COPY --from=builder /app/dist ./dist
```
The Chromium install line moves after `ENV PLAYWRIGHT_BROWSERS_PATH`, so the browser lands in `/ms-playwright`, not `/root/.cache`:
```diff
-RUN npx playwright install --with-deps chromium \
+RUN PLAYWRIGHT_BROWSERS_PATH=/ms-playwright npx playwright install --with-deps chromium \
+  && chmod -R a+rX /ms-playwright \
   && rm -rf /var/lib/apt/lists/*
```
At the end of the stage:
```diff
+RUN chown -R omnivyra:omnivyra /app
+USER omnivyra
 ENTRYPOINT ["/usr/bin/tini", "--"]
 CMD ["node", "dist/backend/workers/main.js"]
```

`browserLauncher.ts` (`buildLaunchOptions`), proposed diff. The sandbox is on unless the process runs as root, and a root process refuses to launch unless the owner explicitly opts back in:
```diff
+const runningAsRoot = typeof process.getuid === 'function' && process.getuid() === 0;
   return {
     headless: true,
-    chromiumSandbox: false,
+    // Chromium refuses its sandbox as root. Sandbox ON for a non-root worker; root only with the explicit,
+    // audited opt-out (OMNIVYRA_BROWSER_ALLOW_UNSANDBOXED_ROOT=true), otherwise the launch is refused.
+    chromiumSandbox: !runningAsRoot,
```
In `launchBrowser`, before `chromium.launch`:
```diff
+  if (runningAsRoot && process.env.OMNIVYRA_BROWSER_ALLOW_UNSANDBOXED_ROOT !== 'true') {
+    throw new BrowserRuntimeRefusedError('unsandboxed_root', opts.purpose);
+  }
```
- **Environment scrub (required with A).** Chromium is launched with an environment limited to `PATH`, `HOME`, `TMPDIR` and `LANG`, through Playwright's `env` launch option, so a compromised renderer or a browser child never inherits the worker's secrets (Supabase service key, Redis URL, encryption keys). `browserLauncher.ts` (`buildLaunchOptions`), proposed:
```diff
+const BROWSER_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG'] as const;
+const browserEnv = () => Object.fromEntries(BROWSER_ENV_KEYS.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k] as string]));
   return {
     headless: true,
+    env: browserEnv(),
```
  The soak test is item 5 of 13.4.
- If user namespaces are unavailable on Railway, Chromium fails to start with `No usable sandbox!`. Then use the setuid helper (`chrome-sandbox`, owned by root with mode 4755; Playwright's headless shell does not ship it, so it must be added), or take Option B.
- A seccomp profile is not needed for Option A: Chromium installs its own seccomp-bpf filter inside the sandbox. If Docker's default seccomp profile blocks `clone(CLONE_NEWUSER)` (it does unless the kernel allows unprivileged user namespaces), local soak runs need `--security-opt seccomp=unconfined` **only to measure**. Never ship that.

### 13.2 Option B: OS-level egress filtering for the browser process
This is for when the sandbox cannot be enabled. The renderer is then still unsandboxed, but it can only reach the egress proxy:
- Run Chromium as a dedicated uid (`omnivyra-browser`), launched via `sudo -u` or a small setuid-less spawner. Install `iptables`/`nftables` rules: `-m owner --uid-owner omnivyra-browser` may only reach `127.0.0.1:<proxy port>`, and everything else is REJECTed.
- This needs `CAP_NET_ADMIN` at container start. Railway does not grant it (UNVERIFIED), so Option B is feasible only on a runtime that does. It does **not** protect the worker env from a root renderer, because the env is readable from `/proc/<pid>/environ` of the same uid. The browser therefore must also run with a scrubbed env, which `launchBrowser` would pass through Playwright's `env` option: `{ PATH, HOME, TMPDIR, LANG }` only.

### 13.3 Option C (REQUIRED, together with A): launcher-side mandatory proxy
In `browserLauncher.launchBrowser`, refuse a launch whose `purpose` is not on an explicit no-network list (`rpa-env-probe`, `creator-render-soak`) unless `opts.proxy` is set. The `check:ssrf` launch rule (section 12.10) is the static half of this. The runtime half belongs in the launcher:
```diff
+const NO_NETWORK_PURPOSES = new Set(['rpa-env-probe', 'creator-render-soak']);
 export async function launchBrowser(opts: LaunchBrowserOptions): Promise<Browser> {
   const decision = browserLaunchDecision();
   ...
+  if (!opts.proxy && !NO_NETWORK_PURPOSES.has(opts.purpose)) {
+    throw new BrowserRuntimeRefusedError('egress_proxy_required', opts.purpose);
+  }
```
Option C is **REQUIRED alongside A**: the sandbox limits what a renderer exploit can do, while C limits where every browser can connect. It breaks today's unproxied launches (`ads-acquisition`, `reddit-discovery`, `reddit-rpa`; section 12.10 findings) until their owners move to `secureLaunchOptions`. The owner has to schedule that migration; it is not optional.

### 13.3a What Option A still leaves (stated)
Even with A, the env scrub and C in place:
- **Two bugs still reach uid `omnivyra`.** A renderer exploit plus a sandbox escape (two bugs, the usual Chromium full chain) runs as the worker's own uid `omnivyra`. It is no longer root, but it can still read everything the worker process can (`/app`, the worker's open files) and signal the worker.
- **Without the scrub, `/proc/<worker pid>/environ` is readable.** Same uid means the escaped process can read the worker's environment, secrets included, from procfs. The scrub only keeps secrets out of the browser's OWN env. Closing the procfs read needs the browser under a different uid (Option B's dedicated user) or `hidepid`, which Railway likely does not offer (UNVERIFIED).
- **Without B or C, egress is unfiltered.** An escaped process opens raw sockets: the proxy is a cooperating in-process control and does not stop native code. Only B (kernel egress rules by uid) stops it. C only guarantees that every launch is configured to use the proxy.

### 13.4 How to test it in the Linux soak (`.github/workflows/browser-runtime-lifecycle.yml`, CI owner)
New REQUIRED variant `sandboxed-nonroot`, run on the image built from the Option A Dockerfile:
1. `docker run --rm $LIMITS --entrypoint id "$IMAGE"` must print `uid=10001(omnivyra)`.
2. **Sandbox check by `/proc`, not CDP.** `Browser.getVersion` says nothing about the sandbox, so that check is dropped. After a page has loaded, the harness lists the browser's renderer processes (`/proc/*/cmdline` containing `--type=renderer` and the launch's `--omnivyra-browser-id=<id>` marker) and, for each:
   - reads `/proc/<pid>/uid_map`. The **identity map** (`0 0 4294967295`) means the renderer is in the HOST user namespace, so it is NOT sandboxed. A namespace-sandboxed renderer shows a non-identity map (its own user namespace);
   - reads `/proc/<pid>/status` and expects `NoNewPrivs: 1`, plus `Seccomp: 2` (filter mode).
3. **Failing control, required in the same run.** The same harness and image, launched with `chromiumSandbox: false`, must show the identity `uid_map` for its renderers. If the control does NOT show the identity map, the check itself is broken and the job fails. If the sandboxed variant shows the identity map, the variant fails.
4. Launch/close cycles under `--pids-limit` as today, so the sandbox's extra processes are inside the pid budget.
5. **Env scrub check.** Read `/proc/<renderer pid>/environ` and `/proc/<browser pid>/environ`. Neither may contain any key except `PATH`, `HOME`, `TMPDIR` and `LANG`, and in particular no `SUPABASE_` / `REDIS_` / `ENCRYPTION_` key. Failing control: the same launch without the `env` option shows the worker's keys.
6. The Railway check is owner-run: deploy the image to a staging service and run `node -e "require('child_process').execSync('unshare -U true')"`. Exit 0 means user namespaces are available and Option A works there.
