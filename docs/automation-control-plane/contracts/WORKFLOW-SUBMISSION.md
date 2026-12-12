# Contract: workflow submission to the Runtime Control Tower

Owner: Agent B (AI Workflow / Orchestration integration). Status: **IMPLEMENTED locally (phase 3, 2026-11-29)** on
branch `wsB2/workflow-integration-20261129` (base `9b3315b4e`). Nothing applied, deployed or enabled. Section 0 line
numbers refer to the base.

### Round 4 (2026-11-29, branch `wsB3/workflow-await-20261129`, base `69eefa570`): suspend-and-callback IMPLEMENTED (wins over B-Q4 and §2.3 below)

The Final Assurance directive replaced B-Q4: §2.3 (b) is built, on the EXISTING engine only. The domain workflow
runtime stays DISABLED in Production (no builder registration, no activation call, no flag flipped), so all of it is
inert there. No migration (slot 20270315000100 unused): the suspension state lives in existing columns.

| Piece | Where (reused engine part) | What it does |
|---|---|---|
| Two semantics | `domain/browserExtractionWorkflowStepBuilder.ts` (`params.completion`) | `submit_only`: the step completes when the canonical run is accepted (today's behaviour). `await_result` (**default**): `bx_submit` + `bx_await` (both phase `persistence`) + `bx_result` (`finalize`, the dependent step, only when a `consume` hook is given). |
| Suspension primitive | `recovery/stepSuspension.ts` (new) + `recovery/replayContinuationEngine.ts` | `bx_await` throws `StepAwaitingExternal` while the run is not final. The resumable engine treats it like a failure (not checkpointed, failFast: nothing after it runs). The replay engine then records a **marker checkpoint** (`thread_runtime_checkpoints.recovery_progress.awaitingExternal`: step id, run id, deadline; no person data) and moves the execution `running -> waiting` (existing legal transition). |
| Decided non-success | same | `StepTerminalOutcome` -> execution `failed`, `failure_reason = terminal:bx_await:<outcome>:<code>` (`failed`, `refused`, `cancelled`, `outcome_unknown`, `timeout`, `run_not_found`). Never `completed`. |
| Ack without retry | `distributed/distributedExecutionRunner.ts` | recovery statuses `suspended` / `terminal_failure` ack the queue entry `completed` (a retry would change nothing). |
| Exactly-once resume | `recovery/stepSuspension.claimFromWaiting` + `persistence/supabaseExecutionStore.casExecutionStatus` | ONE conditional `UPDATE thread_runtime_executions SET execution_status=... WHERE execution_id=$1 AND execution_status='waiting'`. Called by the recovery coordinator when a claimed `execution_continuation` entry targets a suspended execution; a loser resumes nothing. Not retried (a retry after a lost response would see its own write). |
| Correlation | 080 `workflow_execution_id` / `workflow_step_id` (run -> execution); submission key `${executionId}:bx_submit` (execution -> run) | The await step always re-reads the run by its submission key; a payload or event never carries a trusted run state. |
| Internal completion events | `domain/browserExtractionRunEvents.ts` (new, no imports) + emit lines in `salesNav/store.ts` (`recordSalesNavPage` close/complete, `pauseSalesNavRun`, `closeSalesNavRun`, after the guarded update changed exactly one row) | In-process, server-side only. **No HTTP route** exists, so there is nothing to authenticate against a client. Integrity: the listener (`browserExtractionResumeService.onRunTransition`) re-reads the run, requires a workflow run of THIS company whose execution is suspended on `bx_await` on that run; the resume is the CAS. A forged / stray / duplicate event at most causes a read. No listener exists until the domain runtime is activated, so every emit is a no-op today. |
| Wake-up | `browserExtractionResumeService.ts` (new) | Enqueues ONE `execution_continuation` into the existing thread_runtime queue (`dedupKey bx_resume:<execution>:<marker checkpoint>`, payload copied from the execution's own start entry). Paused runs (`needs_reconnect`, `engine_unavailable`, `scheduled_resume`) keep the step suspended (`kept_suspended:paused`). |
| Reconciliation sweep | `sweepSuspendedBrowserExtractions` on the distributed runtime's EXISTING recovery tick (`startupDistributedRuntime.ts`, `registerSuspensionSweep`) | Wakes every suspended `bx_await` whose run is final, gone or past its deadline: covers SQL-side transitions (020 functions, lazy stale close), events emitted in another process, restarts. Registered only by `activateProductionDomainRuntime`; the tick runs only inside a started distributed runtime. No cron entry, no `ALWAYS_RUN_JOBS` key. |
| Restart safety | `recovery/staleExecutionReconciler.ts` | A `waiting` execution with a marker (or an unreadable marker) is never reported stale: before this it was abandoned/reclaimed after 90 s and, after the retry budget, failed. |
| Cancellation | `cancelBrowserExtractionWorkflow` + `executionLifecycle.cancelExtraction` (new, = `uiRoutes.cancelRunCore`'s close, never gated) | Workflow cancel: CAS `waiting -> failed` (`terminal:bx_await:cancelled:workflow_cancelled`) FIRST, then cancel the run through the Control Tower. Run cancelled: the normal wake-up; `bx_await` reads `cancelled` and fails terminal. |
| Timeout | `params.awaitTimeoutSeconds` (default 86 400, 60 s .. 30 d) from the run's `created_at`; `params.onTimeout` `fail` (default: run left alone) / `fail_and_cancel_run` | Past the deadline the sweep wakes the step; it fails `timeout` (never success). |
| Result reference | `ctx.awaited` / the `consume(ctx, ref)` hook | `{ runId, lifecycle: 'completed', code, counts }`: no lead, member, URL or user. |

**Engine defects found and fixed on the way (orchestration-owned, each with a failing control on 69eefa570):**
1. The runner never ran a freshly claimed execution: the claim took the lease, so `recoverExecution` saw it "not
   stale" and returned `no_action_needed` (acked completed, no step ran). The runner now hands the claim's lease to
   the coordinator (`claimedLeaseId`), which skips the staleness check and the second takeover and releases it.
2. `bx_submit` carried an idempotency fingerprint; the governor records it BEFORE the step runs, so a
   `RetryableSubmissionError` was "suppressed" on the queue retry and the step completed without a run. Removed; the
   080 submission key + checkpoint remain its idempotency. `bx_await` / `bx_result` carry none for the same reason.
3. The stale reconciler abandoned long `waiting` executions (see Restart safety).

**Owner decisions (unchanged):** activating the domain runtime (B-Q5) also activates the listener and the sweep.

### Phase 3: binding Control Tower decisions (they win over the phase-1 text below)

| Decision | What is built |
|---|---|
| B-Q1 | 073/074/075 are APPLIED in Production. 020 and every 2027031x migration are applied nowhere. 080 sets `lock_timeout` 5 s and `statement_timeout` 60 s. |
| B-Q2 | B owns `store.ts` (submission key lookup), `executionGovernance.ts` and `executionLifecycle.ts`. A owns only `driveRunUnderLease`. |
| B-Q3 | A **final refusal never throws**: the step completes with `{ outcome: 'refused', reason }`. Only a retry-safe refusal throws `RetryableSubmissionError`. Retry-safe = `store_unreadable`, `entitlement_unavailable`, `run_already_open`, `idempotency_unavailable`, or `gate_closed` when every engine's reason is unreadable. No final refusal is dead-lettered. |
| B-Q4 | *(superseded by Round 4 above: suspend-and-callback is built; `submit_only` stays available.)* Submit-only step (`bx_submit`). |
| B-Q5 | Activating the domain workflow runtime is an OWNER decision. The step is built and tested but inert in Production. |
| B-Q6 | Unreadable governance, flag or ack refuses 503 `GOVERNANCE_UNREADABLE` and **writes nothing** at `/next`, `/pages`, lease claim/renew and resume. A DECIDED refusal still closes `refused/gate_closed` (`/next`, `/pages`) or refuses (lease, resume). |
| B-Q7 | No per-lead metering. C's `decideEntitlement` is called with `units: 0` under `salesnav_run:<run id>`, at submission (before the run is created; the Control Tower chooses the run id first) and on resume. No mid-run check and no new code. |
| B-Q8 | Option A: the legacy `POST /api/salesnav/runs` goes through the entry with `transport` ignored. The legacy 201 shape is kept, with `Deprecation: true` and a successor `Link`. A source pin proves `startSalesNavRun` has one caller. |
| Interface 1 | **No `dispatchAssignment`** (§7 A is superseded). A's worker discovers assigned runs by polling the run row. |
| Interface 2 | The only availability input is **D's read**. Engine selection consumes `EngineEligibilityRead.eligibilityFor({ organizationId, memberId, mode })` per engine (`EngineSelectionDeps.availability`). Until D's module is wired in `controlTowerWiring.ts`, the stand-in adapters make today's decisions over the existing ports (presence + binding; RPA login + worker + rpa_sessions), with the same detail tokens. |
| Interface 3 | C's `decideEntitlement`: local `EntitlementPort`, production default `ENTITLEMENT_NOT_WIRED` (unavailable, so nothing new is created) until the integration wires C's module. |
| Interface 4 | `evaluateExecutionGovernance` (route gate + TPIG) at `/next`, `/pages`, lease claim/renew and resume. A calls it before `claimRunLease` in the driver. |
| Unchanged | No new run status (`EXECUTION-LIFECYCLE.md`). |
| Interface 5 (E) | `submitPage` calls E's `validatePageEnvelope` right after the `NO_RESERVATION` check, so both engines follow one envelope rule. Until E integrates, it is imported through a local stand-in (`automationControlPlane/pageEnvelope.ts`, E's body copied verbatim from 6261fcf55). A failure is recorded `unknown/page_unconfirmed` and nothing is ingested. **Two behaviour changes:** (1) an outcome other than `ok`/`unknown` used to be ingested as a read and now is not; (2) a page with more leads than its reservation used to be sliced to the grant and is now `unknown/page_unconfirmed`. Both are tested in `salesNavExtensionRoutes.test.ts`, each with a control. |
Companion contract: `EXECUTION-LIFECYCLE.md` (the states a submitter is told about).

Readers: Control Tower (reconciliation), A (worker dispatch), C (entitlement), D (availability), E (result schema),
F (migration review), G (QA).

---

## 0. Verification of RUNTIME-CONTROL-TOWER-BOUNDARY.md (claims checked at 9b3315b4e)

| Claim in the boundary doc | Verdict | Evidence |
|---|---|---|
| One step registry; "no alternate code path exists" | **TRUE as design, INERT in production.** | `workflowStepRegistry.ts:14` says it, and `distributedWorkflowExecutionBridge.ts:195` is the only `registry.build` call. **But** no production code registers a builder: `registerDomainStepBuilders` is called only from `activateProductionDomainRuntime` (`domain/production/productionDomainBootWiring.ts:150`). That function's only caller is `scripts/ops/longFormProductionExecutionStress.ts:150`, and its gated wrapper `maybeActivateProductionDomainRuntime` (`:207`) has no caller at all. The worker calls `wireDistributedRuntime({ processKind: 'worker' })` (`backend/queue/startWorkers.ts:128`). That reaches `resolveStepBuilders` → `assertRealBuildersPresent()` (`bootWireDistributedRuntime.ts:93-94`) **before** the env gate in `maybeStartDistributedRuntime` (`startupDistributedRuntime.ts:464-470`), so it throws `NO_BUILDER`. `startWorkers.ts` catches it and logs it as a non-activation error. Result: no thread_runtime workflow runs in production today. |
| Closed `WorkflowType` set, 8 members | TRUE | `workflowExecutionTypes.ts:242-252`; the duplicate runtime allowlist is `queuePayloadHydrator.ts:93-97` |
| Domain builders `registerDomainStepBuilders.ts:62-77` | TRUE | `:62-80` |
| Engine `resumableWorkflowEngine.ts:64` | TRUE | Steps are `run(ctx): Promise<void>`, run-once by stable `id` (`:31-37`). There is **no suspend/wait primitive**: a step either completes or throws, and a throw becomes a queue `ack('failed')` with retry and backoff, then dead-letter (`distributedExecutionRunner.ts:221-251`). |
| thread_runtime tables | TRUE (names) | `supabaseExecutionQueue.ts`; `ExecutionStatus` = pending/running/waiting/recovering/failed/completed/abandoned (`threadRuntimeTypes.ts:235-242`) |
| `automation-tasks` "consumer but no producer yet" | **STALE** | A producer exists, gated by `AUTOMATION_RUNTIME_ENABLED`: `leadIntelligenceOrchestration/orchestrator.ts:494-510` (`enqueueAutomationTask`). `workerTopologyManifest.ts:89` still says "NONE YET" (A owns that file). |
| Lead planning "No queues, no schedulers" (`orchestrator.ts:385`) | TRUE, but the quote is at `automationExecution/index.ts:19`. `orchestrator.ts:385` is the `buildAutomationSummary` call. | |
| `automationTaskProcessor.ts:94` stub | TRUE | `processAutomationTaskJob` only logs; it does not dispatch (`:86-93`) |
| Orchestration events: fire-and-forget, never throw, write `capability_audit_log` | TRUE | `orchestrationEventService.ts:64-89` → `logSecurityEvent` (`SecurityAuditService.ts:145`). Vocabulary `:16-27` includes Started/Completed/Partial/Failed/ExecutionResumed. **Events are lossy by design**, so they cannot be the channel that tells a workflow a run completed. |
| `submitSalesNavExtraction` at `salesNavEngineSelection.ts:199` | Drifted: now `:255`. Behaviour as described. | |
| Manual route `controlTowerRoutes.ts` | TRUE | `submitExtractionHandler` `:92-116`: tenant → legal stop (`:99`) → `{url, provider}` → `executionMode:'interactive'` set after deps (`:108`) → one `OrchestrationPlanned` event (`:113`) |
| "No orchestration step submits lists" | TRUE | No caller of `submitSalesNavExtraction` outside `controlTowerRoutes.ts` (and tests) |
| Legacy `POST /api/salesnav/runs` unchanged for existing clients | TRUE, and this is a **defect** (fifth review, finding 1) | `uiRoutes.ts:124-147` reads `transport` from the body (`:131`), runs only `salesNavRouteGate` (`:134`) and calls `startSalesNavRun` directly (`:136`): no TPIG, no execution policy, the customer chooses the engine. Clients: the web client `components/prospects/salesnav/salesNavClient.ts:101` (exported, **no caller**). The extension (`C:/tmp/ext-ws-20261128/background/li15Worker.js:81-83`) never calls it; it uses `/status`, `/bind`, `/runs/open` and per-run actions. |
| Extension execution paths consult TPIG | **FALSE** (finding 1) | `loop.ts:156` `decideNextPage` uses `salesNavRouteGate` only. `submitPage` (`loop.ts:214-224`) checks only the legal switch. `extensionRoutes.ts:411-438` `leaseHandler` checks only the legal switch (`:425`). `uiRoutes.ts:165-179` resume has no gate at all. |
| `073` is applied | **UNCLEAR.** Do not rely on it. | The 073 header (`20270217000073_...sql:26`) says "never applied anywhere". The boundary doc §2.2 says "applied". No production read is allowed here. The Control Tower or F must settle this, because it decides whether 080 is an ALTER on a live table. |
| Line drift | minor | `cron.ts` `scheduleWorker` is `:450` (doc `:448`); the `rpaWorkerService.ts` handler map is `:398` (doc `:399`) |

**What this means for the design.** "Register the step in the existing registry" is the right place, and it adds no
new engine. But registering it does not make it run. The thread_runtime runtime has no production producer and no
production builder registration, and the worker's wiring fails closed. Phase 2 can build and unit-test the step. It
becomes operational only when orchestration owners activate the domain runtime (`activateProductionDomainRuntime`
from the worker boot, with `ENABLE_DISTRIBUTED_EXECUTION_RUNTIME` and `ENABLE_PRODUCTION_DOMAIN_RUNTIME` set). That is
an owner decision and is out of B's scope. The manual route and every other submitter use the same entry function, so
none of them depend on it.

---

## 1. The single entry point

```ts
// backend/services/automationControlPlane/salesNavEngineSelection.ts (B)
export async function submitSalesNavExtraction(
  req: ExtractionSubmission, deps: EngineSelectionDeps = {},
): Promise<ControlPlaneSubmitResult>
```

This is the **only** function that may create a `salesnav_extraction_runs` row. After phase 2:
- `store.startSalesNavRun` has exactly one production caller: this function. A source-pin test asserts it, keyed on the
  call site, not on a name.
- `POST /api/salesnav/extractions` (manual) builds an `ExtractionSubmission` with `source: 'manual'`.
- `POST /api/salesnav/runs` (legacy) builds the same request. The body's `transport` is ignored (see §6).
- The workflow step hook builds it with `source: 'workflow'`.

No caller passes an engine. The current two-argument shape `(ctx, {provider, url}, deps)` is replaced. It has one
production caller (`controlTowerRoutes.ts:109`) plus tests, and both move in the same commit.

### 1.1 The canonical request

```ts
export interface ExtractionSubmission {
  /** Contract version of this shape. */
  readonly v: 1;
  /** Who asks. Decides which policies may be requested (see policy below). */
  readonly source: 'manual' | 'workflow';

  // -- tenant + provider-account identity ------------------------------------------------------------------
  /** The VERIFIED tenant. HTTP: requireTenantAccess. Workflow: the thread_runtime execution's companyId (QueuePayloadV1.companyId, cross-checked against the execution row by the hydrator). */
  readonly organizationId: string;
  /** The person on whose behalf the list is imported. Required for both sources (the provider account is resolved from THIS user's binding). */
  readonly actingUserId: string;
  /** Optional expectation of the provider account (canonical LinkedIn member id). It never SELECTS the account. When present it must equal the member resolved from actingUserId's binding, else refused member_mismatch. */
  readonly expectedProviderAccountId?: string | null;
  readonly provider: 'linkedin_sales_navigator';
  readonly url: string;

  // -- workflow identity (source 'workflow' only; all null for 'manual') ------------------------------------
  readonly workflow: null | {
    /** QueuePayloadV1.workflowType ('browser_extraction', §4). */
    readonly workflowType: string;
    /** Logical workflow id: the thread / campaign / lead-intelligence record that owns the workflow (QueuePayloadV1.threadId, or the domain id in workflowParams). Informational, reported back. */
    readonly workflowId: string | null;
    /** thread_runtime execution id (QueuePayloadV1.executionId). Stable across queue retries. */
    readonly workflowExecutionId: string;
    /** `${workflowExecutionId}:${stepId}`, where stepId is the builder's stable step id. Stable across retries. The attempt number is NOT part of it. */
    readonly stepExecutionId: string;
  };

  // -- idempotency ----------------------------------------------------------------------------------------
  /**
   * Caller idempotency key, or null.
   *   workflow: REQUIRED, = stepExecutionId (the server derives the stored key from it; a caller cannot choose a key that collides with another tenant).
   *   manual:   optional, from the `Idempotency-Key` request header (1-128 chars [A-Za-z0-9_-]); absent -> null -> today's behaviour (same list + same member while open = same run).
   */
  readonly idempotencyKey: string | null;

  // -- execution policy -----------------------------------------------------------------------------------
  /**
   * 'interactive' is honoured ONLY for source 'manual', and only when the HTTP route sets it after building deps (as controlTowerRoutes.ts:108 does today).
   * source 'workflow' + 'interactive' -> REFUSED execution_policy_not_permitted (no silent downgrade).
   * Anything else or missing -> 'unattended' (governanceExecutionPolicy.ts:28).
   */
  readonly requestedPolicy: 'interactive' | 'unattended';
}
```

**Stored submission key** (migration 080): `submission_key = <source tag> ':' sha256hex(organizationId '|' source '|'
idempotencyKey)`, with tag `wf` or `mn`. The tenant is inside the hash, so keys from different tenants cannot collide.
The stored value contains no user, member or URL data.

### 1.2 Order of evaluation (fixed, fail-closed)

1. **Shape.** `v === 1`; provider allowlisted; `parseSalesNavUrl` (the one URL allowlist); the workflow block is
   present exactly when `source === 'workflow'`; idempotency key rules; the policy rule above. Any failure is
   `refused: <reason>`, and nothing is read.
2. **Membership.** For `manual`, this is already proven by `requireTenantAccess` in the route. For `workflow`, call
   `assertTenantAccess({ userId: actingUserId, organizationId, consultPlatformSuperAdmin: false })`
   (`backend/security/TenantGuard.ts:193`). A user who has left the company is `refused: member_unresolved`. If the
   read fails, the result is `refused: store_unreadable`. That outcome is retryable, and no run exists.
3. **Provider account.** `binding.memberFor(org, actingUserId)` (memberBinding.ts, the one identity source), then the
   optional `expectedProviderAccountId` comparison.
4. **Idempotent lookup** (only when a key is present). Find the run by `(organization_id, submission_key)` in any
   status, terminal included.
   - Found and not `queued` → `existing_run`. The run is returned unchanged and never re-routed. No gate, entitlement
     or selection runs.
   - Found and `queued` (waiting for the customer) → continue at step 5 and re-run only the selection on that same
     run. This is today's "Check again" behaviour.
   - The URL or member differs from the stored run → `refused: idempotency_key_reused`. The same key was used for a
     different request.
5. **Per-engine gates** (`engineGate` → `evaluateExecutionGovernance`, §5). The legal switch, tenant flags and
   acknowledgement come first. TPIG comes after, and only when those are open. When no engine is open the result is
   `refused: gate_closed` with per-engine reasons, and **no run is created**.
6. **Plan entitlement** (C's decision function, §7). This runs only when a run is about to be created, not on an
   idempotent return. `quota_exceeded` → `refused: entitlement_quota_exceeded`. `unavailable` →
   `refused: entitlement_unavailable`, which is retryable because no run exists.
7. **Create** (`startSalesNavRun`, queued, with the submission columns). This honours the one-open-run-per-member
   index:
   - A different list while one is open → `refused: run_already_open`. For a workflow this means "member busy, retry
     later". It is retryable because no side effect happened.
   - With no key: the same list with an open run → the same run (as today).
   - With a key: an open run of the same list under a **different or absent** key → `refused: run_already_open`.
     Keyed submitters never adopt someone else's run, because cancellation and completion would be shared without
     either side knowing.
   - Duplicate key on insert (23505 on the key index, from a concurrent retry) → look the key up again and return
     that run.
8. **Engine selection** (`evaluateEngineEligibility`, under the policy from `withSalesNavExecutionPolicy`), using D's
   availability read (§7). Then `selectRunEngine` records the choice. `engine_selected` notifies A's dispatch when the
   engine is `rpa` (§7).
9. **Event.** Exactly one `OrchestrationPlanned` (extends today's `submissionEvent`, `controlTowerRoutes.ts:70`). The
   event is written by the entry function's caller-agnostic wrapper, not by each route. For workflow submissions,
   `correlationId = workflowExecutionId` and the metadata adds `runId`, `stepExecutionId` and `source`. It never
   carries a member id, user id, URL or lease.

### 1.3 Result (closed union; extends today's `ControlPlaneSubmitResult`)

```ts
type ControlPlaneSubmitResult =
  | { outcome: 'refused'; reason: SubmitRefusal; retryable: boolean; gates?: Record<string, string> }
  | { outcome: 'engine_selected'; runId; engine; reason; detail; idempotent: boolean }
  | { outcome: 'customer_intervention_required'; runId; detail; idempotent: boolean }
  | { outcome: 'existing_run'; runId; engine: LeaseEngine | null; reason: string | null; idempotent: true };
```

`retryable` is true **only** for refusals that happen before any side effect: `store_unreadable`, `gate_unreadable`,
`*:unreadable`, `entitlement_unavailable` and `run_already_open`. Every other refusal is final for that request
(`legal_not_cleared`, `tpig_agreement:*`, `tenant_flag_off:*`, `ack_*`, `url_*`, `provider_unsupported`,
`member_unresolved`, `member_mismatch`, `entitlement_quota_exceeded`, `idempotency_key_reused`,
`execution_policy_not_permitted`). A run that exists is never reported as refused.

---

## 2. Progress, result, pause, cancel: reporting back to the workflow

The durable source of truth is the run row. Its terminal transitions happen in application code
(`store.closeSalesNavRun`, the lazy stale close in `startSalesNavRun`, `recordSalesNavPage`) **and** inside SQL
functions and triggers (020: `salesnav_run_lease_close_uncertain`, handoff, reconcile, `stop_not_attempted`). No
application hook can see every transition, and orchestration events are lossy. So:

1. **Pull is authoritative.** `readExtractionExecution(ctx, { runId } | { submissionKeyOf: ExtractionSubmission })`
   returns the `ExecutionView` defined in `EXECUTION-LIFECYCLE.md` §3, or `'unreadable'`. An unreadable read never
   counts as "not found" or "failed". The manual GET `/api/salesnav/extractions/:id` and the workflow step both read
   through it.
2. **Events are best-effort telemetry.** The Control Tower emits orchestration events at the transitions **it**
   performs (submit, engine selected, resume, cancel, and the closes reached through `loop.ts` / store). They are
   correlated by `workflowExecutionId` when the run carries one. Consumers must not depend on receiving them. The
   event mapping is in `EXECUTION-LIFECYCLE.md` §4.
3. **Resuming the workflow (phase 2b, needs orchestration approval).** The engine has no wait primitive. Two options,
   in order of preference:
   - **(a) Submit-only step (phase 2, no engine change).** The step completes once a run exists
     (`engine_selected` / `customer_intervention_required` / `existing_run`). The run id is not kept as step output,
     because steps return void. Any downstream step or consumer recovers it from the submission key through
     `readExtractionExecution`. This is what boundary doc §2.1 already describes.
   - **(b) Suspend and callback (later, only if a workflow must wait for the result).** Add a typed
     `StepAwaitingExternal` outcome to `resumableWorkflowEngine` and the recovery coordinator. It transitions the
     execution `running → waiting` (already allowed: `durableExecutionCoordinator.ts:26`) and acks without retry. On a
     run's terminal transition the Control Tower enqueues one continuation into the **existing** thread_runtime queue
     (`dedupKey = 'bx_terminal:' + runId`; the queue already dedups on the key, `distributedExecutionQueue.ts:20-21`).
     The re-run skips the completed submit step by checkpoint, and the collect step reads the terminal view. Because
     terminal transitions also happen in SQL, (b) additionally needs a sweep for runs whose terminal state was never
     pushed. **Do not build (b) without an owner decision.** It changes the core engine, and the sweep would need a
     cron entry plus `ALWAYS_RUN_JOBS` (`intentExecutionService.ts:151`), or it never fires.
4. **Pause and recovery.** Paused runs (`paused_daily_cap` resumes on its own after the UTC reset; `auth_expired` and
   `paused_engine_unavailable` wait) are reported as `paused`, with the kind and with `reconciliationRequired`. A
   workflow may call `resumeExtraction(ctx, runId, deps)`. That re-evaluates execution governance and entitlement
   (§5, §7) and then calls `store.resumeSalesNavRun`. A paused run is never auto-resumed by the workflow layer.
5. **Cancellation.** `cancelExtraction(ctx, runId)` wraps `closeSalesNavRun(cancelled/user_cancelled)` with no fence,
   exactly as `uiRoutes.cancelRunCore` does today. Cancel is **never** governance-gated, because stopping work is
   always allowed. Cancelling a workflow execution must call it for the run recovered by submission key. The Control
   Tower does not cancel workflow executions.
6. **Failure and unknown outcome.** `outcome_unknown` (status `unknown`, including the effective `run_stale`) is final
   and is **never** retried with the same key: the same key returns the same unknown run. A new attempt needs a new
   workflow execution, and therefore a new key, plus the human reconciliation shown by `reconciliationRequired`.
   `failed` / `refused` (run-level) / `rate_limited` are final for that run. Their `retryAfter` is advice for a new
   execution.

---

## 3. Idempotency (same step retried → same run)

| Situation | Result |
|---|---|
| Queue retry of the same step (same executionId + stepId) before the run exists | Same key, so step 4 finds nothing and the run is created once. A concurrent duplicate loses on the 080 unique index and re-reads, getting the same run. |
| Retry after the run was created (the step threw after the insert, or the ack was lost) | Step 4 finds the run and returns `existing_run` (or reselects if still `queued`). |
| Retry after the run ended (completed / unknown / cancelled …) | Same terminal run, `existing_run`. It never creates a second run, and it never "tries again" after an unknown outcome. |
| Same key, different URL | `refused: idempotency_key_reused` |
| Replay of the workflow from a checkpoint | The submit step is skipped by its stable id (`resumableWorkflowEngine.ts:31-37`). If it re-runs anyway, the step's `idempotency.semanticParts` are `['bx', companyId, executionId, stepId]`, so the idempotency governor suppresses it. Even if both layers miss, the 080 key returns the same run. |
| Manual double click with the `Idempotency-Key` header | Same run. Without the header, today's URL rule applies (same open list = same run). |

Why the key needs a column (migration 080): the only existing idempotency is the partial unique index "one open run
per member". It disappears once a run ends, so a retry after completion would start a second extraction. That is the
"synthesised key is not idempotency" defect class.

---

## 4. The workflow step: registration in the EXISTING registry

No new engine, queue, scheduler or pipeline. One new member of the closed `WorkflowType` union and one builder,
registered the same way as the four Phase 24 domain builders.

- `workflowExecutionTypes.ts:242-259`: add `'browser_extraction'` to `WorkflowType` and `DomainWorkflowType`.
- `queuePayloadHydrator.ts:93-97`: add it to `VALID_WORKFLOW_TYPES`. Without this the hydrator refuses the payload
  with `unknown_workflow_type`.
- `domain/domainWorkflowTypes.ts`: add `BrowserExtractionWorkflowParams { subType: 'browser_extraction'; provider:
  'linkedin_sales_navigator'; url: string; actingUserId: string; expectedProviderAccountId?: string; workflowId?:
  string }`, `BrowserExtractionContext`, and `BrowserExtractionServiceHooks { submit(ctx): Promise<void> }`.
- New `domain/browserExtractionWorkflowStepBuilder.ts`, which builds **one** step:
  `{ id: 'bx_submit', phase: 'persistence', idempotency: { cls: 'node_insert', semanticParts: ['bx', companyId,
  executionId, 'bx_submit'] }, run: hooks.submit }`. It reads params the same way `socialPublishWorkflowStepBuilder.ts:137-164`
  does (subType check, required fields). It never reads an engine or transport field: if one is present, the build
  fails with `ENGINE_FIELD_FORBIDDEN`.
- `domain/registerDomainStepBuilders.ts:33-81`: add `browserExtraction` to `DomainStepBuilderHooks` and register it.
- `domain/production/productionDomainBootWiring.ts:94-164`: add `services.browserExtraction`. New
  `production/productionBrowserExtractionHooks.ts`: `submit(ctx)` builds the `ExtractionSubmission`
  (`source: 'workflow'`, `requestedPolicy: 'unattended'`, `idempotencyKey = stepExecutionId`) and calls
  `submitSalesNavExtraction(req, controlTowerEngineDeps())`. It then maps the result:
  - run exists → return, so the step completes;
  - `refused` with `retryable: true` → throw `RetryableSubmissionError`, and the queue retry or backoff applies (the
    retry happens before any side effect);
  - `refused` final → throw `FinalSubmissionRefusal(reason)`. **Open question Q3:** the queue cannot tell "do not
    retry" apart from other failures, so a final refusal currently burns the retry budget and then dead-letters. That
    is harmless, because every retry is refused before any side effect, but it is noisy.
- `domain/production/domainContinuityRules.ts`: no new rule is needed for a single step. Confirm during
  implementation.
- `registerNoopDomainStepBuilders` (`registerDomainStepBuilders.ts:88`) gains a no-op hook for tests.

**Who enqueues the workflow?** Nobody yet. That belongs to the orchestration owner of the calling domain (a campaign
or lead-intelligence plan that decides to "import this list"). It uses the existing `queue.enqueue({ workflowType:
'browser_extraction', dedupKey, ... })`. B adds no producer in phase 2.

---

## 5. Execution-time governance (fifth review finding 1, part 2)

One function shared by submission and execution:

```ts
// new backend/services/automationControlPlane/executionGovernance.ts (B; imports gate.ts + governanceTpig.ts only,
// so loop.ts can import it without pulling engine-selection / rpaWorker modules)
export async function evaluateExecutionGovernance(
  ctx: SalesNavCallerContext, engine: 'extension' | 'rpa', deps?: { gate?; governance? },
): Promise<{ decision: 'open' } | { decision: 'closed'; reason: string } | { decision: 'unreadable'; reason: string }>
```

It is today's `engineGate` (`salesNavEngineSelection.ts:170-182`): the route gate, then TPIG when that is open. The
change is that **unreadable is separated from closed**: `gate_unreadable`, `flag_unreadable:*` and
`tpig_agreement:unreadable` give `unreadable`. A failed read is never treated as a decision. (SN switch-on P2,
2026-12-11: the route gate's acknowledgement reasons `ack_*` are retired; its steps 3-4 are the SN agreement, whose
read failure is `tpig_agreement:unreadable`.)

| Execution point | File:line (B owns these lines) | Closed | Unreadable |
|---|---|---|---|
| Lease **claim** and **renew** (not release) | `extensionRoutes.ts:425` (after the legal stop, before the version check) | 403 `{error:'GATE_CLOSED', reason}`, no write, no lease | 503 `GOVERNANCE_UNREADABLE`, no write |
| `/next` | `loop.ts:156` (replaces the `salesNavRouteGate` call; `SalesNavLoopDeps` gains `governance?`) | Today's behaviour: close `refused/gate_closed` under the fence and return stop | **Change:** refuse 503 `GOVERNANCE_UNREADABLE` with **no close and no reservation**. Today `flag_unreadable` closes the run refused, which treats a failed read as a decision. |
| `/pages` | `loop.ts` `submitPage`, after the legal switch (`:217-224`) and after the lease renew, **before** screen and ingest | Close `refused/gate_closed` under the fence. The page's leads are **not ingested** and the response is 403. | 503 with no write. The engine re-POSTs the same page, which is the idempotent submission claim path. |
| In-process engine (Playwright driver) | No edit by B. `driveRunUnderLease` calls `decideNextPage` / `submitPage` and so gets both checks. **Request to A:** call `evaluateExecutionGovernance` before `claimRunLease` (`loop.ts:556`), so a closed agreement never even takes a lease. | | |
| Resume | `uiRoutes.ts:165-179` → `resumeExtraction` (§2.4), governance for `run.active_route` | 403, no write | 503, no write |
| Pause / close / cancel / release | never gated | | |

Cost: one TPIG ledger read per page and per lease renew. TPIG is a read-only check and pages are paced in seconds, so
this is acceptable. If it is not, a per-request memo can be added. The decision is never cached across pages.

---

## 6. The legacy `POST /api/salesnav/runs` (fifth review finding 1, part 1)

**Proposal (A, recommended):** route it through the entry function. Existing clients keep working, and the customer
can no longer choose the engine.

`uiRoutes.startRunHandler` (`uiRoutes.ts:124-147`) becomes:
1. tenant check (unchanged);
2. the legal stop, as `controlTowerRoutes.ts:99` (`anyEngineLegallyCleared`): the fixed body before the body is read;
3. `submitSalesNavExtraction({ v:1, source:'manual', organizationId, actingUserId: tenant.userId, provider,
   url: b.url, workflow: null, idempotencyKey: header, requestedPolicy: 'interactive' })`. **`b.transport` is not
   read.** It is not validated either, so an old client that sends `transport: 'extension'` still works;
4. the response keeps the legacy success shape, `201 { runId, kind, canonicalUrl }` (kind and canonicalUrl from
   `parseSalesNavUrl`), plus `execution` (`describeSubmitResult`) and the headers `Deprecation: true` and
   `Link: </api/salesnav/extractions>; rel="successor-version"`. Refusals map to the legacy codes: `gate_closed` →
   403 `GATE_CLOSED`, `run_already_open` → 409, `member_unresolved` → 409, `store_unreadable` → 503, `url_*` → 422.
   New refusals (`entitlement_*`) → 403 / 503 with their own codes;
5. the same `OrchestrationPlanned` event as the manual route.

Behaviour change for an existing client: a run may come back `customer_intervention_required` (left queued) instead
of starting `running`. The legacy `GET /runs/:id` shows it as `queued`. No client depends on the old behaviour: the
only web client function has no caller, and the extension never creates runs.

**Fallback (B):** answer `410 { error: 'ROUTE_MIGRATED', successor: '/api/salesnav/extractions' }` after the tenant
check. This is simpler, but it breaks any cached old web bundle. Use it only if the Control Tower prefers it.

After either option, `startSalesNavRun` has one caller, and a source-pin test proves it. That test needs a failing
control: re-adding a direct call must make it fail.

---

## 7. Interfaces needed from other agents

**A (worker dispatch):** *(phase 3: `dispatchAssignment` DROPPED; A polls the run row. Worker availability reaches B
only through D's read. Still requested: governance before claim in the driver, and the manifest note.)*
- `WorkerRuntimeAvailability` (exists as a port: `salesNavEngineSelection.ts:60`) as a real implementation. It answers
  true only when A's consumer is registered and running.
- `dispatchAssignment(a: { runId; organizationId; engine: 'rpa'; selectedAt; executionMode }): Promise<'accepted' |
  'unavailable'>`. B calls it right after `selectRunEngine` returns `selected` for `rpa`. The assignment record (run id,
  engine, and the lease generation the worker will claim) is the only input that makes the worker act. A never creates
  runs or selects engines. `unavailable` leaves the run `running` with no holder, and the existing stale and handoff
  rules apply. The worker takes the run only through `claimRunLease`.
- Governance before claim in the driver (§5).
- Fix the stale `workerTopologyManifest.ts:89` note (§0).

**C (entitlement):** `decideEntitlement({ organizationId, capability: 'salesnav_extraction', source, units?:
number }): Promise<{ decision: 'allowed' } | { decision: 'quota_exceeded'; detail } | { decision: 'unavailable' }>`.
It never throws (a throw is treated as `unavailable`). B calls it at §1.2 step 6 and on resume.
**Question to C:** is usage metered per lead? If so, the per-page check belongs at the `/next` reservation, and a
mid-run `quota_exceeded` needs a (status, code) pair that 073 does not have. Today's options are `refused` with a new
code `plan_quota_exceeded`, which goes in F's 060 status-code correction, or a pause code. B proposes none until C
answers. Without it, the check is submission-time only.

**D (availability):** `readSessionAvailability({ organizationId, memberId, policy }): Promise<Array<{ engine:
'extension' | 'rpa'; connectivity: 'online' | 'stale' | 'offline' | 'unreadable'; capability: 'salesnav' | 'other' |
'unknown'; providerIdentity: { memberId: string | null; matches: boolean | 'unreadable' }; providerAuth:
'authenticated' | 'expired' | 'unknown'; eligibility: { eligible: boolean; reason: string } }> | 'unreadable'>`. Each
field is separate. **A heartbeat is never provider authentication**: `providerAuth` stays `unknown` unless the engine
proved it on a page read. B's selection uses `eligibility` and keeps the other fields for the customer view. This
replaces the inline presence and binding loop in `evaluateEngineEligibility` (`salesNavEngineSelection.ts:195-215`).
D owns `extensionSessionsPresence`'s body.

**E (result schema):** none for submission. The lifecycle view reports E's `page_unconfirmed` and
`structure_unrecognised` codes as `outcome_unknown`.

**F:** review 080 (§8). Settle whether 073 and 020 are applied anywhere, because that decides 080's dependency
statement.

---

## 8. Migration 20270315000080 (needed: yes)

`20270315000080_salesnav_run_submission_identity.sql` (+ rollback). Additive only. It does not edit 073 or 020.
- `ALTER TABLE salesnav_extraction_runs ADD COLUMN IF NOT EXISTS`:
  - `submission_key text NULL`, CHECK `submission_key ~ '^(wf|mn):[0-9a-f]{64}$'`;
  - `submission_source text NULL`, CHECK `IN ('manual','workflow')`;
  - `execution_mode text NULL`, CHECK `IN ('interactive','unattended')`;
  - `workflow_execution_id text NULL` (≤ 200);
  - `workflow_step_id text NULL` (≤ 200);
  - CHECK: `(submission_source = 'workflow') = (workflow_execution_id IS NOT NULL AND workflow_step_id IS NOT NULL AND
    submission_key IS NOT NULL)`;
  - no person data.
- `CREATE UNIQUE INDEX IF NOT EXISTS salesnav_extraction_runs_submission_key_uq ON salesnav_extraction_runs
  (organization_id, submission_key) WHERE submission_key IS NOT NULL`. It covers **all** statuses, which is the point.
- Grants (phase 3, rule SNRUNS-GRANT): 020 left service_role only COLUMN-level INSERT/UPDATE on this table, so 080
  grants service_role **INSERT** on the five columns and deliberately **no UPDATE** (the identity is written once).
  Nothing goes to clients. RLS is unchanged. Postcondition DO-block: the columns, the CHECKs and the index
  exist, and the partial-index predicate is exact.
- Rollback: drop the index and the columns (it loses data; the rollback pre-image says so).
- Depends on 073 and 020 being applied first. NOT APPLIED anywhere. Applying it is its own owner ask. **Caution:** the
  Supabase GitHub integration is enabled on PROD, so 080 must not reach `main` before that ask.

---

## 9. Files B would change in phase 2

| File | Owner | Change |
|---|---|---|
| `backend/services/automationControlPlane/salesNavEngineSelection.ts` | B | Canonical request, new order (§1.2), idempotent key lookup, entitlement port, D availability port, `resumeExtraction`, `cancelExtraction`, `readExtractionExecution`, dispatch notify |
| `backend/services/automationControlPlane/controlTowerWiring.ts` | B | Wire C, D and A ports (each fail-closed until delivered) |
| `backend/services/automationControlPlane/executionGovernance.ts` (new) | B (**allocation requested**) | §5 |
| `backend/services/automationControlPlane/executionLifecycle.ts` (new) | B (**allocation requested**) | `EXECUTION-LIFECYCLE.md` mapping + event mapping |
| `backend/apiHandlers/salesNav/controlTowerRoutes.ts` | B | Build the canonical request; `Idempotency-Key`; event through the shared wrapper |
| `backend/apiHandlers/salesNav/uiRoutes.ts` | B | `startRunHandler` → entry (§6); `resumeRunHandler` → `resumeExtraction` |
| `backend/apiHandlers/salesNav/extensionRoutes.ts` | B (governance lines only) | `leaseHandler` claim/renew governance (§5); `statusHandler` `enabled` may show governance (display only) |
| `backend/services/salesNav/loop.ts` | B (governance lines only) | `decideNextPage` `:156`; `submitPage` after `:224`; `SalesNavLoopDeps.governance`. **Not** `driveRunUnderLease` (A) |
| `backend/services/orchestration/distributed/workflowExecutionTypes.ts` | B | `'browser_extraction'` |
| `backend/services/orchestration/distributed/queuePayloadHydrator.ts` | B | allowlist |
| `backend/services/orchestration/distributed/domain/{domainWorkflowTypes,registerDomainStepBuilders}.ts` | B | params, hooks, registration |
| `.../domain/browserExtractionWorkflowStepBuilder.ts` (new) | B | the builder |
| `.../domain/production/{productionDomainBootWiring,productionBrowserExtractionHooks(new)}.ts` | B | production hook |
| `supabase/migrations/20270315000080_*.sql` + rollback | B (F reviews) | §8 |
| `docs/automation-control-plane/RUNTIME-CONTROL-TOWER-BOUNDARY.md` | B | §0 corrections |
| `backend/services/salesNav/store.ts` | **unallocated: requested** | `startSalesNavRun` insert takes the submission fields; `findRunBySubmissionKey`; tell 23505 on the key index apart from the open-run index (constraint name) |
| `backend/services/salesNav/loop.ts` `driveRunUnderLease` | A | governance before claim (request) |
| `scripts/migrations/version-reservations.json` | F | register 080 |
| `components/prospects/salesnav/salesNavClient.ts:101` | unallocated | the dead legacy `startSalesNavRun` client: leave it (it is harmless once the route goes through the Control Tower); deleting it is a separate reviewed change |

Tests (phase 2, B's own): each with a failing control (the assertion goes red when the guarded line is removed):
- legacy POST ignores `transport`;
- workflow + interactive refused;
- same step key returns the same run after completion and after unknown;
- concurrent duplicate key gives one run;
- key reused with a different URL is refused;
- TPIG closed at lease claim, `/next` and `/pages`, with no ingest;
- TPIG unreadable at `/next` gives no close;
- cancel is never gated;
- a source pin that `startSalesNavRun` has one caller;
- a hydrator test that accepts `'browser_extraction'`;
- a builder test that refuses an engine field.

---

## 10. Open questions for the Control Tower

- **Q1.** Is 073 (and 020) applied anywhere? The 073 header says no; the boundary doc says yes. This decides whether
  080 is a fresh ALTER or a live one.
- **Q2.** Allocate `store.ts` (the submission fields in `startSalesNavRun`, key lookup, 23505 disambiguation) and the two
  new `automationControlPlane/` files to B, or name their owner.
- **Q3.** The thread_runtime queue cannot express "final, do not retry". Should a final submission refusal dead-letter
  after the retry budget (harmless but noisy), or should orchestration add a non-retry ack outcome?
- **Q4.** Option (b), suspend and callback, changes the core resumable engine. Is it approved, or does phase 2 stay
  submit-only (a)?
- **Q5.** Activating the domain runtime in production (worker boot calling `activateProductionDomainRuntime`, two env
  flags). Until that happens, the workflow step is built and tested but cannot run. Whose decision is it?
- **Q6.** Today `/next` closes a run `refused/gate_closed` when a flag or acknowledgement read fails. The proposal
  changes unreadable to "refuse without a write" on `/next`, `/pages` and the lease. Accept this behaviour change?
- **Q7.** C: is usage metered per lead (a mid-run check, and a new refused code in F's 060), or per submission only?
- **Q8.** Legacy `POST /runs`: option A (route through the Control Tower, recommended) or option B (410)?
