# ENTITLEMENT contract — plan entitlement and usage enforcement (Agent C)

Status: **ACCEPTED (register "C (entitlement)" 2026-11-29); IMPLEMENTED locally (phase 3) — see §7.** Migration
20270315000040 is NOT APPLIED anywhere. Baseline `integration/sn-exec-20261128` @ 9b3315b4e, worktree `C:/tmp/wsC2`,
branch `wsC2/entitlement-20261129`. Owner: Agent C. Readers: A (worker dispatch), B (Control Tower submission),
D (hand-out heartbeat lines share `pages/api/extension/commands.ts`), F (reviews migration 20270315000040).

Pricing HOLD (owner 11-13, "no rate-priced billing before new pricing + rate equalisation") is respected: this
contract changes **no price, no credit amount, no plan limit and no credit-ledger write**. It changes only *whether*
new quota-controlled work may start, and makes the existing monthly meter count each canonical request exactly once.

---

## 1. What exists today (evidence, file:line @ 9b3315b4e)

### 1.1 Three separate counters, one of them money

| Counter | Table / RPC | Unit | Atomic? | Idempotent? | Fail mode |
|---|---|---|---|---|---|
| Plan meter (the "usage" in this contract) | `usage_meter_monthly` (UNIQUE org,year,month — baseline.sql:33588) via `increment_usage_meter` (baseline.sql:2719, SECURITY DEFINER, upsert `+=`) | llm tokens / external api calls / automation executions per org per UTC month | yes (single upsert) | **no** — every call adds | writer `incrementUsageMeter` (usageMeterService.ts:17-63) ignores the RPC's returned `error` (supabase.rpc does not throw) and swallows throws: a lost increment is silent |
| Automation daily cap | `automation_usage` via `increment_automation_usage_if_allowed(p_org_id,p_limit)` (20260531_phase12_automation.sql:92-116) | actions per org per UTC day | yes (`ON CONFLICT ... WHERE < p_limit`) | no | caller automationService.ts:157-172 is **fail-closed** (null/throw → DAILY_LIMIT deny) |
| Credit ledger (money) | `credit_transactions` HOLD/CONFIRM/RELEASE via `reserveCreditsForWork` / `confirmCreditReservation` / `releaseCreditReservation` (creditExecutionServiceContracts.ts:364, 516, 598), unique `idempotency_key` (baseline.sql:34464, 38132) | credits | yes | yes (`<key>:hold/:confirm/:release`, getReservationKeys :247) | fail-closed |
| Sales Navigator daily safety cap | `salesnav_daily_quota` via `reserveSalesNavQuota` (salesNav/store.ts:562-592) | pages/reads per LinkedIn member per day | yes (074 RPC) | consume-on-reserve, never refunded (store.ts markPendingReservation doc) | **fail-closed** ("ANY error grants 0") |

Telemetry ledger: `usage_events` + dual-written `unified_transactions` via `logUsageEvent` (usageLedgerService.ts:165,
append-only, no unique key — a repeated call writes a second row).

None of the community-AI / extension / Sales Navigator automation paths touch the credit ledger
(communityAiActionExecutorRuntime.ts has no executeWithCredits / reserveCreditsForWork). They are governed only by the
plan meter. **This contract therefore works on the plan meter and does not touch credits** (which also keeps it
outside the pricing HOLD).

### 1.2 The fail-open path

`checkUsageBeforeExecution` (usageEnforcementService.ts:55-120) answers `{allowed:true}` when:
1. it throws anywhere (catch :116-119);
2. `resolveOrganizationPlanLimits` hits an error — that function itself converts every read error into
   "no plan" (planResolutionService.ts:47-49, 59-61, and limit/override read errors silently yield no limit :68-88),
   which `checkUsageBeforeExecution` then reads as unlimited (:64-66);
3. the `organization_plan_assignments` read errors (error ignored, :68-74);
4. the `pricing_plans` read errors (error ignored → `enforcement_enabled` undefined → not enforced, :76-86);
5. the `usage_meter_monthly` read errors (error ignored → usage 0, :89-97).

So an unreadable plan, plan flags or meter all mean "allowed". It is a read-then-act check (no reservation), so two
concurrent callers can both pass at `limit-1`.

### 1.3 Callers (production code)

| Caller | file:line | Kind | In this programme? |
|---|---|---|---|
| community-AI executor `runExecution` | communityAiActionExecutorRuntime.ts:688-698 (check), :781 → `recordUsage` :105-130 (meter on executed/sent_unverified only) | **new quota-controlled execution** (send boundary :702) | YES (Agent C owns the usage block) |
| extension hand-out | pages/api/extension/commands.ts:255-266 (check, `projected_increment: 1 + writesHandedOut`), counter :221, :437 | **new quota-controlled execution** (last point before the browser sends) | YES |
| AI gateway pre-call | aiGatewayProvidersOps.ts:260 (`llm_tokens`, projected 0), meter :512 | execution (LLM spend) | no — wider finding W-1 |
| external API execution | externalApi/execution.ts:171 (`external_api_calls`, +1), meter :209 | execution (vendor call) | no — wider finding W-1 |
| imports only (no call) | aiGatewayCore.ts:37, aiGatewayProvidersRetry.ts:39, communityAiActionExecutorContracts.ts:17 | — | no |

Read-only users of `resolveOrganizationPlanLimits` (display / planning, not execution): systemStateShared.ts:8,
pages/api/analytics/system-state.ts:364, aiModelRouter.ts:65, companyApiConfigService.ts:29, jobCostEstimator.ts:134,
usageAlertService.ts:39, creditAdvisor/*:43/:52, campaigns/ai/plan-v2.ts:99, campaigns/validate-frequency.ts:44,
company-plan-duration-limit.ts:28, organization/enforcement-state.ts:68, organization/usage-summary.ts:73,
super-admin/plans/get-organization-plan.ts:32, user/subscription.ts:40. These stay as they are (W-2).

Control Tower submission (`submitSalesNavExtraction`, salesNavEngineSelection.ts:255-308), worker dispatch
(`driveRunUnderLease`, no production caller — controlTowerWiring.ts:14-18) and SalesNav `/next` (loop.ts:180) have
**no plan entitlement at all** today; only the SalesNav daily safety cap.

### 1.4 Duplicate-charge protection today

- Credit ledger: DB unique idempotency key — sound, not used by these paths.
- Plan meter: **none.** One canonical community action can be metered more than once (an executor retry that
  re-runs `runExecution`; both persist copies) and an extension-executed write is metered **zero** times:
  `incrementUsageMeter` is called only from `recordUsage` (communityAiActionExecutorRuntime.ts:123) on a synchronous
  `executed`/`sent_unverified`; a browser dispatch returns `dispatched` (:722-729) and is never metered;
  `pages/api/extension/action-result.ts` and `communityAiExecutionResultService.ts` never meter.
- **Fifth review finding 2 (IMPORTANT, money/plan), confirmed:** the hand-out projection `1 + writesHandedOut`
  resets every poll (commands.ts:221) and the meter never grows for extension writes, so an org under its limit is
  handed one more write per poll, indefinitely. The check has no durable memory of what it handed out.
- community_ai_actions dedup: `(organization_id, idempotency_key)` unique index used by `persistExecutionResult`
  (communityAiExecutionResultService.ts:193-209; runtime copy communityAiActionExecutorRuntime.ts:162+) — protects the
  row, not the meter.

### 1.5 Concurrency and reservations today

- `increment_usage_meter`: atomic increment, but enforcement is a separate earlier read → check/act race.
- No reservation concept on the plan meter. Credits and the SalesNav cap have their own (not reusable: credits are
  money under the HOLD; the SalesNav cap is per member per day and consume-on-reserve by owner rule).

There are **two copies of `persistExecutionResult`**: communityAiExecutionResultService.ts:113 (used by commands.ts
dynamic import :293/:345/:385) and communityAiActionExecutorRuntime.ts:162 (used by executeAction :434 and by
action-result.ts via the `communityAiActionExecutor` barrel, action-result.ts:50). Any terminal-write hook must be in
both (or in one shared helper both call).

---

## 2. The contract

### 2.1 One decision function

New module `backend/services/entitlement/entitlementDecision.ts` (Agent C), exported names fixed by this contract:

```ts
export type EntitlementResource = 'automation_executions';          // only resource this programme uses
export type EntitlementRequestKey =                                  // the CANONICAL request, never a step/attempt/poll
  | `community_ai_action:${string}`                                  // community_ai_actions.id
  | `salesnav_run:${string}`;                                        // salesnav_extraction_runs.id (Control Tower run id)

export type EntitlementDecision =
  | { decision: 'allowed';        requestKey: string; claim: 'reserved' | 'consumed' | 'held'; newlyReserved: boolean;
      limit: number | null; used: number; outstanding: number; periodEnd: string }
  | { decision: 'quota_exceeded'; requestKey: string; limit: number; used: number; outstanding: number;
      allowedUntil: number; periodEnd: string; message: string; code: 'PLAN_LIMIT_EXCEEDED' }
  | { decision: 'unavailable';    requestKey: string; reason: EntitlementUnavailableReason; message: string;
      code: 'ENTITLEMENT_UNAVAILABLE' };

export async function decideEntitlement(input: {
  organizationId: string; resource: EntitlementResource; requestKey: EntitlementRequestKey; units: 0 | 1;
}, deps?: EntitlementDeps): Promise<EntitlementDecision>;

export async function settleEntitlement(input: {
  organizationId: string; resource: EntitlementResource; requestKey: EntitlementRequestKey;
  outcome: 'consume' | 'release' | 'hold_unknown';
  usageEvent?: { source_name: string; process_type: string; metadata?: Record<string, unknown> };
}, deps?: EntitlementDeps): Promise<{ status: 'settled' | 'already' | 'unavailable'; transitioned: boolean }>;
```

Rules every caller follows:
- **allowed** → proceed. **quota_exceeded** and **unavailable** → do NOT start the work; leave it provably unstarted
  (hand-out: row left unclaimed; executor: return `blocked` before the send boundary; Control Tower: refuse
  submission / leave the run queued; worker: do not claim). Never "try again" after the side effect (feedback rule).
- `unavailable` is any of: plan assignment / plan / plan_limits / overrides / meter / claim read or RPC returns an
  error, a non-2xx status, a blank or wrongly shaped answer (a null error is NOT an answer — the RPC must return
  exactly one typed row), a throw, or a timeout. **Fail-closed: unavailable blocks new quota-controlled work.**
- Genuinely absent configuration keeps today's declared meaning, proven by a successful read: no plan assignment, a
  plan with `enforcement_enabled=false`, `allow_overage=true`, or no limit row → `allowed` with `limit:null`
  (unlimited). The claim is still recorded so metering stays exactly-once.
- Customer-actionable messages (returned to the UI verbatim; no internals):
  - quota_exceeded: "Your plan's monthly automation allowance is used up ({used} of {limit}). Nothing was sent.
    Upgrade your plan or wait until {periodEnd} when it resets."
  - unavailable: "We couldn't confirm your plan's usage allowance just now, so nothing was started and nothing was
    charged. Please try again in a few minutes. If this keeps happening, contact support (reference {code})."

### 2.2 Canonical request key — one charge per canonical request

| Path | Key | One unit covers |
|---|---|---|
| community-AI executor (api / rpa / browser / manual-simulated) | `community_ai_action:<action.id>` | every mode, the single API→browser fallback, executor retries, re-persists |
| extension hand-out | `community_ai_action:<row.id>` (same key as the executor) | every chain step (open_thread → continue_thread), every poll, every re-offer after recovery |
| Control Tower submission | `salesnav_run:<run id>` | the whole run (all pages, engine changes, resubmits of the same list — `submitSalesNavExtraction` already returns the same run, :277-293) |
| worker dispatch / SalesNav `/next` | `salesnav_run:<run id>` (same key as submission) | lease takeovers, crash recovery, retries |

Same key ⇒ the RPC returns the existing claim: **no duplicate reservation, no double charge**. A different step,
attempt, lease or poll is never a new key.

### 2.3 Claim lifecycle (the reservation)

```
           decide(units=1)                 settle(consume)                  
  (none) ──────────────────▶ reserved ─────────────────────▶ consumed   (meter += 1, once; usage_events row, once)
                               │  ▲   settle(hold_unknown)        ▲
                 settle(release)│  │ decide (retry of a          │ settle(consume) (operator resolves 'executed')
                               ▼  │  proven-unsent request)     │
                            released ◀──── settle(release) ──── held   (outcome unknown: counts, not metered)
```
- **reserved / held count against the limit** (`outstanding`); consumed is in the meter (`used`); released counts
  for nothing. Decision: `allowed` iff `used + outstanding + units <= allowedUntil` (`allowedUntil =
  limit * (1 + grace_percent/100)`, the existing formula usageEnforcementService.ts:99).
- `consume` from reserved, held or released (a late result after a release still meters — the work happened) or
  from no claim (a request dispatched before this change, or whose reserve was lost): exactly one meter increment,
  in the same transaction as the state change. `consumed` is final: never released, never re-metered.
- `release` from reserved / held only. Never from consumed (completed work is never un-charged).
- `hold_unknown` from reserved: the lost-response class (OUTCOME_UNKNOWN). It keeps counting (we may have sent) but
  is not metered until an operator resolves it (`executed` → consume, `not_sent`/`skipped` → release).
- A claim is accounted in the UTC month it was reserved (year/month on the claim); consume increments THAT month's
  meter row, so reservation and actual agree even across a month boundary.
- `units: 0` (check-only) records nothing and meters nothing: used where the owner has not decided a meter unit
  (Sales Navigator, §2.6 / O-1); it still fails closed on unavailable and (QA m-2) refuses once the quota is
  EXHAUSTED: allowed only while `used + outstanding + 1 <= allowed_until` (the same capacity test as a units-1 reserve),
  i.e. refused when `used + outstanding >= allowance` - not only when the org is already over. NULL = no limit.

### 2.4 Concurrency (migration 20270315000040 — necessary)

No existing RPC is idempotent on the plan meter (`increment_usage_meter` adds on every call;
`increment_automation_usage_if_allowed` is a different daily counter with no key). A key-less retry would charge
twice, so one migration is needed. It adds an **idempotency/claim register for the existing meter — not a ledger**:
no amounts of money, no credits, no costs; `usage_meter_monthly` stays the only counter and `usage_events` the only
usage ledger.

`supabase/migrations/20270315000040_usage_meter_claims.sql` (+ `rollbacks/usage_meter_claims_rollback.sql`):
- `public.usage_meter_claims(id uuid pk, organization_id uuid not null, resource_key text not null check
  (resource_key = 'automation_executions'), request_key text not null check (request_key ~ '^(community_ai_action|salesnav_run):'),
  units integer not null check (units in (0,1)), state text not null check (state in ('reserved','held','consumed','released')),
  period_year int not null, period_month int not null, reserved_at, settled_at, consumed_at, updated_at,
  unique (organization_id, resource_key, request_key))`; index `(organization_id, resource_key, period_year,
  period_month) where state in ('reserved','held')`. RLS enabled, zero policies.
- `public.usage_claim_reserve(p_org uuid, p_resource text, p_request_key text, p_units int, p_allowed_until numeric)`
  returns exactly one row `(decision text, claim_state text, newly_reserved bool, used bigint, outstanding bigint)`.
  Inside one transaction: upsert the org's current `usage_meter_monthly` row (no-op `ON CONFLICT DO NOTHING`), then
  `SELECT ... FOR UPDATE` it — this row lock serialises every reserve/settle of that org-month, closing the
  check/act race; existing claim → return it unchanged (released → re-reserve under the same limit test);
  otherwise test `used + outstanding + p_units <= p_allowed_until` (NULL = unlimited) and insert. Plan values are
  passed in by the caller (same pattern as `increment_automation_usage_if_allowed(p_limit)`), so the plan-merge rule
  stays in one place (planResolutionService.ts).
- `public.usage_claim_settle(p_org uuid, p_resource text, p_request_key text, p_outcome text)` returns one row
  `(status text, transitioned bool, claim_state text)`; on a transition to consumed it calls the existing
  `public.increment_usage_meter(...)` with `p_automation_executions = units` for the claim's period — reuse, not a copy.
- Grants: `REVOKE ALL ... FROM PUBLIC, anon, authenticated, service_role` on table and both functions, then
  `GRANT EXECUTE ... TO service_role` on the functions only; `SECURITY DEFINER SET search_path = public`; postcondition
  block asserting the ACLs both ways (feedback: default-ACL GRANT narrows nothing). Agent F reviews ordering/rollback
  and registers the version in `scripts/migrations/version-reservations.json` (F owns that file).

The JS layer: a **strict** plan read (new `resolveOrganizationPlanLimitsStrict` in planResolutionService.ts, returning
`'unavailable'` on any error/status/shape fault; the existing `resolveOrganizationPlanLimits` becomes a wrapper with
its unchanged fail-open behaviour for its read-only callers) plus strict reads of `pricing_plans.enforcement_enabled,
allow_overage, grace_percent`, then one RPC. Any RPC result other than exactly one well-typed row → `unavailable`.

### 2.5 Reconciliation: reservation vs actual

The source of truth for "did the work happen" is the work row (community_ai_actions status + skip_reason through the
existing certainty classifier `classifyPersistedCertainty`, communityAiPersistedStatus.ts:226, used by communityAiOutcomeResolution.ts:102; the SalesNav
run row for runs). Settlement is derived from it, never from the reporter:

| Terminal row state | settle outcome |
|---|---|
| `executed`; `skipped`+`SENT_UNVERIFIED` | consume |
| `skipped`+`OUTCOME_UNKNOWN` (any lost-response class) | hold_unknown |
| `failed`; `skipped` with any other reason (never_claimed, CONTACT_SUPPRESSED, OPERATOR_RESOLVED_NOT_SENT, …); blocked | release |
| non-terminal (pending/approved/scheduled/leased) | nothing — the reservation keeps counting |

Settle points (each idempotent; any one suffices):
1. **At the terminal write**: one helper `settleCommunityActionEntitlement(row)` called after a successful terminal
   update in BOTH `persistExecutionResult` copies (covers executor, scheduler, auto-rules, hand-out gate refusals,
   action-result). Its failure never fails the write (the send is already recorded) — the claim stays counted.
2. **action-result idempotent branches** (action-result.ts:143-172): a duplicate or late report of an already
   terminal row re-runs the settle from the row's persisted state, repairing a crash between persist and settle.
   So a result reported late or twice meters exactly once.
3. **Operator resolution** (communityAiOutcomeResolution.ts after the CAS write :210) and dispatch recovery
   (engagementDispatchRecoveryService.ts never-claimed release :135-150): settle from the new state.
4. **Backstop sweep** (new job): claims `reserved`/`held` whose work row is terminal → settle by the table above.
   Note (memory rule): a new cron job never fires unless it is in ALWAYS_RUN_JOBS — registration is outside Agent C.

### 2.6 Path-by-path use

| Path | When | units | On quota_exceeded / unavailable | Settle |
|---|---|---|---|---|
| community-AI executor (communityAiActionExecutorRuntime.ts:688-698, Agent C) | before the send boundary, replaces `checkUsageBeforeExecution` | 1 | `{status:'blocked', error:{code}}` as today; unavailable is new and blocks | terminal write (§2.5-1); `recordUsage`'s `incrementUsageMeter` is removed and its `logUsageEvent` moves into the settle helper, emitted only when `transitioned` |
| extension hand-out (commands.ts:255-266, Agent C) | per write row before claim; replaces the `1 + writesHandedOut` projection (the counter is deleted) | 1 | `continue` — row left unclaimed (provably unsent) | action-result terminal write + idempotent branches (§2.5-1/2) |
| Control Tower submission (`submitSalesNavExtraction`, Agent B) | after the gates, before `startSalesNavRun` creates a run; for a resubmit the same run id | 0 until O-1 | refuse `entitlement_quota_exceeded` / `entitlement_unavailable`; nothing created | run close: consume if ≥1 page was accepted (completed work is kept), else release |
| worker dispatch (Agent A) / SalesNav `/next` | before claiming the run lease / before each `reserveSalesNavQuota` | 0 (re-check of the same key) | do not claim; run stays queued and is offered again; never closes the run on `unavailable` | — |

Hand-out and executor share the key, so an action the executor already reserved at `dispatched` is not reserved a
second time when handed out; rows dispatched before deploy (no claim) are reserved at hand-out.

### 2.7 Cancellation and recovery without losing completed work

- Cancel of an unclaimed community action (no lease) → release. Cancel of a leased (handed-out) row cannot prove
  "unsent" → no release; wait for its result, the reaper or operator resolution.
- Crash between reserve and work → the claim stays reserved and counted (toward less sending, never more); the
  recovery that terminalises the row releases it (never_claimed) or holds it (unknown).
- SalesNav run cancel / failure / takeover: pages already accepted stay accepted; the run claim is consumed if any
  page was accepted, released only if none. Lease takeover reuses the run key → no new reservation.
- Never: release a consumed claim, re-meter a consumed claim, or retry the work because a settle failed.

### 2.8 What does not change

Plan limits, prices, credit costs, the credit ledger, `increment_automation_usage_if_allowed`, the SalesNav daily cap,
`checkUsageBeforeExecution` itself for its other callers, and the read-only plan display paths.

---

## 3. Files Agent C would change (phase 2)

| File | Change | Owner per register |
|---|---|---|
| `backend/services/entitlement/entitlementDecision.ts` (new) | `decideEntitlement`, `settleEntitlement`, `settleCommunityActionEntitlement`, messages | C |
| `backend/services/planResolutionService.ts` | extract a strict core (`resolveOrganizationPlanLimitsStrict`); keep the existing export's behaviour | C (existing entitlement service) |
| `backend/services/communityAiActionExecutorRuntime.ts` | usage block :688-698 → `decideEntitlement`; `recordUsage` :105-130 / :781 → settle helper | C (usage block) |
| `backend/services/communityAiActionExecutorRuntime.ts` :162+ (`persistExecutionResult` runtime copy) | call the settle helper after a successful terminal write | **not explicitly owned** — needs coordinator OK (open question O-3) |
| `backend/services/communityAiExecutionResultService.ts` :212-252 | call the settle helper after a successful terminal write | C (metering lines, per coordinator) |
| `pages/api/extension/commands.ts` :219-266, :437 | per-row `decideEntitlement(units 1)`; remove `writesHandedOut` | C (usage-check lines) |
| `pages/api/extension/action-result.ts` :143-172 (+ after :326 persist) | idempotent re-settle on duplicate/late reports | C (metering lines, per coordinator) |
| `supabase/migrations/20270315000040_usage_meter_claims.sql` + `rollbacks/usage_meter_claims_rollback.sql` (new) | §2.4 | C (allocated version) |
| tests: new unit + realschema suites; update the 21 suites that mock `usageEnforcementService`/`usageMeterService` (e.g. extensionHandoutPlanLimitChain.test.ts) | each assertion paired with a failing control | C |

Proposed changes in files Agent C does not own (to be made by their owners):
- B: `salesNavEngineSelection.ts` `submitSalesNavExtraction` — call `decideEntitlement({units:0|1, requestKey:
  'salesnav_run:'+runId})`; refusal reasons `entitlement_quota_exceeded` / `entitlement_unavailable`; settle at run
  close (the run-close owner).
- A: worker claim path — `decideEntitlement` re-check before claiming; no claim on non-allowed.
- `communityAiOutcomeResolution.ts` after :210 and `engagementDispatchRecoveryService.ts` after :150 — settle helper
  call (owner to be named by the coordinator).
- F: `version-reservations.json` entry for 20270315000040; review of grants/rollback/postconditions.
- Cron owner: register the backstop sweep in ALWAYS_RUN_JOBS.

---

## 4. Wider findings (other modules affected by fail-open — report only, NOT changed in this programme)

- **W-1** `checkUsageBeforeExecution` fail-open (§1.2) also governs LLM spend (aiGatewayProvidersOps.ts:260; projected
  0, so it only blocks once usage is already past the limit) and external API calls (externalApi/execution.ts:171).
  An unreadable plan/meter lets both run unmetered-against-limit.
- **W-2** `resolveOrganizationPlanLimits` turns every read error into "no plan / no limit" (planResolutionService.ts
  :47-49, :59-61, :68-88). Read-only callers then show "no limit" / "unlimited" instead of "unknown" (enforcement-state,
  usage-summary, subscription, system-state, validate-frequency, plan-v2, company-plan-duration-limit, aiModelRouter,
  jobCostEstimator, companyApiConfigService, creditAdvisor). Feedback rule "read failure != absence".
- **W-3** `incrementUsageMeter` (usageMeterService.ts:48-62) ignores the RPC's returned `error` and is not idempotent:
  lost increments are silent, retried calls double-count. Affects LLM (aiGatewayProvidersOps.ts:512) and external API
  (externalApi/execution.ts:209, `void`) metering.
- **W-4** `increment_automation_usage_if_allowed` (20260531_phase12_automation.sql:101-110): the first action of the
  day is an INSERT that bypasses `p_limit` (a limit of 0 still allows 1). No idempotency (a retry consumes again —
  toward less, so low risk).
- **W-5** `plan_limits` has no unique `(plan_id, resource_key)` (baseline.sql:31708 pk only): a duplicate row makes the
  effective limit depend on row order (planResolutionService.ts:68-75 last-wins).
- **W-6** override `monthly_limit = NULL` cannot express "unlimited for this org": `overrides.x ?? planLimits.x`
  (planResolutionService.ts:91-94) falls through to the plan limit.
- **W-7** Two drifting copies of `persistExecutionResult` (communityAiExecutionResultService.ts:113 and
  communityAiActionExecutorRuntime.ts:162); any terminal-write invariant must be kept in both.
- **W-8** `logUsageEvent` (usage_events / unified_transactions) has no idempotency key; a repeated call is a second
  telemetry row (credit_usage_log is protected separately by the credit path).

## 5. Risks

- R-1 Fail-closed will refuse work during a Supabase blip that today goes through; the message says nothing was sent
  or charged. Hand-out refusals are silent re-offers (row stays unclaimed).
- R-2 Behaviour change for orgs already over their limit with extension writes: today they get ~1 write per poll; after
  the change they get none. Customer-visible; needs the owner's sign-off (it is the intended fix).
- R-3 Reservations that never settle (a leased row whose extension vanished, an unresolved OUTCOME_UNKNOWN) hold quota
  until recovery/operator resolution. Direction is "less sending", but support needs to see held claims.
- R-4 The meter will start counting extension writes (it never did). Monthly usage numbers rise for orgs using the
  extension — not a price change, but a visible usage change under the pricing HOLD; owner should confirm (O-2).
- R-5 Migration 040 is a new table + 2 SECURITY DEFINER functions — needs F's review and its own apply ask; until applied
  the RPC is absent and every new path answers `unavailable` (fail-closed), so deploy order matters: apply before code.
- R-6 21 test suites mock the old usage services; updating them must not turn the mock into the thing defended.

## 6. Open questions for the owner / coordinator

- O-1 Sales Navigator meter unit: should a Control Tower run consume 1 `automation_executions` unit (or nothing, or a
  new resource) under the pricing HOLD? Proposal: `units: 0` (check-only, fail-closed) until decided.
- O-2 Is counting extension-executed writes in the monthly meter acceptable under the pricing HOLD (it is a usage, not a
  price, change)? The fifth-review finding requires it.
- O-3 Ownership of the runtime `persistExecutionResult` copy (communityAiActionExecutorRuntime.ts:162+) for the
  one-line settle call — Agent C, or keep it in the usage block via `recordUsage` only (then non-persisted executor
  outcomes rely on the sweep)?
- O-4 Confirm the claim register in 040 is acceptable as "not a second ledger" (it holds no amounts, only state per
  canonical request key). Alternative considered: a `usage_metered_at` column + CAS on each work table — rejected:
  one column per work table and no shared reservation count.
- O-5 Should `allow_overage=true` plans still record claims (proposal: yes, for exactly-once metering) and should
  `outstanding` reservations be shown in usage-summary?
- O-6 Who owns the backstop sweep job and its ALWAYS_RUN_JOBS registration?

---

## 7. Implementation (phase 3, 2026-11-29)

Binding decisions applied (register "C (entitlement)"): C-O1 Sales Navigator runs claim `units: 0`; C-O2 extension
writes are counted in `automation_executions`; C-O3 Agent C owns the settle calls in both `persistExecutionResult`
copies, `communityAiOutcomeResolution.ts` and `engagementDispatchRecoveryService.ts`; C-O5 overage plans still record
claims, the usage summary is unchanged; C-O6 the settlement sweep is Agent C's, ON by default, key in ALWAYS_RUN_JOBS.

### 7.1 Interface (what A and B call)

`backend/services/entitlement/entitlementDecision.ts`:
- `decideEntitlement({ organizationId, resource: 'automation_executions', requestKey, units: 0 | 1 })` →
  `allowed | quota_exceeded | unavailable` (each with `message` for the customer). Never throws.
- `decideSalesNavRunEntitlement({ organizationId, runId })` → the same decision with `units: 0` (check only, records
  nothing, fail-closed). **B** calls it at submission and resume; **A** calls it after claiming the run lease
  (unavailable → release the lease, not attempted, retry next poll; register A-Q3).
- `communityActionRequestKey(id)` / `salesNavRunRequestKey(id)` → the canonical key, or `null` for a non-uuid (the
  caller then treats the request as `unavailable`).
- `settleEntitlement`, `settleCommunityAction`, `settleCommunityActionFromStoredRow`, `settlementForCommunityActionRow`,
  `settlementForExecutionResult`, `runEntitlementSettlementSweep`.

### 7.2 Where it is wired

| Point | File | Behaviour |
|---|---|---|
| executor plan check | communityAiActionExecutorRuntime.ts (runExecution, before the send boundary) | `units: 1`; not allowed → `blocked` with `PLAN_LIMIT_EXCEEDED` or `ENTITLEMENT_UNAVAILABLE` |
| executor metering | communityAiActionExecutorRuntime.ts `recordUsage` | settles from the attempt's result (consume / hold / release; `dispatched` none); `incrementUsageMeter` and the cost-less `logUsageEvent` removed (§7.6) |
| both terminal writes | `persistExecutionResult` in communityAiActionExecutorRuntime.ts and communityAiExecutionResultService.ts | settle from what the write stored (non-terminal = none) |
| extension hand-out | pages/api/extension/commands.ts | per write row `units: 1` on the action key; `writesHandedOut` removed; not allowed → row left unclaimed |
| extension result | pages/api/extension/action-result.ts | terminal (duplicate / late) branches and the late-after-operator branch re-settle from the stored row; `skip_reason` added to the row read |
| operator resolution | communityAiOutcomeResolution.ts (after the CAS write) | settle from the resolution |
| dispatch recovery | engagementDispatchRecoveryService.ts (never-claimed release) | release |
| sweep | backend/scheduler/entitlementSettlementCronJob.ts + cron.ts + ALWAYS_RUN_JOBS `entitlementSettlementSweep` | every 10 min, settle-only, off switch `ENTITLEMENT_SETTLEMENT_SWEEP_DISABLED=true` |
| strict plan read | planResolutionService.ts `resolveOrganizationPlanLimitsStrict` | legacy `resolveOrganizationPlanLimits` unchanged |

### 7.3 Activation / deploy order

1. Agent F reviews 20270315000040 (+ rollback) and registers it; apply is its own owner ask.
2. **Apply 0040 BEFORE deploying this code.** With the code live and 0040 absent, every executor send and every
   extension write hand-out answers `unavailable` (fail-closed by contract) — customer-visible.
3. The sweep needs no switch: it is inert until 0040 exists and only settles existing claims.
4. Customer-visible effects to tell the owner: (a) a Supabase outage now blocks new automation sends instead of
   letting them through; (b) extension writes are now counted in the monthly automation usage; (c) an org at its
   limit no longer gets one extra extension write per poll.
5. Rollback order: code first, then `rollbacks/usage_meter_claims_rollback.sql` (consumed units stay in the meter).

### 7.4 Proof (local, 2026-11-29)

- `backend/tests/realschema/entitlement_usage_meter_claims.test.ts` on a throwaway PG17 (127.0.0.1:55523, built by
  `C:/omnivyra-archive/tools/agentC/entitlement-pg.sh`: CI bootstrap + the exact baseline DDL of usage_meter_monthly /
  increment_usage_meter + 0040): 21/21. 12 concurrent sessions never exceed allowed_until 5; one key from 8 sessions
  reserves once; a consume settled by 10 sessions meters 1; late consume after release meters once; release / hold
  after consume change nothing; grants. **Failing control:** the same suite against a reserve WITHOUT the meter-row
  `FOR UPDATE` fails the 12-session test (over-admission). Migration apply, re-apply, rollback, re-rollback,
  re-apply: all exit 0 with postconditions.
- `backend/tests/unit/entitlementDecision.test.ts` (fail-closed matrix with paired controls, limits, keys, mapping,
  sweep, strict plan read), `extensionHandoutPlanLimitChain.test.ts` (rewritten: finding 2, fail-closed hand-out),
  `extensionWriteMeteringExactlyOnce.test.ts` (metered once: duplicate, late, after operator, crash repair, chain),
  `entitlementSettlementCronJob.test.ts`. **Failing control:** the hand-out and metering suites against base
  9b3315b4e: 16 of 24 fail (finding 2, fail-closed, every metering assertion).
- 24 existing suites whose subject is not entitlement carry the allow-all double
  (`backend/tests/helpers/entitlementDoubles.ts`), the explicit successor of their `allowed: true` usage mock.

### 7.5 `unavailable` keeps unsent work re-executable (fix on 7dd28f01c, coordinator 2026-11-29)

`unavailable` is not a decision about the work: the reserve runs before the send boundary, so nothing was sent and
nothing was claimed. At 7dd28f01c the executor returned `blocked`, which was persisted as terminal `skipped` — a
transient Supabase outage lost the action. Now:

| Caller | On `unavailable` | Bound / visibility |
|---|---|---|
| manual execute route (passes `send_boundary`) | executor throws `EntitlementUnavailableError` before the boundary → the route's existing pre-send path releases its lease (and the stamped key) → 503 `EXECUTION_NOT_STARTED`, `retryable: true`; row keeps its status | the human sees the 503 at once |
| scheduler (passes `send_boundary`) | same throw → the scheduler's existing pre-send path releases its lease | `execution_result.scheduler_pre_send_failures` + `last_pre_send_error` (`ENTITLEMENT_UNAVAILABLE (...)`); at `SCHEDULER_MAX_PRE_SEND_FAILURES` (5) terminal `failed` + notify |
| every other `persist: true` caller (auto rules, automation, engagement APIs, bulk) | a non-terminal `blocked` / `ENTITLEMENT_UNAVAILABLE` result that executeAction does NOT persist; row keeps its status | `execution_result.entitlement_unavailable_attempts` / `last_entitlement_unavailable_reason` / `_at`; at `ENTITLEMENT_UNAVAILABLE_MAX_ATTEMPTS` (5) terminal `failed` `ENTITLEMENT_UNAVAILABLE_EXHAUSTED` (`sent: false`, user-retryable) + notify |
| extension hand-out | row left pending and unclaimed (unchanged), offered on the next poll; the attempt is logged | the hand-out re-decides every poll |

`quota_exceeded` is unchanged: terminal `blocked` → `skipped` / `PLAN_LIMIT_EXCEEDED`, like every plan-limit refusal.

### 7.6 Review follow-ups (Agent F on 7dd28f01c; coordinator 2026-11-29)

- **F40-1** the rollback refuses while any claim is `reserved`/`held` (table locked first, count only); it drops only
  consumed / released history; the meter keeps every consumed unit. Proof: `C:/omnivyra-archive/tools/agentC/entitlement-rollback-proof.sh`.
- **F40-2** the forward postcondition proves MAINTAIN (PG17), column-level privileges both ways and no PUBLIC ACL entry;
  each new check fires on a failing-control grant.
- **F40-3** (Control Tower decision) a consume of a `released` claim meters it (the work happened) and raises an
  operator-visible anomaly: one `audit_logs` row (`table: usage_meter_claims`, `metadata.anomaly:
  consumed_after_release`, the canonical key, the action id) and an error log `ENTITLEMENT_CONSUMED_AFTER_RELEASE`
  naming the key - no payload, no secrets. `usage_claim_settle` returns `prior_state` for this.
- **Ledger anomaly — which case.** At 9b3315b4e the executor's `recordUsage` called `logUsageEvent({ source_type:
  'automation_execution' })` with no cost on every synchronous executed / sent_unverified run; usageLedgerService's hard
  mode refuses a cost-less non-exempt row with a critical `pricing_missing` anomaly, so **no usage_events row was ever
  written** and an anomaly fired per run. At 7dd28f01c the settle path made the same call on **every consume, now
  including extension writes** - it fired MORE often. Fix: the settle path no longer calls `logUsageEvent`; the unit is
  recorded once in `usage_meter_monthly` (+ the claim). The ledger contents equal base (no row), the spurious critical
  anomaly is gone, and nothing is priced (pricing HOLD). Writing a zero-cost `internal` row instead was rejected: it
  would add rows under action_key `auto_post` (charge_mode fixed_credits) that billing reconciliation reads as usage
  without a credit charge - a new billing signal under the HOLD.

### 7.7 W-9: contact-governance `unavailable` follows the same pre-send rule (coordinator 2026-11-29)

The executor's contact gate persisted `CONTACT_GOVERNANCE_UNAVAILABLE` (an unreadable suppression store, before the
send boundary) as terminal `skipped`. It now uses the one pre-send rule of §7.5, generalised per gate
(`preSendUnavailable` / `recordPreSendUnavailableAttempt` in communityAiActionExecutorRuntime.ts):
- a caller with `send_boundary` gets `PreSendUnavailableError` (code `CONTACT_GOVERNANCE_UNAVAILABLE`) and releases;
- any other caller gets a non-terminal result, the attempt is recorded (`execution_result.contact_governance_unavailable_attempts`,
  `last_contact_governance_unavailable_reason` / `_at`), and after 5 in a row: terminal `failed`
  `CONTACT_GOVERNANCE_UNAVAILABLE_EXHAUSTED`, `sent: false`, notified.
- Unchanged and terminal: `CONTACT_SUPPRESSED` and `CONTACT_IDENTITY_UNRESOLVED`.
- Hand-out: an unreadable store already leaves the row pending and unclaimed (re-offered next poll) - now pinned by a
  test, with a suppression control (terminal skipped, never offered).
- The manual execute route already answers 503 for it from its own gate before the executor (unchanged).
