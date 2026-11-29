# WORKER-DISPATCH: the durable Playwright worker dispatch and lifecycle contract

Owner: Agent A (register `C:/tmp/ownership-register-20261129.md`). Status: **IMPLEMENTED locally (Phase 3), dark.**
Base: `integration/sn-exec-20261128` @ `9b3315b4e`, worktree `C:/tmp/wsA2`, branch `wsA2/worker-dispatch-20261129`.
Sections 1-6 below are the Phase 1 proposal (line numbers refer to the base); section 0 is what was built and where it
differs, per the Control Tower decisions A-Q1..A-Q7 and the B cross-agent reconciliation. Nothing has been applied,
deployed or enabled.

## 0. As built (Phase 3, 2026-11-29)

| Item | As built | Where |
|---|---|---|
| The job | The run row (running + `rpa` + `playwright_eligible` + no live lease), polled every 10 s ±2 s. No queue, no new table, slot `20270315000070` NOT used (A-Q2). | `backend/services/workerDispatch/salesNavDispatchLoop.ts` `scanDispatchableRuns` |
| Switch | `SALESNAV_WORKER_DISPATCH_ENABLED`, strict `'true'`, default OFF (A-Q7). Off: the module is never loaded, no timer, no `worker_health` row. | `workerDispatch/dispatchFlag.ts`; `backend/workers/main.ts` (browser worker only) |
| Order per drive | B governance **before** the claim (register B #4: closed/unreadable takes no lease) -> claim -> C `decideEntitlement` (units 0, `salesnav_run:<id>`) -> session eligibility -> E reader session -> the paced, deadline-bounded page loop. | `salesNav/loop.ts driveRunUnderLease` (`governance`, `afterClaim`); dispatcher `prepare` |
| A-Q3 mapping | entitlement unavailable and every transient engine / session-store failure: release, not attempted, backoff 60 s doubling to 15 min; the 5th consecutive one for the run -> `paused_engine_unavailable/engine_offline`. quota_exceeded: release + 15 min backoff, **no status** (B defines it). Session missing/invalid, login wall, identity mismatch -> `auth_expired/logged_out` (checkpoint -> `checkpoint`), `not_attempted`. | dispatcher `prepare` / `transient` |
| Driver additions | `governance`, `afterClaim` (proceed / release / stop; proceed carries the reader, the OBSERVED member and the reader version), `shouldYield` (between pages), `paceMs` (20 s) + renew before navigation (not renewed -> pause `lease_unconfirmed`, not attempted), `readDeadlineMs` (60 s: overrun -> unknown/page_unconfirmed, `stoppedBy 'read_deadline'`), `maxPages` 10 per drive. | `salesNav/loop.ts` (driveRunUnderLease only) |
| Availability | Published to `worker_health` (`worker_type 'salesnav_playwright'`, metadata schema 1) every 30 s and on stop; healthy only with dispatch on, not draining, Chromium ready, reader ready, capacity. Reader: tri-state, 90 s freshness, capacity_free ≥ 1. D composes it (register B #2). | `workerDispatch/workerRuntimeAvailability.ts` |
| recordWorkerHeartbeat | Returns the upsert `{ error }` (A-Q6). | `backend/services/queueOperationsService.ts` |
| Concurrency | own `CONCURRENCY_SALESNAV_DRIVE` (1..3, default 1) + `SALESNAV_DRIVES_PER_ORG` (default 1), round-robin per org, `rpa_queue_state` BLOCKED orgs skipped, the shared heavy slot taken before the claim. | dispatcher `pickCandidates` |
| Shutdown | runtime stop: no new claim + a `draining` heartbeat; consumer drain: active drives yield at the next page boundary. `WORKER_DRAIN_TIMEOUT_MS ≥ 100 s` is an owner checklist item (A-Q5); otherwise a mid-read deploy can yield `unknown/response_lost`. | `backend/workers/main.ts` |
| Other agents' modules | Coded against the agreed signatures behind local interfaces (`salesNavDispatchPorts.ts`); production defaults are fail-closed `*_NOT_WIRED` until B/C/E land - one line each in `salesNavDispatchWiring.ts`. E's validator is applied INSIDE E's reader session's `readPage`. | `workerDispatch/salesNavDispatchPorts.ts`, `salesNavDispatchWiring.ts` |
| Housekeeping | `rpaTaskQueue.ts`: terminal refusals never re-run in-process; `workerTopologyManifest.ts:89` automation-tasks note corrected (the producer exists, default OFF), plus the two stale headers in `backend/queue`. | |

**Not operational:** governance, entitlement and the reader session are unwired (fail-closed), so `reader_ready` is false,
the published row is `degraded`, and the Control Tower never selects Playwright; B still wires the availability read
(through D); RPA login (#17), the legal switches, TPIG and migrations 010/020 are unchanged and closed.

The contract in one paragraph: **the Control Tower's engine selection already writes a durable job.** It is the
`salesnav_extraction_runs` row in the state `status = 'running'`, `active_route = 'rpa'`, with no live lease. A worker
consumer in the browser worker process finds such rows and takes one with the existing atomic run-lease claim
(`salesnav_run_lease_claim`). It re-checks eligibility under that lease and drives the run with `driveRunUnderLease`.
It publishes its own availability through the existing `worker_health` heartbeat table, and the Control Tower reads
that through the `WorkerRuntimeAvailability` port. Because only a running consumer can publish "available", the Control
Tower can never send a run to an engine that nothing executes. The design adds no queue, no job table and no scheduler.
The worker never creates runs, never selects or re-selects an engine, never resumes, never reconciles, and never hands
off.

---

## 1. Findings: what exists today (file:line evidence)

### 1.1 The gap

| Fact | Evidence |
|---|---|
| `driveRunUnderLease` is the in-process driver: claim, then per page `decideNextPage -> readPage -> submitPage` under one lease. It stops on the first refusal and never re-claims. | `backend/services/salesNav/loop.ts:534-628` |
| It has no production caller. Only tests call it. | grep: callers are only `backend/tests/unit/*` (`controlTowerEndToEnd`, `salesNavDriverEngineStops`, `salesNavLeaseReview2`, `salesNavPlaywrightSynthetic`, `salesNavRunLease`) |
| The Playwright page read exists. It takes a `page` from its caller and never launches anything. | `backend/services/rpaWorker/salesNavPlaywrightReader.ts:105-128` (header `:26-28`) |
| The worker port is deliberately "not available". | `backend/services/automationControlPlane/controlTowerWiring.ts:33` (`worker: WORKER_RUNTIME_NOT_WIRED`). Rationale is at `:11-16`. Port definition: `salesNavEngineSelection.ts:60-61`. Use: `:222` |
| The RPA platform handler map has no Sales Navigator handler. | `backend/services/rpaWorker/rpaWorkerService.ts:398` |

### 1.2 The durable queues that exist, and why each one is or is not the dispatch queue

| Candidate | What it is | Verdict |
|---|---|---|
| **`salesnav_extraction_runs`** (073 + `20270315000020`) | The ONE canonical run record. Migration 020 says "No second job table, queue, scheduler or session registry" (`20270315000020_salesnav_run_lease_fencing.sql:7-10`). The boundary doc says "No thread_runtime row, no BullMQ job, no new table" (`docs/automation-control-plane/RUNTIME-CONTROL-TOWER-BOUNDARY.md`, §2 table, "Job record, lease, page loop, ingestion"). | **USE IT.** Selection already leaves a dispatchable row: `salesnav_run_select_engine` sets `status='running'`, `active_route=p_engine`, `lease_owner=NULL`, generation + 1, `engine_selection_*`, `engine_selected_at` (`20270315000020:589-647`, update at `:639-645`). The claim is already atomic and fenced (`:255-318`). |
| `rpa_retry_queue` + claim functions (`20270314000001`) | A durable queue of community-AI *actions* (reply/like/share/follow/schedule). It has an atomic SKIP LOCKED claim (`:279-326`), a token-matched finalize, renew and release, and lost-response parking. | **Not for runs.** (a) Every row is gated against the action of record in `community_ai_actions` (`rpaWorkerService.ts:273` `checkRpaRetryAuthorised`), and cancel reads `community_ai_actions.cancel_requested_at` (`rpaCancellationChecker.ts:27-31`). A run has no action row, so it would be refused, or the gate would need a bypass. (b) `park_expired_rpa_retry_claims` would keep a *second* outcome-unknown record next to the run's own `uncertain_page_index`, and the two could disagree. (c) Its claim lease is 600..3600 s (`rpaRetryQueue.ts:61-67`) against the run lease's 110 s (`runLease.ts:51`): two leases over the same work, with different expiry. (d) `RpaTask.action_type` is a closed union with no page loop (`rpaWorkerService.ts:28-34`). Wrapping a run in it would create a parallel job record. |
| BullMQ `automation-tasks` | It has a shared consumer but no producer (`workerTopologyManifest.ts:89`, registered at `workerTopology.ts:215-224`). Its payload is a prebuilt `AutomationSummary`, and the processor only logs it (`jobProcessors/automationTaskProcessor.ts:35-39`, `:94-118`). | **Not for runs.** It is owned by the `automation-tasks` family: one owner per shared queue (`workerTopologyManifest.ts:31-36`). It retries automatically (`attempts: 3`, exponential: `automationTaskQueue.ts:28-33`), which is wrong for a run whose page may already have been read. It is also consumed in the **dev** bootstrap (`devConsumed: true`). Redis would then be a second record of truth, which the boundary doc forbids. |
| `thread_runtime_*` step registry | The cross-domain workflow runtime (closed `WorkflowType` set). | **Not for runs.** It is orchestration's WHAT/WHEN layer (boundary doc §2). Agent B may *submit* from a workflow step, but the run is still the record. |

### 1.3 Consumers, the scheduler and the bootstrap

- `backend/workers/main.ts` is the Railway browser worker (`railway.json` -> `Dockerfile.worker`, `numReplicas: 1`).
  It sets `OMNIVYRA_BROWSER_RUNTIME=worker` (`Dockerfile.worker:97`). The worker also runs non-BullMQ poll loops,
  each registered in `runtimeStops` for shutdown. Precedent: `startPublishingJobsLoop` (`main.ts:494-534`, registered
  at `:692-693`). Shutdown runs the stops first, then a bounded drain (`main.ts:166-240`). Browser close and force-kill
  are at `:206-214`. The drain default is 15 s and the maximum is 120 s (`workerShutdown.ts:41`, `:75-77`).
- The cron `scheduleWorker` (`backend/scheduler/cron.ts:450-499`) runs co-located in the worker by default
  (`main.ts:652-673`). It drives the RPA retry flush every 90 s (`cron.ts:244`, `:877-918`).
  **Side finding:** in `CRON_SERVICE_MODE=worker-only` the cron runs in `Dockerfile.cron`, which does not set
  `OMNIVYRA_BROWSER_RUNTIME`. The RPA flush would then skip every tick (`skipped_runtime`, `rpaWorkerService.ts:144`).
  This contract therefore puts the Sales Navigator consumer in `main.ts`, not in cron.
- Process-wide browser-heavy concurrency is `withHeavyJobSlot`, `HEAVY_JOB_CONCURRENCY` default 3
  (`bullmqClient.ts:400-439`). Named pools use `definePool` (`lib/platform/concurrency`; precedent `main.ts:75`).

### 1.4 The assignment record and the lease (what the worker reads and holds)

- Columns: `active_route`, `lease_owner`, `lease_generation`, `lease_expires_at`, `uncertain_page_index`,
  `engine_selection_reason/detail`, `engine_selected_at`, `reconciled_*`, `page_submit_claimed_at`
  (`20270315000020:105-118`; TS row `store.ts:225-271`). The row also carries `organization_id`, `member_id` (the
  LinkedIn provider account), `initiated_by` (073 `:158`), `canonical_url` and `url_kind`.
- The claim refuses `not_browser_run`, `run_not_running` and `engine_not_selected` (a different engine takes a run
  only by handoff). It answers `already_held` for the same live owner and `held_by_other` for a live other owner.
  **A lapsed lease with a reservation outstanding is closed `unknown/response_lost` with the page recorded as
  uncertain, and is never reassigned.** (`20270315000020:279-317`)
- Renew never revives a lapsed lease (`:321-354`). `decideNextPage` and `submitPage` renew on every call
  (`loop.ts:105-116`, `:148`, `:237`). TTL is 110 s, against an 81 s worst-case page and a 120 s stale window
  (`runLease.ts:38-51`; `contract.ts:210`).
- Owner identity: `workerLeaseOwner(workerId, bootNonce)` gives `wkr:<id>.<nonce>`. A restart is a new holder.
  `instanceLeaseOwner` adds a per-drive instance (`runLease.ts:146-163`). The SQL checks the owner/engine pairing
  (`20270315000020` CHECK `lease_owner_engine`).
- Only the SECURITY DEFINER functions write the lease columns. The application role has no UPDATE or INSERT on them
  (`20270315000020:649` ff., §11a).

### 1.5 Health and availability signals that exist

| Signal | Where | Usable cross-process? |
|---|---|---|
| `worker_health` (worker_id, worker_type, status, heartbeat_at, concurrency, metadata jsonb; unique `(worker_id, worker_type)`) | `supabase/migrations/20260679_website_intelligence_productization_phase3.sql:209-227`. Writer: `queueOperationsService.ts:3-27` `recordWorkerHeartbeat`. Readers: `intelligence/workerLivenessService.ts`, `schedulerCoordinationService.ts`, `workerOrchestrationService.ts` | **Yes. This is the one to use.** Caveat: `recordWorkerHeartbeat` ignores the upsert's `{ error }` (`:14-26`). |
| `thread_runtime_workers` registry | `20260812_thread_runtime_workers.sql`, `supabaseWorkerRegistry.ts` (opt-in, `ENABLE_DURABLE_DISTRIBUTED_RUNTIME`) | Yes, but it belongs to thread_runtime and is opt-in. Not used here. |
| Chromium readiness probe | `rpaEnv.rpaEnvReady` (memoized, backed off) | In-process only. Published as a metadata field. |
| Reader script present | `salesNavReaderScript.loadSalesNavReaderScript` / `createSalesNavPlaywrightReader` returns `RPA_SALESNAV_READER_MISSING` (`salesNavPlaywrightReader.ts:107-109`) | In-process only. Published as a metadata field. |
| `/health` HTTP | `backend/workers/healthServer.ts` | Liveness for Railway only. It is not a capacity signal and the web app does not read it. |
| Per-org RPA backpressure `rpa_queue_state` READY/DEGRADED/BLOCKED | `rpaQueueState.ts:1-30`, `admitRpaTask` `:278` | Yes (DB). Counts community-action RPA failures. Read as an extra per-org brake. |

### 1.6 Cancellation and pause paths that exist

- User Cancel is `closeSalesNavRun(... 'cancelled','user_cancelled')` with no fence (`uiRoutes.ts:189`). The next
  `decideNextPage` answers `stop` (`loop.ts:137-138`). The page in flight finishes, and its submit is refused on the
  closed run.
- Engine stops: `reportPause` and `reportClose` take the drive's lease (`loop.ts:418-466`). The driver maps them from
  the reader's `EngineStopReport` and from `EngineNotAttemptedError` (`loop.ts:490-514`, `:577-615`). A
  `not_attempted` disposition releases the reservation and the lease together (`stopRunNotAttempted`,
  `runLease.ts:224-242`), so the paused run stays resumable.
- `paused_engine_unavailable` (`lease_unconfirmed | engine_offline`) is resumable (`contract.ts:193-247`). The
  customer view offers "Resume" (`customerExecutionStatus.ts:33`, `:252`). **Nothing resumes it automatically.**
- `driveRunUnderLease` accepts `engineAvailable()`, checked after each `read` decision and before navigation
  (`loop.ts:571-576`). It has **no pacing** (the extension waits `EXTRACT.paceMs` 20 s after /next, `runLease.ts:31`)
  and **no read deadline**: `page.evaluate` is unbounded (`salesNavPlaywrightReader.ts:121-125`).

### 1.7 Per-tenant concurrency controls that exist

1. One open run per LinkedIn member: unique index `salesnav_extraction_runs_one_open_per_member` (073 `:177`).
2. Daily per-member read cap: `reserveSalesNavQuota` grants 0, which gives `paused_daily_cap` (`loop.ts:175-181`).
3. Per-org RPA backpressure `rpa_queue_state` (§1.5).
4. Process-wide heavy slot (§1.3), shared with creator-render and the RPA runner.
5. Round-robin per-org fairness in the RPA flush (`rpaRetryQueue.ts:435-540`). This is a pattern to mirror, not to
   reuse.

There is **no fleet-wide per-tenant cap on concurrent drives.** With `numReplicas: 1` the in-process cap is the fleet
cap.

---

## 2. The contract

### 2.1 Assignment to durable job (no parallel queue)

- **The only input that makes a worker act is the Control Tower's recorded assignment** (register, "B -> A"). That is
  a row with `status='running' AND active_route='rpa' AND engine_selection_reason='playwright_eligible'` and no live
  lease (`lease_owner IS NULL OR lease_expires_at <= now()`). `salesnav_run_select_engine` writes it, and it is
  durable the moment the selection commits. No message, BullMQ job or `rpa_retry_queue` row is produced.
- The same predicate also covers (a) a run the customer resumed from `paused_engine_unavailable` or `auth_expired`:
  `resumeSalesNavRun` sets `running` and keeps `active_route` (`store.ts:510-533`); and (b) a run a previous drive
  released at `max_pages` or at a shutdown yield. All three are "assigned to rpa, not held". No other state is
  dispatchable.
- **Discovery:** a poll loop in the browser worker process (`SalesNavDispatchLoop`, new). The cadence is 10 s with
  ±2 s jitter, well inside the 120 s stale window. The idle backoff mirrors `startPublishingJobsLoop`, but the cadence
  never exceeds 30 s, so a selected run is picked up long before it can look stale. The scan is service-role, across
  tenants, `ORDER BY engine_selected_at, id`, `LIMIT 50`. It reads only the columns listed in §1.4. A scan read
  failure is `unreadable`: the tick does nothing and logs. It never counts as "no work".
- A wake-up hint (for example a Redis publish from B after selection) is optional latency sugar. It is never the
  record, and losing it costs at most one poll interval.

### 2.2 Atomic worker claim

- The claim is `driveRunUnderLease` -> `claimRunLease(engine 'rpa', owner wkr:<workerId>.<bootNonce>.<instance>)`. The
  SQL row lock is the atomicity. Two workers, or two drives in one process, get `claimed` for one and `held_by_other`
  for the other (S4-5 instance suffix). The scan is only a candidate list. It is never trusted as "free".
- Every outcome other than `claimed` or `already_held` ends the attempt with nothing executed. `engine_not_selected`
  means the Control Tower moved the run, and the worker drops it. `reconciliation_required` means the SQL itself
  closed a lapsed-with-reservation run as unknown, and the worker drops it and never retries.
- `workerId` is the Railway replica id or the hostname, sanitized to `[A-Za-z0-9_-]{1,60}`. `bootNonce` is
  `randomBytes` per process. If either is malformed, no owner can be formed and the dispatcher does not start. It
  publishes `available: false, reason: owner_invalid`.

### 2.3 Tenant and provider-account context

- The context comes **only from the claimed row**: `ctx = { organizationId: row.organization_id, initiatedBy:
  row.initiated_by }`, with `memberId = row.member_id`. Nothing comes from a payload, env or another tenant. Every
  call after the claim is org-scoped (all lease functions take `p_organization_id`, and the store's guarded updates
  key on it).
- The session key is `{ organizationId, platform: 'linkedin', providerAccountId: row.member_id }`. That is the same
  key `rpaTenantSessionEligibility` uses (`tenantSessionEligibility.ts:56-63`).
- `attestedMemberId` passed to the driver is the member **observed on the page** by the identity probe when the
  session opens (`rpaSessionIdentity.verifyRpaSessionIdentity`). It is never `row.member_id` copied back: that would
  make the `decideNextPage` member check (`loop.ts:150-153`) vacuous.

### 2.4 Eligibility re-check at claim, under the lease, before the first reservation

The order is cheapest first. Every step runs before `decideNextPage`, so no reservation or cap is spent on a refusal.

| # | Check | On failure (nothing navigated, no reservation) |
|---|---|---|
| 1 | Dispatch enabled, not draining, capacity free (in-process) | not claimed (checked before the claim) |
| 2 | Entitlement (Agent C): `allowed` | `unavailable`: release the lease, back off the run in memory (60 s, doubling, max 15 min), and report `entitlement_unavailable`. `quota_exceeded`: release the lease and report to the lifecycle sink. **Open question Q3**: no route-reportable status exists for it. |
| 3 | `rpaTenantSessionEligibility.forMember` (the same function the selection used) | `login_disabled`, `unreadable`: release and back off (transient). `no_session`, `session_invalid`: `reportPause('auth_expired','logged_out')` under the lease (customer reconnects; resumable). |
| 4 | Open the browser session (Agent E, §4): restore, launch, navigate to the Sales Navigator home, detect a login wall, verify identity | login wall or checkpoint: pause `auth_expired` (`logged_out` or `checkpoint`). Identity mismatch: `reportClose('refused','member_mismatch')`. Launch or env failure: release and back off; after 3 consecutive failures for the run, pause `paused_engine_unavailable/engine_offline` so the Control Tower can re-select. |

The route gate (legal and tenant) is re-checked by `decideNextPage` on every page (`loop.ts:155-159`). The worker does
not re-implement it.

### 2.5 Worker health and availability publication, and how the Control Tower reads it

**Publish.** The browser worker process heartbeats every 30 s, plus immediately on a state change (drain start, probe
change), to the existing `worker_health` table:

```
worker_id   = wkr:<workerId>.<bootNonce>          worker_type = 'salesnav_playwright'
status      = 'healthy' | 'degraded' | 'failed'   concurrency = capacity_total
metadata    = { schema: 1, dispatch_enabled, draining, chromium_ready, reader_present, reader_version,
                capacity_total, capacity_free, active_orgs: <count only>, boot_at }
```

`status='healthy'` only when all of these hold: `dispatch_enabled && !draining && chromium_ready && reader_present`.
The write's `{ error }` is checked. A failed write is logged and retried next beat, and the reader then sees the row
age out.

**Read.** A `WorkerRuntimeAvailability` implementation (`workerHealthRuntimeAvailability()`, new, in
`backend/services/workerDispatch/`) answers:

- `true` when there is at least one row with `worker_type='salesnav_playwright'`, `status='healthy'`,
  `heartbeat_at >= now() - 90 s`, `metadata.draining = false` and `metadata.capacity_free >= 1`;
- `false` when no such row exists;
- `'unreadable'` on a read error. A failed read is never "no worker" (`salesNavEngineSelection.ts:222` already maps
  it to `playwright:worker_unreadable`).

**Invariant: "available" is published by the consumer itself.** With the dispatch flag off, or the consumer not
registered, there is no healthy row, so the Control Tower cannot select rpa. Agent B switches
`controlTowerWiring.ts:33` to this reader. Switching it there is safe on its own, because it answers `false` until a
consumer runs.

Capacity is advisory: it is read before the run is created, and the claim is the authority. A run selected against a
worker that then fills up waits in the dispatchable state. §2.11 covers the "not picked up" timeout.

### 2.6 Lease renewal and fencing

- The driver holds one lease per drive. Renewal is implicit in `decideNextPage` and `submitPage`. **Proposed driver
  additions** (A owns `driveRunUnderLease`):
  - `paceMs` (default 20 000, extension parity), waited *after* the `read` decision and *before* `engineAvailable`
    and navigation;
  - `readDeadlineMs` (default 80 000 - paceMs, so pace + read + submit stays < 110 s TTL). A read that exceeds the
    deadline after navigation started is treated exactly like a thrown read: the page is submitted `unknown /
    page_unconfirmed` and never retried. The browser context is closed so the page stops loading.
  - an explicit `renewRunLease` before navigation when pace + elapsed > 30 s (same cadence as the extension's 30 s
    `/lease` renew). Any outcome other than `renewed` throws `EngineNotAttemptedError('lease_unconfirmed')`: pause,
    not attempted, resumable.
- Fencing is in SQL. Every reserve and page record names `(lease_owner, lease_generation)`, so a superseded drive
  changes no row. A `refusal:LEASE_*` ends the drive *without* release (`loop.ts:617`). The worker never adopts a
  generation it did not claim.

### 2.7 Restart recovery

| Crash point | What the database already does | Dispatcher action |
|---|---|---|
| Holding a lease, no reservation | The lease lapses within 110 s. The row is dispatchable again (§2.1). | The next scan claims it with a new owner (new boot nonce) and generation + 1. |
| Holding a lease with a reservation (`pending_page_index` set) | The next claim, by anyone, runs `salesnav_run_lease_close_uncertain`: `unknown/response_lost`, `uncertain_page_index` recorded. | None. The run waits for operator reconciliation (`reconcileRunPage`). **The worker never reconciles.** |
| During session open (before the first reservation) | Same as row 1. | Same as row 1. |

No in-memory state needs recovery. The per-run backoff map is advisory: losing it on restart only means one early
retry. Browsers from the dead process die with the container. `forceKillAllBrowsersSync` covers in-process exits
(`main.ts:183`).

### 2.8 Cancellation

- A user Cancel is a close the worker observes at the next `decideNextPage` (`stop:cancelled`). The drive then
  releases the lease and closes the browser.
- The worst-case latency is one page (≤ pace + read deadline ≈ 80 s). Mid-page abort is **not** proposed: an aborted
  navigation could still have rendered the page, so the only honest outcome would be `unknown`. The in-flight page
  finishes, and its submit is refused on the closed run. Nothing is ingested after a Cancel.
- The worker never writes `cancelled` itself.

### 2.9 Safe pause and shutdown

When SIGTERM arrives, `runtimeStops` stops new claims and publishes `draining: true`. The drain step then waits for
active drives, bounded by `WORKER_DRAIN_TIMEOUT_MS`. Each drive behaves as follows:

1. **Before `decideNextPage`** (between pages): the proposed `shouldYield()` driver input returns true. The drive
   stops with `stoppedBy 'yield'` and releases the lease. The run stays `running`, unleased and dispatchable, and the
   next worker (rolling deploy) continues it. The customer sees nothing.
2. **After the `read` decision, before navigation:** `engineAvailable()` returns false. The run pauses
   `paused_engine_unavailable/engine_offline`, `not_attempted` (the existing path). It is resumable but needs a resume
   (Q4).
3. **Mid-read:** the read is allowed to finish within the drain. If it doesn't, the browser is force-killed, the lease
   lapses with the reservation, and the run goes to `unknown/response_lost` (row 2 of §2.7). This is fail-safe, never
   a re-read.

Rolling-deploy overlap (old and new process both alive) is safe: the run lease is the mutual exclusion. This is unlike
the old `rpa_retry_queue` flush (`20270314000001` header, "NO OVERLAP").

### 2.10 Unknown-outcome handling

Everything here is existing driver behaviour, kept as is:
- A read that throws after navigation, or a result that fails Agent E's validator, is `submitPage(outcome 'unknown',
  'page_unconfirmed')`. Under the run contract an unknown page ingests nothing and ends the run. It is never retried.
- A lost `submitPage` response (refusal or 503): the drive stops, and the release is refused
  (`reservation_outstanding`). The lease lapses, and the next claim records the uncertain page. It is never retried
  and never "try again".
- The dispatcher **never** treats `stoppedBy` as a reason to re-drive. It only re-scans, and the SQL decides.

### 2.11 Result reporting

- **The record of truth is the run row** (`pages_read`, `leads_read`, `status`, `status_code`, `uncertain_page_index`).
  Customer status is derived from it by `customerExecutionStatus.ts`. The worker adds no result table.
- Per drive, the dispatcher emits one `DriveReport` to a sink Agent B provides (EXECUTION-LIFECYCLE): `{ runId,
  organizationId, owner, generationClaimed, stoppedBy, pagesSubmitted, released, engineStop, startedAt, endedAt,
  refusal?: 'entitlement_unavailable' | 'session_*' | 'launch_failed' }`. It contains ids and codes only, never page
  content or lead data. The default sink is a structured log line plus `recordMetric`.
- **Not-picked-up timeout:** the worker does not own it. It is listed as a need from B (§4).

### 2.12 Resource cleanup

- One browser and one context per drive, opened by Agent E's session opener through `browserLauncher` (purpose
  `'salesnav-reader'`). The opener is closed in a `finally` with `releaseBrowserResources`, on every exit path,
  including deadline and yield.
- The drive holds one slot from a **dedicated pool** for its whole duration: `definePool({ name: 'salesnav-drive',
  defaultLimit: 1, maxLimit: 3 })`. It also takes the shared heavy slot (`withHeavyJobSlot`) only while a browser is
  open, so creator-render and RPA are not starved. `maxPages` per drive is lowered to 10 (default 40). Then the drive
  yields (released, re-dispatchable), which bounds one tenant's hold on a slot.
- Session material is never logged. The storage state is not written back (out of scope; noted for E).

### 2.13 Per-tenant concurrency

- **In process:** at most `SALESNAV_DRIVES_PER_ORG` (default 1) concurrent drives per organization, and
  `capacity_total` = pool limit drives in total. The scan visits orgs round-robin (one candidate per org per pass) so
  one tenant's backlog cannot monopolise the worker. This mirrors `flushRpaRetryQueueRoundRobin`.
- **Per member:** already 1 (the one-open-run unique index) plus the daily cap.
- **Per-org brake:** an org whose `rpa_queue_state` is `BLOCKED` is skipped (read through `getRpaQueueState`).
  `DEGRADED` is still dispatched.
- **Fleet-wide:** with `numReplicas: 1` the in-process cap is the fleet cap. With more replicas the bound is
  `replicas × per-org cap`, because a scan-then-claim is not atomic across workers. If the Control Tower needs a hard
  fleet cap, migration `20270315000070` provides it (§3).

### 2.14 What the worker never does (enforced by a source-scan test in `backend/tests/unit/`)

The worker dispatch modules must not import or call:
- `startSalesNavRun`, `submitSalesNavExtraction`, `selectRunEngine`, `evaluateEngineEligibility` (creates or selects);
- `handoffRunLease`, `reconcileRunPage`, `resumeSalesNavRun` (moves, reopens or resumes);
- any write of `active_route` or `engine_selection_*`.

The scan is keyed from the module set, not one file (see feedback "key a scan from the class"). It is paired with a
failing control that plants a forbidden call.

---

## 3. Files I would change in Phase 2

| File | Change | Owner | virality-38 reconcile scope? |
|---|---|---|---|
| `backend/services/workerDispatch/salesNavDispatchLoop.ts` (NEW) | Poll and scan, round-robin, per-org cap, entitlement and session re-check, call `driveRunUnderLease`, `DriveReport` sink, backoff map, `stop()` and `drain(deadline)` | A | No. It must not contain `launchBrowser(`; the launch is in E's opener. |
| `backend/services/workerDispatch/workerRuntimeAvailability.ts` (NEW) | Heartbeat publisher (`worker_health`, error-checked) and the `workerHealthRuntimeAvailability()` reader implementing the port | A | No |
| `backend/services/workerDispatch/workerIdentity.ts` (NEW) | `workerId`/`bootNonce`, then `workerLeaseOwner` | A | No |
| `backend/services/salesNav/loop.ts` | **`driveRunUnderLease` only**: `paceMs`, `readDeadlineMs`, pre-navigation renew, `shouldYield`, `stoppedBy 'yield'`, default `maxPages` stays 40 (the dispatcher passes 10) | A | No |
| `backend/workers/main.ts` | Register the loop: start after shared consumers when `isBrowserWorkerRuntime() && SALESNAV_WORKER_DISPATCH_ENABLED === 'true'`; `runtimeStops.push` (stop claiming and publish draining); add `{ name: 'salesnav-dispatch', close: () => loop.drain(...) }` to `shutdownConsumers()`; log it in the "all workers running" list | A | **YES. List this to virality-38.** No new browser launch site. |
| `backend/queue/workerTopologyManifest.ts` | No change. The manifest is BullMQ-only, and the consumer is not BullMQ. | — | — |
| `rpaTaskQueue.ts`, `rpaRetryQueue.ts`, `rpaWorkerService.ts` | **No change.** A run is not an `RpaTask` (§1.2). | — | — |
| `backend/tests/unit/workerDispatch*.test.ts` (NEW) plus a realschema counterpart under `backend/tests/realschema/` | Claim race, fencing, yield, deadline-to-unknown, restart (lapsed with and without reservation), tenant isolation, forbidden-call source scan with a failing control, availability tri-state | A | No |
| `docs/automation-control-plane/contracts/WORKER-DISPATCH.md` | This file | A | No |

**Migration `20270315000070`: not needed for this contract.** No new column, table, function or grant: the claim,
renew, release and stop-not-attempted functions exist, and `worker_health` exists. Keep it reserved for one optional,
Control-Tower-decided item: `salesnav_run_dispatch_next(p_owner, p_ttl, p_max_per_org)`, a SKIP LOCKED claim-next
that enforces a **fleet-wide** per-org cap atomically, plus a partial index `(engine_selected_at) WHERE status='running'
AND active_route='rpa'`. It is needed only for `numReplicas > 1` with a hard cap. Agent F would review it. It adds no
column, so the SNRUNS-GRANT rule does not apply.

**Changes I need in files I do not own** (exact proposals; I will not make them):

1. `backend/services/automationControlPlane/controlTowerWiring.ts:33` (B): `worker: workerHealthRuntimeAvailability(),`
   plus the import. It lands only together with the main.ts registration (same release).
2. `backend/services/automationControlPlane/salesNavEngineSelection.ts:60` (B): widen the port, backward compatible:
   `available(input?: { organizationId: string; provider: 'linkedin_sales_navigator' }): Promise<boolean | 'unreadable'>`.
   Pass `{ organizationId: ctx.organizationId, provider: SALESNAV_PROVIDER }` at `:222`, so a tenant at its cap is
   reported unavailable at selection.
3. `backend/services/queueOperationsService.ts:14` (unowned; Control Tower to assign): return the upsert's
   `{ error }` from `recordWorkerHeartbeat`. That lets me reuse the existing writer instead of a second one.
4. `backend/services/rpaWorker/rpaPlaywrightRunner.ts` (E, reconcile scope): export the session opener (§4, E).

---

## 4. Interface needs from other agents

**From B (workflow entry and assignment record; WORKFLOW-SUBMISSION and EXECUTION-LIFECYCLE):**
- Confirm that the assignment is exactly the `salesnav_run_select_engine` result (`selected`, engine `rpa`) and that
  nothing else writes `active_route`. The dispatchable predicate in §2.1 is the contract.
- A `DriveReport` sink type and where lifecycle events go (orchestration event vocabulary).
- **The not-picked-up rule:** an rpa-assigned run unclaimed for N seconds (proposal: 60 s, measured from
  `engine_selected_at` or the last release) is re-selected by the Control Tower (handoff only when
  `mayHandOffAutomatically`, `runLease.ts:284-286`) or moved to customer intervention. The worker does not do this.
- **The auto-resume policy for `paused_engine_unavailable/engine_offline`** (shutdown path 2, launch failures): today
  only the customer resumes.
- Wire the availability reader (§3 item 1) and widen the port (§3 item 2).

**From C (entitlement):** one function, `decideEntitlement({ organizationId, capability: 'salesnav_extraction',
engine: 'rpa', initiatedBy })`, returning `allowed | quota_exceeded | unavailable`, fail-closed and side-effect-free.
The worker calls it once per drive, before the first reservation. Also needed: which run status/code `quota_exceeded`
maps to (Q3).

**From D (availability):** the shape of the one availability read (connectivity, capability, provider identity,
provider auth, eligibility as separate fields). Then the worker can publish the same separation: connectivity =
heartbeat fresh; capability = chromium + reader + dispatch enabled + capacity; provider identity and auth = session
eligibility. Also needed: whether D composes the worker reader into that read or B consumes it directly.

**From E (result schema and browser security; RESULT-REPORTING):**
- A session opener `openSalesNavReaderSession({ organizationId, memberId }) -> { ok: true, page, observedMemberUrn,
  close() } | { ok: false, code: 'login_wall' | 'checkpoint' | 'identity_mismatch' | 'no_session' | 'launch_failed' |
  'env_not_ready' }`. It does restore, launch via `browserLauncher`, a navigation to the Sales Navigator home, login
  wall detection and `verifyRpaSessionIdentity`, with no clicks. It is the only launch site, in E's file.
- The page-read result validator, applied inside the reader. Invalid becomes `unknown / page_unconfirmed`.
- A bounded `evaluate` inside the reader, or agreement that the driver's `readDeadlineMs` race plus `close()` is
  enough.
- The contract that `EngineNotAttemptedError` is thrown only when no navigation started.

---

## 5. Risks

1. **The shared heavy slot is held for minutes.** A Sales Navigator drive is page-paced (≈ 20-80 s per page). Without
   the dedicated pool and the 10-page yield, it would hold one of 3 shared slots and slow creator-render and RPA.
2. **The drain is shorter than a page.** The 15 s default drain is shorter than one page (up to ~80 s). A deploy
   during a read can produce `unknown/response_lost` (fail-safe, but a human reconciles). Mitigation: yield between
   pages, and set `WORKER_DRAIN_TIMEOUT_MS` ≥ 100 s on the worker when dispatch is enabled. That only helps if
   Railway's stop grace allows it (Q5).
3. **`worker_health` in production is unverified.** It is not known whether migration 20260679 is applied in
   production; no production read was made. If it is absent, the reader answers `unreadable` (fail-closed) and
   Playwright is never selected.
4. **Fleet per-tenant cap.** It is not atomic for `numReplicas > 1` (§2.13).
5. **Pacing parity.** Without pacing, the Playwright engine would read pages faster than the extension. That is a
   rate-limit and account-restriction risk, so pacing is mandatory, not optional.
6. **The existing `rpa_retry_queue` flush lives in cron.** In `CRON_SERVICE_MODE=worker-only` it never executes
   (side finding §1.3). This is not caused by this contract, but it is the reason the Sales Navigator consumer is in
   `main.ts`.
7. **Playwright stays dark regardless.** It still needs the legal switches, TPIG, RPA login (#17), migrations
   `20270315000010` and `000020`, and the soak plan. This contract makes the consumer *possible*. It does not open
   anything.

## 6. Open questions for the Control Tower

- **Q1.** Is the canonical run row the dispatch queue (this proposal), or is a different "existing queue" intended? If
  `rpa_retry_queue` or `automation-tasks` is mandated, §1.2 lists the concrete conflicts that would need a decision.
- **Q2.** Is a hard fleet-wide per-tenant cap required now? If yes, I write `20270315000070` (§3). If no, it stays
  reserved.
- **Q3.** Which status/code does entitlement `quota_exceeded`, or "session invalid at claim", put an rpa-assigned run
  in? Does the worker release and report, or does B/C add a route-reportable pause (B's migration 080)?
- **Q4.** Does anyone auto-resume `paused_engine_unavailable/engine_offline`, and does B re-select after the
  not-picked-up timeout?
- **Q5.** What is Railway's SIGTERM-to-SIGKILL grace on the worker service? It decides whether a mid-read deploy can
  finish its page.
- **Q6.** Who owns `queueOperationsService.recordWorkerHeartbeat` (error propagation)?
- **Q7.** The dispatch flag name and default: `SALESNAV_WORKER_DISPATCH_ENABLED` (default off), owner-switched, plus
  the main.ts entry for virality-38.
