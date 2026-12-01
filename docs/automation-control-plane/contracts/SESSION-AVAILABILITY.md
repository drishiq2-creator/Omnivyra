# SESSION-AVAILABILITY contract (extension heartbeat + operational health)

Owner: Agent D (Runtime Control Tower programme). Status: **PHASE 3 IMPLEMENTED (local, not pushed)** on the
no-migration path decided in the register (D-Q1..Q4). Section 0 is the binding as-built record; sections 1-9 are the
phase-1 analysis and proposal, kept for the evidence, and are superseded by section 0 where they differ. Baseline: server 9b3315b4e, extension e94edbc. Readers: Agent B (engine eligibility),
Agent A (worker availability analogue), Agent C (entitlement is a separate input), Agent F (migration review).

The one rule this contract exists for: **a heartbeat proves only that a signed, member-checked request arrived.
It is not proof of provider (LinkedIn) authentication, of the bound member, or of eligibility.** Every consumer
reads those as separate fields.

## 0. As built (phase 3, 2026-11-29) - this section wins over the proposal below

**Server (`C:/tmp/wsD2`)**
- `backend/services/extensionHeartbeat.ts` - coalescing in memory (per table function; LRU 5 000) + a conditional
  UPDATE on the existing writer's key (user, org, product) `.or(last_seen.is.null, last_seen.lte.<now-30s>,
  expires_at.lt.<token expiry>)`; 0 rows -> existence select -> 'coalesced' or INSERT (tenant cap 200 new rows per
  company per process-hour -> 'suppressed'); a 23505 on the deterministic token -> 'coalesced'. NO upsert by
  session_token. The update no longer carries `.limit(1)`. Outcomes: updated | inserted | coalesced | suppressed |
  legacy_fallback | failed. Never throws; callers unchanged (fire and forget).
- Token expiry: the row's EXISTING `expires_at` (a +24 h placeholder nobody read) now records the signed token's
  `expiresAt`. It only moves later inside the window (a flood alternating tokens cannot defeat coalescing); after the
  window the writing token's expiry is recorded. **20270315000050 stays unused** - no column was needed (version is not
  captured; `capability.version` is null = unknown; the route still enforces the minimum version).
- `backend/services/sessionAvailability/windows.ts` - the one windows table; budget 60 + 10 + 30 = 100 < 120 s (tested).
- `backend/services/sessionAvailability/heartbeatRows.ts` - THE heartbeat-row read (tenant-scoped, 500 cap +
  `truncated`, column-missing fallback, zoneless = UTC).
- `backend/services/sessionAvailability/sessionAvailability.ts` - `eligibilityFor({organizationId, memberId, mode})`
  (D -> B, the only extension-engine input) and `readSessionAvailability({organizationId, memberId, mode|policy})`
  (every heartbeat session with separate fields + ONE Playwright entry composing A's `WorkerAvailabilityPort` - local
  interface, default `WORKER_AVAILABILITY_NOT_WIRED` until A's `workerHealthRuntimeAvailability()` lands - and the
  tenant session port). Extension check order: online for the mode -> product 'salesnav' -> (unattended) known token
  expiry > now + 15 min -> bound to exactly the member -> membership + company active NOW (checkExtensionMembership,
  lazy import). Reasons: presence_unreadable | no_live_session | not_fresh_for_mode | product_not_salesnav |
  token_expiring | token_expiry_unknown | binding_unreadable | member_mismatch | membership_revoked | membership_unknown.
- **Round 4 (2026-11-29, owner rule) - read with section 10:** `providerAuth` here stays REPORTED and is still not an
  ASSIGNMENT gate; provider authentication is now an EXECUTION gate at each engine's first provider operation, from
  evidence obtained for that operation (never from this read, never from a heartbeat).
- **Change from the proposal (A-5):** `providerAuth` is REPORTED, never a gate. Gating on a recent `auth_expired`
  would refuse the very resume that follows the customer signing in again (nothing can prove the new login before a
  page read); the engine detects the login wall itself and pauses resumably. It is 'unknown' unless the member's latest
  run proved it within 30 min (`page_accepted` / `auth_expired_report`); the heartbeat never sets it.
- `salesNavEngineSelection.ts` - `extensionSessionsPresence` body only: an adapter over `readHeartbeatRows` (+ one
  import line). B switches `evaluateEngineEligibility` / `unattendedPresence` to `eligibilityFor`.
  Its now-dead `missingColumn` helper was removed (the only line outside the body, besides the import); `heartbeatIso`
  stays exported there (tests import it) and is duplicated in heartbeatRows.ts - B may dedupe.
- `platformHealthService.ts` (register D-Q3) - the alive-session read is `.or(product.is.null,
  product.eq.linkedin_engagement)` with the PGRST204/42703 fallback.
- 429 per-session limiting: DEFERRED (register). Lease renew / pause / close are never limited.

**Extension (`C:/tmp/ext-wsD`)** - `background/serviceWorker.js` (POLL_TIMING, omvxPollCadence, single-flight
`pollCommands`, `startupPoll`, alarms only if absent), `core/apiClient.js` (fetchCommands status + Retry-After; full
jitter on the retry delay), `background/li15Worker.js` (Retry-After on signedPost, idle /runs/open status,
`salesNavHoldsWork`). The v15 command poll is NOT gated (it keeps its own route-recheck rule).

---

## 1. What exists today (file:line, baseline)

### 1.1 Writers - one function, three call sites, no throttling

| Site | Line | When | Product |
|---|---|---|---|
| `backend/services/extensionHeartbeat.ts` `recordExtensionHeartbeat` | :72-87 | update `last_seen, updated_at` by (user_id, org_id[, product]) :47-52; if 0 rows, INSERT a row with deterministic `session_token = heartbeat:<user>:<org>[:<product>]` :56-66; on PGRST204/42703 falls back to the product-less write :80-83 | `heartbeatProduct()` :37 - only from the verified token |
| `pages/api/extension/commands.ts` | :115 | `session.product === 'salesnav'` and SN legal switch exactly 'true' | salesnav |
| `pages/api/extension/commands.ts` | :140 | every engagement/legacy poll past the capability-version check | linkedin_engagement / null |
| `backend/apiHandlers/salesNav/extensionRoutes.ts` `authed()` | :108-111 | EVERY signed SN call of an active (non report-only) session while legal cleared: /bind, /runs/open, /status, /next, /pages, /lease claim+renew | salesnav (or null) |

Each write is 1 PostgREST round trip (update) plus 1 more on first sight (insert). There is no per-session,
per-tenant or per-process limit. The write is fire-and-forget (`void`), so a slow DB is invisible to the route but
still costs a connection.

Estimated write rate per Sales Navigator session (code reading, not measured):
- idle, product-aware server: 1-min `commandPoll` alarm -> `/commands` (1 write) + `salesNavTick` -> `/runs/open`
  (1 write) = ~2/min; see 1.6 for a probable doubling on service-worker wake.
- during a run: `/runs/open` + lease renew every 30 s (`li15Worker.js:793`, keeper `:1168`) + `/next` + `/pages`
  per page (pace 20 s, `li15Worker.js:70`) = ~6-10/min.
- on top of each request: one `extension_request_nonces` insert (replay store, `extensionSessionService.ts:127-198`)
  and one membership + company read (`extensionAuthMiddleware.ts:203-211`).

### 1.2 Readers

| Reader | file:line | Reads | Problem |
|---|---|---|---|
| `extensionSessionsPresence` | `backend/services/automationControlPlane/salesNavEngineSelection.ts:101-125` | org rows with `last_seen >= now-600s`, `order last_seen desc limit 50` -> `{userId, product, lastSeenAt}` | conflates: a row in the window is "live"; membership revocation, binding, version, provider auth are not part of it; `limit 50` can cut off the bound member's row in a large org; future timestamps pass the interactive window |
| `unattendedPresence` | `governanceExecutionPolicy.ts:36-50` | narrows the above to `lastSeenAt` within 120 s and not in the future | correct narrowing; still on the conflated base |
| `evaluateEngineEligibility` | `salesNavEngineSelection.ts:186-219` | for each live row: product === 'salesnav', then `binding.memberFor(user)` === run member | eligibility is computed from presence + binding only |
| `platformHealthService` | `backend/services/platformHealth/platformHealthService.ts:256-270` | any org row in 10 min -> marks EVERY browser-capable inbox platform 'connected' | **product-blind**: a Sales-Navigator-only package makes the engagement badge 'connected' (not owned by D - proposal 6.3) |
| `detectChromeExtensionInstalled` | `backend/services/featureCompletionService.ts:310-330` | any row ever | sticky "installed" - correct by design, unaffected |

### 1.3 Schema (`supabase/_schema/baseline.sql:14869-14883` + 20270315000030)

`id uuid pk, user_id uuid, org_id uuid, session_token text UNIQUE, sync_mode, polling_interval,
last_seen timestamp WITHOUT time zone, created_at, updated_at, expires_at timestamp (default now()+30d),
CHECK valid_expiry expires_at > created_at`; indexes token (unique), (org_id,user_id,created_at desc), expires_at;
trigger `update_updated_at`; RLS on, client privileges revoked by 20270111000002 (service_role only writer).
20270315000030 (NOT applied anywhere) adds `product text NULL CHECK (NULL | 'salesnav' | 'linkedin_engagement')`
and index (org_id, product, last_seen desc).

Facts that matter for this contract:
- The row is a heartbeat registry, **not** an auth record. Tokens are stateless HMAC tokens
  (`extensionSessionService.ts:53-95`); nothing reads `session_token`/`expires_at` for auth.
- The heartbeat row's `expires_at` is set once at insert (+24 h, `extensionHeartbeat.ts:41,62`) and never moved;
  no reader uses it. The token's real expiry (12 h, `pages/api/extension/redeem.ts:120`) is not stored.
- `last_seen` is UTC wall time in a zoneless column; `heartbeatIso()` (`salesNavEngineSelection.ts:82-88`) reads it
  as UTC. Keep that.
- The only inserter is the heartbeat, so the deterministic token makes the row unique per (user, org, product).

### 1.4 Expiry, revocation, membership, company status

- Token: 12 h expiry checked in `verifyExtensionSessionToken` (`extensionSessionService.ts:88`); unknown product is
  refused (:85); product is bound at redeem (`redeem.ts:126-132`). `pages/api/extension/session.ts:31` still issues
  product-less, nonce-less tokens; they can never sign a request (`extensionAuthMiddleware.ts:157-162`) - inert.
- Revocation = membership: every signed request re-runs `checkExtensionMembership` (active `user_company_roles`
  row AND active company, no platform-admin bypass) - `extensionAuthMiddleware.ts:203-247`, rule in
  `backend/services/extensionMembershipService.ts:51-70`. Denied -> 403 (no heartbeat); lookup error -> 503 (no
  heartbeat); report-only (pause/close/cancel/release) -> no heartbeat (`extensionRoutes.ts:107`).
- Consequence: after a membership removal or company suspension, writes stop at once, but the last row stays "live"
  for up to 600 s (interactive) / 120 s (unattended). **Presence currently routes runs to a revoked session for up to
  10 minutes.** The extension itself signs out on the next definite 401/403 (`core/apiClient.js:309-321`).

### 1.5 Rate-limit infrastructure already in the repo

- `lib/auth/rateLimit.ts` - Redis (Upstash) sliding window, `checkRateLimit(identifier, config)` :261-315, configs
  `{keyPrefix, limit, windowSecs, sensitive?, onRedisFailure?: 'fallback'|'strict'|'closed'}` :164-180, admin
  overrides by keyPrefix :221; used by 33 route files (auth, ai). One Redis MULTI per call. The decision record
  (:1-70) notes the Upstash quota has been exhausted in production before.
- `backend/utils/rateLimiter.ts` - per-process per-platform counter for outbound provider calls; not applicable.
- `lib/platform/distributedLock.ts:68` - SET NX EX pattern, usable for cross-instance coalescing but costs Redis.

### 1.6 Extension cadence, backoff, jitter, restart (extension worktree, e94edbc)

- `background/serviceWorker.js:95-100` alarms: commandPoll 1 min, authRevalidate 1 min (/validate - no heartbeat),
  healthCheck 5 min, leaseCleanup 2 min. `scheduleAlarms()` :206-211 re-creates them; `init()` :104-131 polls once
  immediately; `init()` is called from onInstalled/onStartup :213-214 **and at top level (last line of the file)**,
  i.e. on every service-worker start.
- Inference from code (to confirm with a service-worker trace in phase 2): an MV3 worker idles out after ~30 s, so
  each 1-min alarm usually starts a new worker -> top-level `init()` polls immediately AND the alarm listener
  (:230-231) polls -> two `/commands` calls per tick; `salesNavTick` is single-flight (`li15Worker.js:999` `snBusy`)
  but `pollLegacyCommands` is not. Re-creating the alarm on every start also resets its phase.
- SN package (`serviceWorker.js:771-800`): `/commands` only when the server echoed product-awareness, then
  `salesNavTick` (`li15Worker.js:998`) -> `/runs/open`, lease claim/renew, `/next`, `/pages`.
- Backoff: `core/apiClient.js:329-337` retries thrown errors except `TypeError` (so real network failures are NOT
  retried, aborts are) with 1/2/4 s, **no jitter**; **no handling of 429 or Retry-After anywhere** in
  background/core/shared; 503 is "unconfirmed" in the lease client (`li15Worker.js:837`).
- Restart: lease instance and held pages are memory-only by design (`li15Worker.js:797-805`): a restarted worker
  claims fresh. Legacy guard in `chrome.storage.session` (:753-767). No persisted poll/backoff state.
- Version: every request carries `X-Omnivyra-Extension-Version` (`shared/product.js:48-56`); 1.5 bodies carry
  signed `extension_version` (`li15Worker.js:116`). Server reader `readExtensionVersion` (header first, then body,
  `backend/services/extensionVersionPolicy.ts:59-65`).

---

## 2. Heartbeat write contract (server)

H-1 **Product identity** - only `session.product` from the verified token (unchanged, `heartbeatProduct`). Never a
body, header, query or the extension's self-description. Legacy (absent) = NULL = never Sales Navigator.

H-2 **Write coalescing: at most one write per (user, org, product) per `HEARTBEAT_COALESCE_SECONDS` = 30.**
   - Layer 1 (no I/O): a per-process memo `Map<key, lastWriteMs>` (bounded, e.g. 5 000 entries, LRU evict); a hit
     younger than 30 s returns `'coalesced'` without touching the DB.
   - Layer 2 (cross-instance): the DB write itself is conditional - it changes the row only when
     `last_seen IS NULL OR last_seen < now - 30 s`. With 20270315000050 this is one statement (section 5); without
     it, `update ... .or(last_seen.is.null,last_seen.lt.<cutoff>)`, and on 0 rows an insert with
     `upsert(..., { onConflict: 'session_token', ignoreDuplicates: true })` so an existing fresh row is a no-op, not
     an error.
   - Coalescing **never changes the HTTP response** and never delays the route (still fire-and-forget). The memo is
     stamped only after a successful write (a failed write is retried by the next request).
   - Freshness budget: max staleness of `last_seen` = alarm period 60 s + jitter <= 10 s + coalesce 30 s = 100 s,
     inside the 120 s unattended window. **Changing any of these three numbers requires re-checking this sum.**
H-3 **Tenant-level abuse protection** (writes only, no response change in phase 2a):
   - per org, at most `HEARTBEAT_ORG_INSERTS_PER_HOUR` = 200 new rows per process (insert path only - updates are
     already bounded by H-2 and by one row per user+product); over the cap -> `'suppressed'` + a counter/log line
     (`recordRawCounter`), no write.
   - per session, the request rate itself is NOT limited in phase 2a: the extension has no 429 handling (1.6) and a
     429 on /lease renew would lose a lease. A per-session request limit (`lib/auth/rateLimit.ts`, keyPrefix
     `rl:ext_session`, e.g. 240/min, `onRedisFailure: 'fallback'`, keyed by sha256(hmacNonce)) is phase 2b and ships
     only AFTER an extension release that honours 429 + Retry-After (E-3). Lease renew / pause / close / release must
     be exempt or have a separate, higher budget.
H-4 **Only an active, member-checked, legal-cleared session writes** (unchanged): no write for report-only, 401,
   403, 503, legal stop. The write happens after the signature AND membership check, never before.
H-5 **Capability capture** (needs 050; tolerated absent): the write also records `extension_version` (parsed by
   `readExtensionVersion` - the call sites pass `req`) and `session_expires_at` = the token's `expiresAt`.
   Version is client-stated capability, not identity; it is advisory for eligibility (the route still enforces).
H-6 Outcomes: `'updated' | 'inserted' | 'coalesced' | 'suppressed' | 'legacy_fallback' | 'failed'`. Never throws.
H-7 Call sites keep one line each: `commands.ts:115`, `commands.ts:140`, `extensionRoutes.ts:110` become
   `recordExtensionHeartbeat(session, { table, now, version: readExtensionVersion(req) })`.

## 3. Freshness windows (one table, one module)

| Name | Seconds | Used for |
|---|---|---|
| `HEARTBEAT_COALESCE_SECONDS` | 30 | H-2 |
| `UNATTENDED_FRESH_SECONDS` | 120 | unattended eligibility (B's `UNATTENDED_EXTENSION_LIVE_WINDOW_SECONDS`, unchanged value) |
| `INTERACTIVE_FRESH_SECONDS` | 600 | interactive eligibility (`EXTENSION_LIVE_WINDOW_SECONDS`, unchanged) |
| `STALE_SECONDS` | 3600 | `stale` vs `offline` in the read (display only) |
| `PROVIDER_AUTH_OBSERVATION_SECONDS` | 1800 | how long a provider-auth observation counts (section 4) |
| `CLOCK_SKEW_TOLERANCE_SECONDS` | 5 | a `last_seen` further in the future than this is `unknown`, never fresh (both modes) |

The values move into the new availability module; `salesNavEngineSelection.ts` and `governanceExecutionPolicy.ts`
re-export them (B's file: B makes that change; section 7).

## 4. The availability read (D -> B)

New module `backend/services/extensionAvailability/extensionAvailability.ts` (D owns). One read, separate fields:

```ts
export type Connectivity = 'online' | 'stale' | 'offline' | 'unknown';
export interface ExtensionSessionAvailability {
  readonly userId: string;
  readonly organizationId: string;
  /** 1. connectivity: from last_seen only. */
  readonly connectivity: { readonly state: Connectivity; readonly lastSeenAt: string | null; readonly ageSeconds: number | null };
  /** 2. capability: product from the SIGNED token (via the row); version client-stated (050), null = unknown. */
  readonly capability: { readonly product: 'salesnav' | 'linkedin_engagement' | null;
                         readonly extensionVersion: string | null;
                         readonly meetsSalesNavMinimum: true | false | 'unknown' | 'not_enforced' };
  /** 3. session standing, re-checked at READ time (the heartbeat may predate a revocation). */
  readonly membership: 'active' | 'revoked' | 'unknown';         // checkExtensionMembership(user, org)
  readonly tokenExpiresAt: string | null;                         // 050; null = unknown
  /** 4. provider-account identity: THE binding port (memberBinding.ts), never the heartbeat. */
  readonly providerAccount: { readonly state: 'bound' | 'unbound' | 'unknown'; readonly memberId: string | null };
  /** 5. provider authentication: UNKNOWN unless an observation proves otherwise. The heartbeat is never one. */
  readonly providerAuth: { readonly state: 'unknown' | 'observed_authenticated' | 'observed_logged_out';
                           readonly observedAt: string | null; readonly source: 'page_accepted' | 'auth_expired_report' | null };
}
export interface ExtensionAvailabilityRead {
  sessionsFor(input: { organizationId: string; product: 'salesnav' }): Promise<ReadonlyArray<ExtensionSessionAvailability> | 'unreadable'>;
  /** 6. execution eligibility for one member + mode: a DERIVED field, never stored. */
  eligibilityFor(input: { organizationId: string; memberId: string; mode: 'interactive' | 'unattended' }):
    Promise<{ readonly eligible: true; readonly userId: string; readonly session: ExtensionSessionAvailability }
          | { readonly eligible: false; readonly reason: ExtensionIneligibleReason; readonly sessions: number }>;
}
export type ExtensionIneligibleReason =
  | 'presence_unreadable' | 'no_live_session' | 'not_fresh_for_mode' | 'product_not_salesnav'
  | 'membership_revoked' | 'membership_unknown' | 'member_mismatch' | 'binding_unreadable'
  | 'version_below_minimum' | 'provider_logged_out' | 'token_expiring';
```

Rules:
- A-1 connectivity: `online` iff `0 <= age <= window(mode)` (with skew tolerance); `stale` iff age <= STALE;
  `offline` otherwise; unparseable / future -> `unknown`. Unreadable store -> the whole read is `'unreadable'`
  (never an empty list - "read failure != absence").
- A-2 the presence query is product-scoped and member-reachable: `.eq('org_id').eq('product','salesnav')
  .gte('last_seen', since)` (uses the 030 index), no `limit 50` cut on the product-scoped read (cap 500 + a
  truncated flag that makes `eligibilityFor` answer `presence_unreadable` rather than a false `member_mismatch`).
- A-3 membership is re-checked only for candidate sessions (fresh + salesnav + bound to the member), at most a
  handful of reads per decision. `denied` -> `membership_revoked`; error -> `membership_unknown` (ineligible).
- A-4 provider auth source (no new table): the member's most recent `salesnav_extraction_runs` row
  (`store.ts:225-252`): status `auth_expired` with `last_activity_at` within PROVIDER_AUTH_OBSERVATION ->
  `observed_logged_out`; a run whose `pages_read` advanced with `last_activity_at` within the window and no later
  auth_expired -> `observed_authenticated`; otherwise `unknown`. `/bind` member attestation is NOT authentication.
- A-5 eligibility (extension engine) = connectivity `online` for the mode AND product `salesnav` AND membership
  `active` AND providerAccount `bound` to exactly the run's member AND version not `false` AND providerAuth not
  `observed_logged_out` AND (unattended only) `tokenExpiresAt` either unknown or > now + 15 min. `providerAuth
  'unknown'` does NOT block (it is the normal state before a read; the run pauses `auth_expired`, resumably, if the
  page shows the login wall). Order of checks is fixed so the reason is deterministic.
- A-6 the read never writes, never throws, and is tenant-scoped by the verified `organizationId` only.

Back-compat: `extensionSessionsPresence()` keeps its `ExtensionPresence` shape (B's callers and tests) and becomes a
thin adapter over `sessionsFor` (the function body is D's), adding `lastSeenAt` as today. B switches
`evaluateEngineEligibility` to `eligibilityFor` in its own change.

## 5. Migration 20270315000050 - needed? **Recommended, not strictly required.**

Throttling alone (H-2/H-3) works without a migration (layer 1 + the two-step conditional write). 050 is needed for:
(a) atomic cross-instance coalescing in ONE statement, (b) capability (`extension_version`), (c) `session_expires_at`.
Proposed content (Agent F reviews):
1. `ADD COLUMN IF NOT EXISTS extension_version text NULL CHECK (extension_version IS NULL OR
   extension_version ~ '^[0-9]{1,4}(\.[0-9]{1,5}){0,3}$')`; `ADD COLUMN IF NOT EXISTS session_expires_at timestamptz NULL`.
2. `public.extension_session_heartbeat(p_user uuid, p_org uuid, p_product text, p_version text,
   p_session_expires_at timestamptz, p_min_interval_seconds int) RETURNS text` - SECURITY INVOKER, `SET search_path =
   public, pg_temp`; `INSERT ... VALUES (..., session_token = 'heartbeat:'||...) ON CONFLICT (session_token) DO UPDATE
   SET last_seen = EXCLUDED.last_seen, extension_version = EXCLUDED.extension_version, session_expires_at = ...,
   updated_at = EXCLUDED.updated_at WHERE extension_sessions.last_seen IS NULL OR extension_sessions.last_seen <
   EXCLUDED.last_seen - make_interval(secs => p_min_interval_seconds) RETURNING (xmax = 0)` -> 'inserted' |
   'updated' | 'coalesced' (no row returned). `last_seen` = `(now() AT TIME ZONE 'UTC')` - DB clock, matches the
   zoneless UTC convention. `p_product` validated against the 030 CHECK; `p_min_interval_seconds` clamped 5..300.
3. Grants: `REVOKE ALL ON FUNCTION ... FROM PUBLIC, anon, authenticated` (Supabase default ACL grants EXECUTE to
   them on new public functions) then `GRANT EXECUTE ... TO service_role`; postcondition both ways
   (`has_function_privilege`), plus column-privilege postcondition as 030 does.
4. Depends on 030 (product column + CHECK); preflight refuses if 030 is absent. Rollback drops the function and the
   two columns (no data of value - heartbeat only).
5. Code tolerates 050 absent: PGRST202 / 42883 (function missing) -> the no-migration path; PGRST204 / 42703 ->
   today's legacy path. Same deploy-order rule as 030.
Open: whether production holds `extension_sessions` rows with non-heartbeat tokens for the same (user, org) (an
older auth flow, `modules/extension/database/extension_schema.sql:201-243`). Token-keyed upsert would no longer
refresh them; harmless for presence, but needs a read-only count before apply (not run: no Production).

## 6. Extension-side contract (extension worktree, D owns these lines)

- E-1 single-flight poll: `pollCommands` gets an in-flight guard (module flag + `chrome.storage.session` timestamp
  so a restarted worker within 20 s does not poll again). Removes the double poll of 1.6.
- E-2 alarms: `scheduleAlarms` creates an alarm only when `chrome.alarms.get(name)` returns none (or the period
  changed) - a worker start no longer resets the phase. The immediate poll on `init()` runs only on
  onInstalled/onStartup or when the last successful poll (`chrome.storage.session`) is older than 50 s, after a
  0-5 s random delay.
- E-3 backoff with full jitter for the idle poll (`/commands`, `/runs/open` when no run is active): on network
  failure, 5xx, 503 `retryable`, or 429, skip ticks for `min(15 min, 1 min * 2^n) * random(0.8..1.2)`; honour
  `Retry-After` (seconds or HTTP date, capped 15 min); reset on the first 2xx. State in `chrome.storage.session`
  (survives worker restart, cleared on browser restart = fresh start). `core/apiClient.js:333` retry delay becomes
  `random(0, 2^n s)` and also retries `TypeError` (network) for idempotent GETs only.
- E-4 never backed off: lease renew/release, pause/close/cancel, `/pages` resubmit - safety and outcome paths keep
  their own timers (`SN_LEASE`), so backoff can never lose a lease or an outcome.
- E-5 restart recovery: unchanged lease rule (memory-only instance, fresh claim). After a browser restart the first
  poll is immediate (onStartup), so connectivity returns within ~5 s; an in-progress run resumes through the
  server's lease expiry + fresh claim, never a re-read of an unconfirmed page.
- E-6 version header stays on every request (already true); no product is ever sent as identity.

## 7. Files per repo

Server (`C:/tmp/wsD2`, D owns):
- `backend/services/extensionHeartbeat.ts` - H-1..H-6 (memo, conditional write, RPC with fallbacks, outcomes).
- new `backend/services/extensionAvailability/extensionAvailability.ts` (+ `windows.ts`) - section 3, 4.
- `backend/services/automationControlPlane/salesNavEngineSelection.ts` - `extensionSessionsPresence` body only (adapter).
- `pages/api/extension/commands.ts:115,140` and `backend/apiHandlers/salesNav/extensionRoutes.ts:110` - pass version.
- `supabase/migrations/20270315000050_extension_sessions_heartbeat_coalesce.sql` + `rollbacks/..._rollback.sql`.
- tests: `backend/tests/unit/extensionHeartbeatCoalesce.test.ts`, `extensionAvailability.test.ts` (each refusal
  with its scenario asserted to exist, and a failing control), realschema counterpart for 050 (CI only).
- DONE in this phase: `extensionRoutes.ts` fifth-review F4 (ownership before the version refusal), commit a9bb133ec.

Changes proposed in files D does NOT own (owners make them):
- B: `salesNavEngineSelection.ts` `evaluateEngineEligibility` :186-208 -> call `eligibilityFor(...)` and map its
  reason to `extension:<reason>`; `governanceExecutionPolicy.ts` -> `unattendedPresence` becomes the `mode` argument
  of `eligibilityFor` (keep the export for back-compat; constant re-exported from `windows.ts`).
- unowned (escalate): `platformHealthService.ts:258` add `.or('product.is.null,product.eq.linkedin_engagement')`
  (with the PGRST204 fallback) so a Sales Navigator package never lights the engagement badge.
- F: `scripts/migrations/version-reservations.json` entry for 20270315000050 (not present at 9b3315b4e).

Extension (`C:/tmp/ext-wsD`, D owns): `background/serviceWorker.js` (E-1, E-2, E-3 idle poll),
`core/apiClient.js` (E-3 jitter / Retry-After), `background/li15Worker.js` (`salesNavTick` idle `/runs/open`
backoff only - E-4 lines untouched), tests under `tests/`.

## 8. Interfaces

**D -> B (Control Tower eligibility).** `ExtensionAvailabilityRead.eligibilityFor({organizationId, memberId,
mode})` is the only extension-engine input. B never reads `extension_sessions` directly and never treats
`connectivity` as eligibility. `providerAuth` is reported, never inferred. A decision taken on `eligible: true` is
still re-fenced by the lease (the extension must claim): availability is advisory, the lease is authoritative.

**D <-> A (worker availability analogue).** Same envelope for the Playwright engine so B compares like with like:
`{ connectivity (worker heartbeat in A's registry, same windows table), capability (worker build / Chromium
present), providerAccount (tenant session bound member - rpa_sessions), providerAuth ('unknown' unless E's
validator accepted a page read in the window), eligibility (derived) }`. A owns its writer; it should reuse
`windows.ts` and the coalescing rule H-2 for its own heartbeat.

**C.** Entitlement is a separate input B combines; availability never consults usage or quota.

## 9. Risks

- R-1 coalescing widens staleness by up to 30 s; the 100 s budget (H-2) leaves 20 s margin on the 120 s unattended
  window. A delayed Chrome alarm (laptop sleep) makes a session ineligible for unattended runs - correct, not a bug.
- R-2 per-process memo is lost on serverless cold start -> one extra write per session per instance; bounded.
- R-3 re-checking membership at read time adds reads to engine selection (bounded by candidate count).
- R-4 phase 2b (429) without the extension release would break leases - hence the hard ordering in H-3.
- R-5 provider-auth derivation from run rows depends on `last_activity_at` semantics (store.ts); B/E must not read
  `observed_authenticated` as a guarantee - it is "seen recently".
- R-6 1.6 double-poll is a code-reading inference; confirm with a trace before E-1/E-2 ship.

## 10. Provider authentication at the execution boundary (Round 4, Agent A, 2026-11-29)

The availability read answers "which engine could run this": connectivity, capability, membership, provider identity
(the binding) and a REPORTED provider-auth observation. None of that is provider authentication for an operation, and
the heartbeat least of all. The owner rule adds a second, separate check, which this read does not replace:

- `backend/services/sessionAvailability/providerAuthEvidence.ts` holds the two pure evaluators,
  `evaluateExtensionProviderEvidence({ attestedMemberId, attestation }, boundMember, { required })` and
  `evaluatePlaywrightProviderEvidence(observedMemberId, boundMember)`. Results: `ok` | `provider_identity_absent` |
  `provider_attestation_malformed` | `provider_attestation_stale` | `provider_attestation_absent` |
  `provider_account_mismatch`. Window: `PROVIDER_ATTESTATION_MAX_AGE_MS` = 60 s (client-measured, monotonic).
  Switch: `SALESNAV_EXTENSION_ATTESTATION_REQUIRED` - the attestation is REQUIRED unless the value is exactly `false`
  (unset / any other value / a read error = required). Rollback = env `false` only; it never restores plaintext
  session storage (EXTENSION-LEASE-PROTOCOL.md 12.3).
- The extension route applies it before a lease-managed reservation. The Playwright dispatcher applies it after the
  claim and before the first reservation (CONTROL-PLANE-CONTRACT.md section 8 has the stage map). Refusal:
  `auth_expired / logged_out`, not attempted, nothing reserved; customer action `sign_in_linkedin`.
- This does not contradict A-5. A-5 refused to gate ASSIGNMENT / RESUME on an OLD observation, because that would
  block the resume after a re-login. The execution gate uses only evidence obtained for the operation itself, so the
  resume that follows a new sign-in passes as soon as the engine observes it.
