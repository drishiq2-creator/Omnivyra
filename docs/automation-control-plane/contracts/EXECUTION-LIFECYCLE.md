# Contract: shared execution lifecycle (both engines; reported to workflows and to the customer)

Owner: Agent B. Status: **IMPLEMENTED locally (phase 3, 2026-11-29)** in
`backend/services/automationControlPlane/executionLifecycle.ts` (`lifecycleOf`, `toExecutionView`,
`readExtractionExecution`, `lifecycleEvent`). The lifecycle is part of `GET /api/salesnav/extractions/:id` as
`lifecycle`, `final`, `pauseKind` and `resumesAt`. Companion: `WORKFLOW-SUBMISSION.md`.

Phase 3 notes:
- The paused kinds follow A-Q3. A's "entitlement unavailable 5 times" ends in `paused_engine_unavailable/engine_offline`,
  so it is reported `paused` / `engine_unavailable`.
- **Auto-resume (A-Q4).** Only `paused_daily_cap` resumes on its own, through the quota at its next reservation.
  `paused_engine_unavailable` and `auth_expired` are NEVER resumed automatically in this programme. A person, or a
  workflow, calls `resumeExtraction`, which re-checks governance and entitlement.
- **Plan quota (A-Q3).** C decided `units: 0`, so no mid-run plan quota exists. At submission or resume it is a
  refusal (`entitlement_quota_exceeded`), never a run status.

## 1. Principle: no new run status

The run row (`salesnav_extraction_runs`, 073 + 020) already has a closed vocabulary that both engines write through
the same loop (`backend/services/salesNav/loop.ts`) and store (`store.ts`):

- open: `queued`, `running`, `paused_daily_cap`, `auth_expired`, `paused_engine_unavailable`
  (`contract.ts:183-203`);
- terminal: `completed`, `rate_limited`, `refused`, `failed`, `cancelled`, `unknown`, each with a closed code set
  (`contract.ts:214-233`; the 073 CHECK `:100-113`).

The lifecycle below is a **derived read model** over that row: status, `status_code`, `engine_selection_reason`,
`active_route`, `uncertain_page_index` and `effectiveRunStatus`. **No status, code or column is added for it.** Every
lifecycle state maps from run facts that already exist. A new status would also have to change the 073 CHECK, the
020 open-status index and the closed_at CHECK, and nothing here needs that.

The only schema need is migration 080 (submission identity). It is not a lifecycle change.

## 2. The lifecycle states

The same states are used for the extension and for Playwright. The engine is a separate field.

| Lifecycle state | From the run (exact) | Final? | What the submitter may do |
|---|---|---|---|
| `refused` (submission) | No run: `ControlPlaneSubmitResult.outcome = 'refused'` | yes, for that request | If `retryable` (`WORKFLOW-SUBMISSION.md` §1.3), retry the same request; otherwise do not |
| `awaiting_action` | `status='queued'` AND `engine_selection_reason='customer_intervention_required'` | no | Show the actions (`customerExecutionStatus.interventionActions`); resubmit with the same key to re-run selection |
| `pending` | `status='queued'` AND `engine_selection_reason IS NULL` (selection not recorded yet, or failed to record) | no | Wait / resubmit with the same key |
| `running` | `status='running'` (`active_route` = engine) | no | Wait; cancel |
| `paused` | `status IN (paused_daily_cap, auth_expired, paused_engine_unavailable)`; `pauseKind` = `scheduled_resume` (daily_cap, `resumesAt` = next UTC midnight) / `needs_reconnect` (auth_expired: logged_out / checkpoint) / `engine_unavailable` (lease_unconfirmed / engine_offline) | no | `resumeExtraction` (governance and entitlement are re-checked); cancel. Refused while `reconciliationRequired` |
| `completed` | `status='completed'` (`no_next_page`, `empty_first_page`) | yes | Consume the counts |
| `cancelled` | `status='cancelled'` (`user_cancelled`) | yes | none |
| `refused` (run) | `status='refused'` (`gate_closed`, `member_mismatch`, `quota_unreadable`, `reader_version_unsupported`, …): governance or identity stopped an existing run | yes | A new execution after the cause is fixed. Never with the same key: that returns this run |
| `failed` | `status IN ('failed','rate_limited')`; `retryAfter` from `retry_after_at` for rate_limited | yes | A new execution, after `retryAfter` when given |
| `outcome_unknown` | `status='unknown'` (any code), **or** the effective status from `effectiveRunStatus` when an open run is stale (`run_stale`, `SALESNAV_RUN_STALE_SECONDS`) | yes | **Never retried automatically.** Leads from the uncertain page may or may not exist. Show `reconciliationRequired`. A new execution needs a new key and a human decision. The one exception is an operator reconcile `confirmed_not_sent` of an `unknown/response_lost` run (either route): it moves the run to `paused` (`paused_engine_unavailable` / `lease_unconfirmed`, `pauseKind` `engine_unavailable`) - **never** to `running` (owner rule D3, QA I-1) - and only the customer's `resumeExtraction` (governance and entitlement re-checked) or a Control Tower re-selection executes it again |

Cross-cutting fields (always present in the view):
- `engine: 'extension' | 'cloud_browser' | null` (customer naming from `customerExecutionStatus.customerEngine`);
- `reconciliationRequired` and `neverStarted` (`store.toRunStatusView`);
- counts (`pagesRead`, `leadsRead`, `added`, `updated`, `heldForReview`, `skippedAlreadyHave`, `dropped`,
  `notReadOverCap`);
- `code` (the run's closed code, for diagnostics);
- `startedAt` and `closedAt`.

The view never carries the member id, lease owner or generation, vendor cursor, URL or user id. These are the rules
`customerExecutionStatus.ts` already applies.

**Read failure.** `readExtractionExecution` returns `'unreadable'`, never a state. A workflow must not treat it as
`failed` or as "not found". See the memory rules "read failure != absence" and "status collapse hides unknown".

### 2.1 Why these states and not fewer

- `outcome_unknown` stays separate from `failed`. Merging them would let a retry policy re-run a list whose last page
  may already have been read. That is the lost-response defect class.
- `refused` (run) stays separate from `failed`. A closed agreement or legal stop is a decision, not a fault, and
  retrying it is pointless.
- `awaiting_action` stays separate from `pending`. The customer must act; nothing will happen on its own.

## 3. ExecutionView (the one shape, returned by `readExtractionExecution`)

```ts
export interface ExecutionView {
  readonly v: 1;
  readonly runId: string;
  readonly lifecycle: 'pending' | 'awaiting_action' | 'running' | 'paused' | 'completed' | 'cancelled'
                    | 'refused' | 'failed' | 'outcome_unknown';
  readonly final: boolean;
  readonly pauseKind: 'scheduled_resume' | 'needs_reconnect' | 'engine_unavailable' | null;
  readonly resumesAt: string | null;           // scheduled_resume only
  readonly retryAfter: string | null;          // failed/rate_limited only
  readonly engine: 'extension' | 'cloud_browser' | null;
  readonly code: string | null;
  readonly reconciliationRequired: boolean;
  readonly neverStarted: boolean;
  readonly counts: { pagesRead; leadsRead; added; updated; heldForReview; skippedAlreadyHave; dropped; notReadOverCap };
  readonly submission: { source: 'manual' | 'workflow' | null; executionMode: 'interactive' | 'unattended' | null;
                         workflowExecutionId: string | null; stepId: string | null };   // from 080; null on pre-080 rows
  readonly startedAt: string; readonly closedAt: string | null;
  readonly execution: CustomerExecutionView;   // the customer-facing message/actions, unchanged
}
```

The manual `GET /api/salesnav/extractions/:id` returns the same data. Its current body is the run status view plus
`execution` (`controlTowerRoutes.ts:119-138`). It keeps those fields for compatibility and adds `lifecycle`, `final`,
`pauseKind` and `resumesAt`.

## 4. Event mapping (best-effort telemetry, existing vocabulary only)

Events go through `emitOrchestrationEvent` (`orchestrationEventService.ts:16-27`). The vocabulary is not extended.
`metadata.domain = 'browser_automation'`, `metadata.authority = 'runtime_control_tower'`, and
`metadata.lifecycle` = the state above. `correlationId` is `workflowExecutionId` when the run has one, else the
`runId`.

| Transition (performed by the Control Tower in app code) | Event | outcome |
|---|---|---|
| Submission accepted / refused | `OrchestrationPlanned` (today) | allowed / denied |
| Engine selected, run `running` | `OrchestrationStarted` | allowed |
| Resume accepted | `ExecutionResumed` | allowed |
| Pause applied | `OrchestrationPartial` (`lifecycle: 'paused'`) | allowed |
| Completed | `OrchestrationCompleted` | allowed |
| Cancelled / refused (run) / failed | `OrchestrationFailed` (`lifecycle` names which) | denied |
| Unknown | `OrchestrationFailed` with `lifecycle: 'outcome_unknown'`, `retryable: false` | denied |

Terminal transitions done inside SQL emit **nothing**. That covers `salesnav_run_lease_close_uncertain`, the handoff
and reconcile functions, the `stop_not_attempted` function, and the lazy stale close. Events are therefore
incomplete by construction, and the pull read (§3) is authoritative. Making push complete would need an outbox or
trigger. That is a new table, which the control-plane contract forbids, so it is not proposed.

Where B emits from: one `reportLifecycleTransition(run, from, to)` in `executionLifecycle.ts`. Its call sites are the
Control Tower functions B owns (submit, select, resume, cancel) and the governance closes in `loop.ts`. Emitting on
**every** loop/store close (`closeSalesNavRun`, `pauseSalesNavRun`) needs the store.ts allocation requested in
`WORKFLOW-SUBMISSION.md` §9. Until it is granted, events cover only the Control Tower's own transitions.

## 5. Mapping to the workflow step and thread_runtime

**Round 4 (implemented, `WORKFLOW-SUBMISSION.md` "Round 4"): `await_result` (default)**

| ExecutionView of the step's run | `bx_await` | thread_runtime execution |
|---|---|---|
| `pending` / `awaiting_action` / `running` / `paused` (any pauseKind), or `'unreadable'` | throws `StepAwaitingExternal` | `waiting` + marker checkpoint; queue entry acked, no retry |
| `completed` | completes; `ctx.awaited = { runId, counts }`; `bx_result` (dependent) runs | `completed` |
| `cancelled` / `refused` / `failed` (incl. rate_limited) / `outcome_unknown` (incl. stale open) | throws `StepTerminalOutcome` | `failed`, `terminal:bx_await:<lifecycle>:<code>` |
| none (submission refused finally, or no run by key) | `StepTerminalOutcome` `refused` / `run_not_found` | `failed` |
| not final and past `awaitTimeoutSeconds` from `startedAt` | `StepTerminalOutcome` `timeout` (run cancelled only with `onTimeout: fail_and_cancel_run`) | `failed` |

`outcome_unknown` is never re-submitted: a new attempt needs a new workflow execution (new key) and a human decision.
The table below is the phase-3 `submit_only` mapping, still valid for `completion: 'submit_only'`.

**Phase 3 / `submit_only`:**


| ExecutionView | Workflow step `bx_submit` (option (a), submit-only) | thread_runtime execution |
|---|---|---|
| Submission `refused`, retryable | throw `RetryableSubmissionError` | queue retry/backoff (before any side effect) |
| Submission `refused`, final | **completes** with `{ outcome: 'refused', reason }` (B-Q3, never throws) | the execution continues; nothing is dead-lettered |
| Any run state | step completes | the execution continues to its next step; downstream reads `readExtractionExecution` by submission key |

Option (b) (suspend and callback, needs orchestration approval) adds:
- non-final → execution `waiting`;
- final → continuation enqueued (`dedupKey 'bx_terminal:'+runId`) → `bx_collect` completes on `completed`;
- `bx_collect` throws a final error on `failed` / `refused` / `cancelled` / `outcome_unknown`, and the workflow
  decides what to do. For `outcome_unknown` it must not re-submit.

Engines map onto the lifecycle identically:
- the extension reports through `/next`, `/pages`, `/pause` and `/close`;
- Playwright reports through `driveRunUnderLease` (A), which calls the same `decideNextPage`, `submitPage`,
  `reportPause` and `reportClose`;
- the engine-specific stops are `paused_engine_unavailable` (engine_offline / lease_unconfirmed), `auth_expired`,
  and unknown/page_unconfirmed for a failed read. They are the same codes for both engines;
- E's validation failures arrive as unknown/`page_unconfirmed` or `structure_unrecognised`, so they show as
  `outcome_unknown`.

## 6. Invariants (tests in phase 2, each with a failing control)

1. Every (status, code) pair allowed by `SALESNAV_STATUS_CODES`, `SALESNAV_PAUSE_CODES` and the open statuses maps to
   exactly one lifecycle state. This is a table test generated from `contract.ts`, so adding a status without a
   mapping makes it fail.
2. `unknown` with any code is never `failed`, and is always `final: true`.
3. A stale open run reads as `outcome_unknown`, except when `neverStarted` is true. It then still reads
   `outcome_unknown` for the run but `neverStarted: true`; the row cannot prove more (`store.ts:374` R3-9 / F-8).
4. The view never contains `member_id`, `lease_owner`, `vendor_cursor`, `canonical_url` or `initiated_by` (a key
   scan of the serialised view).
5. `'unreadable'` is never mapped to a state.
