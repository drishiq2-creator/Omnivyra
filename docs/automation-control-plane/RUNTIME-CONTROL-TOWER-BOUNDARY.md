# Runtime Control Tower: the boundary with Omnivyra AI Workflow / Orchestration

Owner addendum, 2026-11-28. The Runtime Control Tower decides how browser automation runs. The Chrome extension and
Playwright are its execution adapters. It must fit inside the existing Omnivyra orchestration architecture. That rules
out a second orchestration engine, queue, job table, scheduler, session registry or ingestion service.

Status: **built and tested locally only, on branch `wsA/control-tower-integration-20261128`.** Nothing has been
applied, deployed or enabled.

> **Corrections, 2026-11-29 (Agent B, phase 3; `contracts/WORKFLOW-SUBMISSION.md` §0 has the evidence).**
> - **073/074/075 are APPLIED in Production** (release record SALESNAV-073-075, 2026-11-21). 020 and every
>   2027031x migration are applied nowhere. Every programme migration that alters the runs table sets
>   `lock_timeout` / `statement_timeout`.
> - The durable workflow runtime is **inert in Production**: no production code registers a step builder
>   (`registerDomainStepBuilders` is reached only from `activateProductionDomainRuntime`, whose only caller is a
>   stress script). The worker's `wireDistributedRuntime` fails `NO_BUILDER` before its env gate and the error is
>   logged. Activating it is an owner decision.
> - `automation-tasks` HAS a producer, gated by `AUTOMATION_RUNTIME_ENABLED` (`orchestrator.ts:494-510`).
> - The legacy `POST /api/salesnav/runs` no longer bypasses the Control Tower (section 3, item 4).
> - Execution-time governance: the route gate AND TPIG are evaluated at lease claim/renew, `/next`, `/pages` and
>   resume (`executionGovernance.ts`), not only at submission.
> - A `browser_extraction` workflow step exists (section 2.1).
- `SALESNAV_EXTENSION_LEGAL_CLEARED` and `SALESNAV_RPA_LEGAL_CLEARED` are not `'true'`, so every submission ends at the
  legal stop.
- RPA login stays disabled.

All line numbers below refer to base `5a0703ff5` plus this branch.

## 1. What already exists

The repo has no single generic "AI Workflow engine". It has the following parts, each with its own owner.

| Layer | What it is | Where |
|---|---|---|
| Durable workflow runtime | All queued work goes through one step registry (`registry.build(hydrated)`, "no alternate code path exists"). It covers a closed `WorkflowType` set: content, recovery, replay, topology, long-form, campaign, social publish and provider reconciliation. | `backend/services/orchestration/distributed/workflowStepRegistry.ts:14`, dispatch `:157`; `workflowExecutionTypes.ts:30`; domain builders `domain/registerDomainStepBuilders.ts:62-77`; engine `backend/services/threadRuntime/resumableWorkflowEngine.ts:64`; tables `thread_runtime_queue_entries` / `_workers` / `_executions` / `_leases` |
| BullMQ topology | The named queues. The `automation-tasks` queue has a consumer and a flag-gated producer (`AUTOMATION_RUNTIME_ENABLED`, `orchestrator.ts:494-510`; the manifest note at `:89` is stale - Agent A fixes it). | `backend/queue/workerTopologyManifest.ts:61` (`QUEUE_TOPOLOGY`), `:89` |
| Cron / scheduler | Every recurring job is a `scheduleWorker` entry, gated per job. Jobs that run regardless of org activity are listed in `ALWAYS_RUN_JOBS`. | `backend/scheduler/cron.ts:448`; `backend/services/intentExecutionService.ts:151` |
| Lead / campaign planning | Plans automation without running it ("No queues, no schedulers"). The executor is a stub. | `backend/services/leadIntelligenceOrchestration/orchestrator.ts:385`; `backend/services/automationExecution/index.ts:19`; `backend/queue/jobProcessors/automationTaskProcessor.ts:94` |
| Orchestration events | The orchestration event vocabulary. It is fire-and-forget, never throws, and writes `capability_audit_log`. | `backend/services/orchestration/orchestrationEventService.ts:64`; `backend/security/audit/SecurityAuditService.ts:145` |
| Extension sessions | Session heartbeats (`extension_sessions.last_seen`). | writer `pages/api/extension/commands.ts:133`; product vocabulary `backend/services/extensionSessionService.ts:10` |
| Playwright sessions | The one RPA session store (`rpa_sessions`). | `backend/services/rpaWorker/rpaSessionStore.ts:18` |
| RPA dispatch | The platform handler map. It has no Sales Navigator handler. | `backend/services/rpaWorker/rpaWorkerService.ts:358`, `:399` |
| Sales Navigator job record + loop | One job record, one lease and one page loop, shared by both engines. Its contract forbids "a second job/queue/session table". | `supabase/migrations/20270217000073_salesnav_extraction_runs.sql:82`, `20270315000020`; `backend/services/salesNav/loop.ts`, `runLease.ts`; `docs/automation-control-plane/CONTROL-PLANE-CONTRACT.md:14` |
| Engine selection (the Control Tower's decision) | The URL goes in. The Control Tower validates it, resolves the tenant and member, applies the per-engine legal/tenant gate and TPIG, creates one run, and chooses an engine or asks for customer intervention. | `backend/services/automationControlPlane/salesNavEngineSelection.ts:199` |

Before this branch, `submitSalesNavExtraction` had no production caller. Only tests called it. The web page started
runs through the transport-specific `POST /api/salesnav/runs`
(`backend/apiHandlers/salesNav/uiRoutes.ts:136`, `startSalesNavRun` with a client-supplied `transport`). That route
bypassed engine selection.

## 2. The boundary

**Orchestration owns WHAT and WHEN.** It decides that a list should be imported: a campaign or lead-intelligence step,
a workflow, or a person on the Sales Navigator page. It also owns recurring timing (cron) and cross-domain workflow
state (thread_runtime).

**The Runtime Control Tower owns HOW.** For one submitted list it decides:
- whether it may run at all (legal stop, tenant gate, TPIG);
- which adapter runs it (extension or Playwright);
- the single run record and its lease/fencing;
- the page loop, reconciliation, and what the customer is told.

No adapter, route or orchestration step chooses an engine itself.

| Concern | Owner | The one place |
|---|---|---|
| Entry point for "extract this list" | Control Tower | `submitSalesNavExtraction` (`salesNavEngineSelection.ts:199`). HTTP: `POST /api/salesnav/extractions` (`backend/apiHandlers/salesNav/controlTowerRoutes.ts`) |
| Production ports (governance, sessions, worker, presence) | Control Tower | `backend/services/automationControlPlane/controlTowerWiring.ts` (`controlTowerEngineDeps`: TPIG step, `RPA_TENANT_SESSION_ELIGIBILITY`, worker NOT available, product-aware presence) |
| Job record, lease, page loop, ingestion | Control Tower (salesNav) | `salesnav_extraction_runs`, `runLease.ts`, `loop.ts`, `ingestAdapter.ts`. No thread_runtime row, no BullMQ job, no new table |
| Customer-facing status / intervention | Control Tower | `backend/services/automationControlPlane/customerExecutionStatus.ts`. HTTP: `GET /api/salesnav/extractions/:id` |
| Orchestration event for a submission | Orchestration (existing registry) | `emitOrchestrationEvent({ event: 'OrchestrationPlanned', metadata: { domain: 'browser_automation', authority: 'runtime_control_tower' } })` from `controlTowerRoutes.ts` (`submissionEvent`) |
| Recurring sweeps (e.g. a stale-run closer) | Orchestration's cron | A `scheduleWorker` entry in `backend/scheduler/cron.ts` (plus `ALWAYS_RUN_JOBS` if it must run for inactive orgs). Today it is lazy, inside `startSalesNavRun`. Owned by Workstream D |
| Governance (TPIG) step | Workstream D | Wired into `controlTowerWiring.ts` as `governance:` |
| Playwright session eligibility | Workstream B | `TenantSessionEligibility` over `rpa_sessions`, wired into `controlTowerWiring.ts` as `sessions:` |
| Playwright execution | Workstream B (adapter) | The worker claims the run through `claimRunLease` and drives `loop.ts`. No separate RPA queue for Sales Navigator |
| Extension execution | Agent C (adapter) | The extension finds the run through `/api/salesnav/runs/open` and holds the lease |

### 2.1 How an orchestration step will submit

**Built (2026-11-29, Agent B), inert until the owner activates the domain runtime.** The `browser_extraction`
workflow type (`workflowExecutionTypes.ts`, hydrator allowlist) has ONE submit-only step `bx_submit`
(`domain/browserExtractionWorkflowStepBuilder.ts`, production hook `production/productionBrowserExtractionHooks.ts`).
It calls the SAME `submitSalesNavExtraction` as the manual route with the canonical `ExtractionSubmission`
(source `workflow`, policy `unattended`, key `${executionId}:bx_submit`), so a retried step returns the same run in any
status (migration 20270315000080). A final refusal completes the step with the refused result; only a retry-safe one
throws. Downstream steps read the run with `executionLifecycle.readExtractionExecution`. The original plan read: when
one does, it calls
`submitSalesNavExtraction(ctx, { provider, url }, controlTowerEngineDeps())`.
- `ctx` is the tenant and the initiating user.
- The step treats the returned `runId` as an external reference, the way a BOLT step treats its `run_id`.
- The step must not enqueue a BullMQ job or a thread_runtime entry to execute the extraction. The run is executed by
  whichever adapter holds its lease.

Making it a workflow step needs a `WorkflowType` member, which is the orchestration owners' decision. That step would
only submit and poll; it would never execute pages.

### 2.2 Why salesnav runs are not thread_runtime executions

The Sales Navigator run is an applied (Production, 2026-11-21), CHECK-constrained job record (073) with page-level certainty fencing
(`uncertain_page_index`, lease generation). thread_runtime cannot express that a page might have been read: a lost
page response must end the run as `unknown`, never retry forward. Mirroring the run into thread_runtime would create
two job records for one job, which `CONTROL-PLANE-CONTRACT.md:14` forbids. The run is therefore reported to
orchestration through events, not duplicated into it.

## 3. What this branch changed

1. **`POST /api/salesnav/extractions`**
   - Tenant-scoped through `requireTenantAccess`, then the legal stop.
   - When neither engine's legal switch is exactly `'true'`, it answers the fixed `SALESNAV_LEGAL_STOP_BODY`. This
     happens before the body is read, before any binding lookup, before any run can exist, and before any event.
   - It reads `{ url }` (and an optional `provider`). It never reads a transport or engine.
2. **`GET /api/salesnav/extractions/:id`** returns:
   - the run's counters, without the transport;
   - `execution`: the engine chosen and why, or "needs your action" items.
3. **The Sales Navigator page**
   - It submits the URL only, and shows the Control Tower's choice or the actions needed.
   - "Check again" resubmits the same list. The same run is re-evaluated (`salesNavEngineSelection.ts`, idempotent
     resubmit).
   - ~~The legacy `POST /api/salesnav/runs` and `GET /api/salesnav/runs/:id` are unchanged for existing clients.~~
4. **(2026-11-29, fifth review finding 1)** The legacy `POST /api/salesnav/runs` goes through `submitSalesNavExtraction`
   with the body's `transport` IGNORED (legacy 201 shape kept, `Deprecation` header). `startSalesNavRun` has exactly one
   caller, the Control Tower entry (source-pinned). Resume goes through `resumeExtraction` (governance + entitlement).

## 4. Not operational yet, and why

These items are honest gaps, not done work. The fact that an interface exists does not mean the feature works.

1. **The legal stop is closed.** Every submission ends at 403 `legal_not_cleared`. This is intended and stays until
   the owner's legal decision.
2. **Governance is TPIG's step, and TPIG is off.** Agent E (2026-11-28) wired `tpigSalesNavGovernance()`
   (`governanceTpig.ts`) as the default and in `controlTowerWiring.ts`. With `TPIG_ENFORCEMENT_MODE` unset (`off`, its
   default) TPIG answers no decision, so every engine is still refused `tpig_agreement:not_evaluated` ("the agreement
   Omnivyra needs for it is not in place"). Opening it needs TPIG `observe`/`enforce` plus an accepted agreement:
   an owner decision, not engineering.
3. **The extension can now be chosen - once the migration is applied.** The heartbeat records the product from the
   signed session token (`backend/services/extensionHeartbeat.ts`; writers: `/api/extension/commands` and every signed
   Sales Navigator call of an active session) into `extension_sessions.product` (migration `20270315000030`, NOT
   APPLIED anywhere). Until it is applied the heartbeat falls back to the pre-column write and presence still sees
   `product: null` (`extension:product_not_salesnav`). Applying it is its own owner ask.
4. **Playwright is never chosen.** Remaining blockers:
   - RPA login is disabled (owner decision #17): the selection stops at `playwright:rpa_login_disabled`, and the wired
     `RPA_TENANT_SESSION_ELIGIBILITY` answers `login_disabled` before any read;
   - the worker port stays `WORKER_RUNTIME_NOT_WIRED` on purpose: `driveRunUnderLease` has no production caller (no
     worker job drives a Sales Navigator run). Wiring "available" without that consumer would route runs nowhere.
     This is an engineering gap (a worker consumer under the existing queue/registry), plus the soak plan.
   - `rpa_sessions` encryption (20270315000010) is not applied.
5. **Resolved by SN switch-on P2 (2026-12-11).** The per-transport LinkedIn-notice acknowledgement is retired:
   `POST /api/salesnav/ack` answers 410 `ACK_REPLACED_BY_AGREEMENT` and the route gate no longer reads it. Its steps
   3-4 are the SN agreement - approved in the catalogue, then the company's acceptance (one acceptance, company-wide,
   every transport). The rpa gate therefore needs no acknowledgement of its own. (Was: the page recorded the notice
   for `transport: 'extension'` only, so an eligible Playwright gate would have refused with `ack_missing`.)
6. **The workflow step exists but nothing enqueues it, and the domain runtime is not active in Production** (section 2.1). The orchestration event is written. Nothing consumes
   it yet.
7. **No production read was made.** Every statement about tables is from the repo's migrations and code.
