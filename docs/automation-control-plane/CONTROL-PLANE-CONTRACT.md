# Automation Control Plane — shared contract (Sales Navigator, milestone 1)

Owner request 2026-11-28 (Workstream 4). Status: **built and tested locally only.** Nothing here is applied,
deployed or enabled anywhere. `SALESNAV_EXTENSION_LEGAL_CLEARED` / `SALESNAV_RPA_LEGAL_CLEARED` stay unset, so
every path below ends refused before any extraction.

This file is the contract other workstreams build against: Workstream 2 (tenant sessions), the extension
(`C:/omnivyra-extension`), the Playwright worker, and the TPIG integration.

## 1. One job record, one loop

| Concern | The one place | Not allowed |
|---|---|---|
| Job record | `salesnav_extraction_runs` (073) + forward migration `20270315000020` | a second job/queue/session table |
| Engine holder | `active_route` (`extension` \| `rpa`) | a second "engine" field |
| Engine instance + fencing | `lease_owner`, `lease_generation`, `lease_expires_at` (20270315000020) | in-memory or per-engine locks |
| Execution loop | `backend/services/salesNav/loop.ts` (`decideNextPage`, `submitPage`, `driveRunUnderLease`) | a per-engine loop |
| Page reservation | `pending_page_index` / `pending_granted` via `POST /runs/:id/next` | reading without a reservation |
| Ingestion | `submitPage` → screen → `ingestLeadBatch` | another ingestion path |
| Certainty vocabulary | `communityAiPersistedStatus.ts` `SendCertainty` / `mayAutoResend` | a run-specific vocabulary |

## 2. Run lifecycle (status vocabulary unchanged)

Statuses and codes are exactly 073's closed CHECK. No status was added.

```
submit (Control Plane) --> queued --(engine selected)--> running --(pages)--> completed | refused | failed |
                             |                              |                 cancelled | rate_limited | unknown
                             | (customer intervention:      +--> paused_daily_cap / auth_expired --> running
                             |  stays queued, nothing runs)
                             +--> cancelled (user)

running + lease lapsed with a page reserved --> unknown / response_lost  (uncertain_page_index = that page)
unknown / response_lost --(reconcile: actor + 'confirmed_not_sent')--> paused_engine_unavailable / lease_unconfirmed
   at the same page --(customer resume: governance + entitlement re-checked)--> running        (QA I-1, owner rule D3)

lease-managed run paused with a page reserved --> paused, uncertain_page_index = that page   (review 2 S4-2)
   --(reconcile 'confirmed_not_sent')--> paused, page cleared --(resume)--> running
   --(reconcile 'outcome_unknown')----> unknown / response_lost
lease-managed run closed / cancelled with a page reserved --> closed, uncertain_page_index recorded (final)
lease-managed run stale-closed with a page reserved --> unknown / response_lost (not run_stale)
queued run idle for the stale window, member starts another run --> unknown / run_stale       (review 2 S4-9)
```

The reconciliation reopen is `unknown/response_lost → paused_engine_unavailable / lease_unconfirmed` (an existing,
resumable pause; no new status). It needs a recorded `uncertain_page_index`, the same page index, a non-null actor, and
the explicit resolution `confirmed_not_sent`. It NEVER lands in `running` (QA I-1, owner rule D3: "Operator resolution
must not automatically trigger another send or extraction. Any subsequent execution requires the normal Runtime Control
Tower policy and authorisation"): no engine - worker or extension - can claim a paused run (`salesnav_run_lease_claim`
requires `running`), so the page is read again only after the customer's resume (`resumeExtraction`: route gate + TPIG
and entitlement re-checked) or a Control Tower re-selection. The same rule holds on both routes (the SQL does not branch
on `active_route`), and a 020 postcondition proves the function never writes `running`. Every other `unknown` code
stays final. A paused run with an uncertain page cannot be
resumed: `resumeSalesNavRun` answers `reconciliation_required`, and the `uncertain_page` CHECK refuses `running`
with an uncertain page for any writer. Every applied reconciliation is recorded on the run (S4-7): `reconciled_by`
(the actor), `reconciled_at`, `reconcile_resolution`, `reconciled_page_index`. The last decision is the one kept.

## 3. Lease and fencing semantics

All lease state changes go through six `SECURITY DEFINER` functions (`SET search_path = public, pg_temp`,
`REVOKE ALL … FROM PUBLIC, anon, authenticated`, EXECUTE for `service_role` only). Each takes one row lock
(`SELECT … FOR UPDATE`) and returns `(outcome, generation, expires_at, engine)`.

| Function | Succeeds when | Effect |
|---|---|---|
| `salesnav_run_lease_claim(run, org, engine, owner, ttl)` | run `running`, `engine = active_route`, lease free or lapsed, **no reservation outstanding** | `generation + 1`, owner, expiry |
| ″ | same owner, live (also with its own page reserved) | `already_held`: a renew in place - extends expiry, same generation, never a close |
| ″ | lapsed **with** a reservation | **closes the run `unknown/response_lost`**, `reconciliation_required` |
| `salesnav_run_lease_renew(run, org, owner, generation, ttl)` | live holder at that generation, run `running` | extends expiry; a lapsed lease is **never** renewed (`lease_expired`) |
| `salesnav_run_lease_release(run, org, owner, generation)` | holder, no reservation outstanding | clears the lease, `generation + 1` |
| `salesnav_run_lease_handoff(run, org, expected_generation, from_owner, to_engine, to_owner, ttl)` | compare-and-set on `expected_generation`; lease free, lapsed, or held by `from_owner`; no reservation | changes `active_route` (and optionally the instance), `generation + 1` |
| ″ | lapsed with a reservation | closes the run `unknown/response_lost`, `reconciliation_required` |
| `salesnav_run_lease_reconcile(run, org, actor, page_index, resolution, expected_generation)` | see §2; review 3 R3-3: CAS on `expected_generation` (else `generation_mismatch`, nothing written) | `unknown/response_lost`: `reopened` (into `paused_engine_unavailable / lease_unconfirmed`, never `running`; `generation + 1`) or `kept_unknown`; paused with an uncertain page: `cleared` or `closed_unknown` (`generation + 1`); records the decision. Operator route: `POST /api/super-admin/salesnav/reconcile-page` |
| `salesnav_run_lease_stop_not_attempted(run, org, owner, generation, page_index, status, code, retry_after_at)` | review 3 R3-3 / W3: the live holder at that generation, run `running`, `page_index` = its reservation | pauses (`auth_expired`) or closes (route-reportable terminal) with the reservation released and NOT recorded uncertain; lease released, `generation + 1` (`released_not_attempted`) |
| `salesnav_run_select_engine(run, org, engine, reason, detail)` | open run, no live lease, no reservation | records the selection; `queued → running` when an engine is chosen |

Claim, re-claim and renew set `last_activity_at = now()` (S4-4). The lazy stale close keys on that column.

**TTL** (`runLease.SALESNAV_RUN_LEASE_TTL_SECONDS` = 110 s, S4-4) is set from the extension reader's longest window
between two renewals of one page, `SALESNAV_READER_MAX_PAGE_SECONDS` = 81 s (from `li15Worker.js`: /next answer 15 s,
pacing floor 20 s, render 20 s, a last tab attempt 10 s, a poll 1 s, /pages request 15 s). That leaves a 29 s
margin. It is also shorter than `SALESNAV_RUN_STALE_SECONDS` (120 s), so a run whose lease is live is never stale.
(The extension comments name a 180 s stale window, "contract v2.4"; the server constant is 120 s. The TTL is below
both.)

Owners name the **claimant**, not only the session (S4-5):
- `ext:<40 hex>` is a one-way hash of the verified extension session plus the claimant's `leaseInstance`
  (`runLease.extensionLeaseOwner(session, instance)`). The extension sends the instance; the server derives the owner.
- `wkr:<workerId>.<bootNonce>.<instance>` is one drive in one worker process (`runLease.workerLeaseOwner` +
  `instanceLeaseOwner`; `driveRunUnderLease` draws a fresh instance per call). A restarted worker has a new boot
  nonce, so it is a different holder.
- Two loops of one session, or two drives of one process, are therefore two holders. The second is refused
  (`held_by_other`) while the first one's lease is live.

CHECKs bind owner kind to engine (`ext:` only while `active_route = 'extension'`, `wkr:` only for `rpa`).
`/lease` claim, renew and release are accepted only from a session whose user has bound the run's own LinkedIn
member (S4-3).

**Writers of the lease columns** (S4-8): the eleven lease / engine-selection / reconciliation columns are writable
only through the functions above. `service_role` has no table-level UPDATE on `salesnav_extraction_runs`, only
UPDATE on every other column. A direct UPDATE of a lease column by the application role fails with 42501. A
migration that adds a column must `GRANT UPDATE (col) … TO service_role`, and the 20270315000020 postcondition
fails closed until it does.

Fencing, enforced in three layers:

Fencing on a **lease-managed** run (§7a), enforced in three layers:

1. **Before work**: `decideNextPage` and `submitPage` renew the presented `(owner, generation)` first. In
   `decideNextPage` this happens before any decision that writes (S4-6), including the member-mismatch close, which
   is decided from the request body. Anything but `renewed` refuses `409 LEASE_REQUIRED` / `LEASE_FENCED` before the
   cap is consumed, a lead is screened or the run is closed. A route's stop report (`/pause`, `/close`) is accepted
   only from the holder of the presented lease. A user's Cancel is not fenced. The current generation is never
   returned to a refused caller.
2. **On every write**: the reservation (`markPendingReservation`), the page record, and every engine close or pause
   (`recordSalesNavPage`, `closeSalesNavRun`, `pauseSalesNavRun` from the loop and the route reports) are guarded
   UPDATEs. They also match `lease_owner`, `lease_generation` and `lease_expires_at > now`, so a superseded holder
   changes no row. On a legacy run the same writes match `lease_generation = 0` instead (`store.LEGACY_UNLEASED`).
3. **For any writer**: trigger `salesnav_extraction_runs_lease_fence` does three things:
   - refuses a decreasing generation (SQLSTATE 23514);
   - refuses any change of `lease_owner` or `active_route` without a new generation (SQLSTATE 23514);
   - on a lease-managed run, records a reservation as uncertain when a pause or close clears it without the page
     being recorded (S4-2).

Correctness rests on the generation (a database compare-and-set). The expiry check in layer 2 compares the
database's `lease_expires_at` with the **app** clock (S4-11; this is deliberate). The skew is only ever in the safe
direction:
- a fast app clock makes a live holder look lapsed sooner; its write changes no row and it must stop;
- a slow app clock lets a holder whose lease just lapsed in the database write until the app clock catches up. That
  holder is still the current one: nothing has superseded it, because claim and handoff check expiry with the
  database clock and bump the generation, and the generation predicate then fences it.

No clock is involved in deciding that a holder was superseded.

An engine that loses its lease **stops**: `driveRunUnderLease` ends at the first `LEASE_*` refusal, never re-claims
on its own, and does not release a lease that is no longer its own.

### Uncertain outcomes

A lapsed lease does not prove the page was not read. Classification (shared vocabulary):

| Run state | Certainty | Automatic handoff |
|---|---|---|
| no reservation outstanding | `confirmed_not_sent` | allowed |
| reservation outstanding, lease live | `in_flight` | no |
| reservation outstanding, lease lapsed | `outcome_unknown` | no → closed `unknown/response_lost` |
| `unknown` (any code) | `outcome_unknown` | no |

`runLease.mayHandOffAutomatically` is `mayAutoResend(classifyRunPageCertainty(run))`.

### Idempotency

- A duplicate `/next` for an outstanding reservation re-issues it and does not consume the cap again (existing).
- A page submitted again after it was recorded finds no reservation → `409 NO_RESERVATION`, nothing ingested (existing).
- The same batch submitted twice **at once**: review 4 F-4 made `submitPage` single-flight per reservation. Before
  screening and ingesting, a submission claims the reservation (`page_submit_claimed_at`, a CAS: running, at that
  page, that page reserved, the fence, no live claim). The other submission ingests nothing and answers
  `503 PAGE_SUBMIT_IN_PROGRESS` (unconfirmed: the client keeps its outcome and resubmits). The record clears the claim.
  A failed submission releases its own claim, and a new reservation clears any claim. A claim older than
  `SALESNAV_PAGE_SUBMIT_CLAIM_SECONDS` (110 s) is void (a crashed submitter). A page behind the run's position is
  `page_already_recorded`. A submission that outlives the claim window can still race a resubmission; its second
  ingest is a PI no-op (no new person, no new evidence row; proven on the real schema).

## 4. Engine selection rules (`backend/services/automationControlPlane/salesNavEngineSelection.ts`)

`submitSalesNavExtraction(ctx, { provider, url })`. `ctx` is the verified tenant and user. The body has no engine
field, and none is read.

1. `provider` must be `linkedin_sales_navigator`; the URL goes through `parseSalesNavUrl` (allowlist +
   canonicalisation, `page` parameter dropped).
2. The provider account is the user's bound member from `memberBinding.activeExtensionBinding`. An unreadable
   store is refused (`store_unreadable`), never treated as "unbound".
3. Gates are evaluated per engine, **before a run exists**: `salesNavRouteGate(ctx, transport)` (legal switch →
   tenant flags → acknowledgement), then the governance step. If no engine's gate is open, the result is
   `refused / gate_closed` with the per-engine reasons.
   - Default governance `GOVERNANCE_NOT_EVALUATED` is **closed** (`tpig_agreement:not_evaluated`). TPIG's composer is
     not on this branch. Integration wires
     `(ctx, t, gate) => composeSalesNavWithTpig(gate, await assertIntegrationAgreement(...))`. Trap: in TPIG `off` mode
     `assertIntegrationAgreement` returns a null decision, and the composer treats that as closed. So SalesNav cannot
     open while TPIG is off. The integration has to decide that ordering on purpose.
4. One canonical run per member (073's unique index): the same list returns the same run (`existing_run`,
   `idempotent: true`). A concurrent duplicate loses the insert and adopts the winner. A different list while one is
   open is refused (`run_already_open`). New runs are created `queued`, under transport `extension`.
5. Choice:
   - **extension**: the gate is open, a live session (`ExtensionPresence`) has `product === 'salesnav'`, and that
     session's user is bound to the **same** member;
   - else **Playwright**: the gate is open, `RPA_LOGIN_DISABLED` is false, `WorkerRuntimeAvailability.available() === true`,
     and `TenantSessionEligibility.forMember({ organizationId, memberId })` answers `eligible: true`;
   - else **customer_intervention_required**: the run stays `queued`, which a CHECK enforces.
6. The choice and why are recorded on the run (`engine_selection_reason` ∈ {`extension_eligible`,
   `playwright_eligible`, `customer_intervention_required`}, `engine_selection_detail` e.g.
   `extension:no_live_session,playwright:rpa_login_disabled`). Resubmitting re-evaluates a `queued` run and never
   re-routes a run that has already started.

### Ports other workstreams implement

```ts
interface TenantSessionEligibility {            // Workstream 2
  forMember(i: { organizationId: string; memberId: string }): Promise<
    | { eligible: true; sessionRef: string }
    | { eligible: false; reason: 'unavailable' | 'no_session' | 'session_invalid' | 'unreadable' }>;
}
interface WorkerRuntimeAvailability { available(): Promise<boolean | 'unreadable'> }   // worker
interface ExtensionPresence {                   // extension heartbeat with product
  liveSessions(org: string): Promise<ReadonlyArray<{ userId: string; product: string | null }> | 'unreadable'>;
}
type SalesNavGovernance = (ctx, transport, gate) => Promise<{ allowed: boolean; reason: string }>;   // TPIG
```

Any answer other than an explicit positive (`eligible: true`, `true`, `product: 'salesnav'`, `allowed: true`),
including a throw, counts as ineligible or closed.

## 5. Unified result contract

| Call | Answer |
|---|---|
| `submitSalesNavExtraction` | `refused{reason, gates?}` \| `engine_selected{runId, engine, reason, detail, idempotent}` \| `customer_intervention_required{runId, detail, idempotent}` \| `existing_run{runId, engine, reason, idempotent:true}` |
| lease functions / `runLease.ts` | `{ outcome, generation, expiresAt, engine }`; `store_unreadable` for any non-answer |
| `decideNextPage` | `read{pageIndex, pageUrl, position, maxLeads}` \| `paused` \| `stop{status, code}` \| refusal `{http, error}` incl. `LEASE_REQUIRED` / `LEASE_FENCED` / `LEASE_UNREADABLE` |
| `submitPage` | `ok{accepted, created, updated, skippedDuplicates, heldForReview, dropped, quotaRefused, run}` \| refusal |
| `driveRunUnderLease` | `{ stoppedBy, pagesSubmitted, released }` |
| extension HTTP | `POST /runs/:id/lease {action: claim\|renew\|release, leaseInstance, leaseGeneration?}` → `200 {outcome, leaseGeneration, leaseExpiresAt}` \| `409 {error:'LEASE_REFUSED', outcome}` \| `403` (not the run's member) \| `400` \| `404` \| `503`; `/next`, `/pages`, `/pause`, `/close` take `leaseGeneration` + `leaseInstance`. The client contract is `EXTENSION-LEASE-PROTOCOL.md` |

Both engines hand `ingestLeadBatch` the same records for the same page. The only difference is
`capture_transport` (provenance). The canonical identity (`translateSalesNavLead(...).normalized`) is identical.

## 6. Operational vs designed (as of this branch)

| Capability | State |
|---|---|
| Lease, fencing, handoff, reconcile, selection SQL | **Built and proven on a local PG17 replay** (unit + real-schema + concurrent connections). Not applied to any shared, E2E or Production database. |
| Lease enforcement in the loop and extension routes | **Built, unit-tested.** Not deployed. |
| Extension client using the lease | **Not built.** `C:/omnivyra-extension` does not call `/lease` and does not send `leaseGeneration`. Enforcement is per run (§7a), so today's builds keep working on the runs they can reach (legacy runs); the client contract is `EXTENSION-LEASE-PROTOCOL.md`. |
| Playwright engine | **Designed only.** `driveRunUnderLease` is the driver, tested with a synthetic reader. No Playwright reader is wired, RPA login is disabled (owner decision #17), and no worker runtime or tenant session source exists. Playwright is never eligible today. |
| Extension eligibility | **Designed only.** The default presence (`extension_sessions.last_seen`) does not record the product, so it never yields `product: 'salesnav'`. The extension is never eligible until a heartbeat carries the session's product. |
| TPIG | **Not wired.** Default governance is closed. |
| Control Plane route (HTTP) | **Not built.** The service exists. The existing `POST /api/salesnav/runs` (customer chooses `transport`) is unchanged. |
| Reconciliation | **Function only.** There is no operator UI or route. |
| Legal | **Stopped.** Every path ends `refused / gate_closed` (`legal_not_cleared`). |

## 7. Deploy order (when the owner asks)

1. Apply `20270315000020` (after 073/074) **before** any of this server code is deployed. The store READS the new
   columns (`RUN_COLUMNS` selects `lease_*`, `uncertain_page_index`, `engine_selection_*`) and the legacy guard
   WRITES against `lease_generation`, so code deployed without the migration fails closed on every Sales Navigator
   run read (`STORE_UNREADABLE`) - it never silently skips the fence. The migration alone changes no behaviour for
   the current code (new columns with defaults, functions nobody calls yet). It is idempotent, and its postconditions
   RAISE on any drift.
2. Deploy server code. Existing runs and every run started by today's `POST /api/salesnav/runs` are legacy runs
   (§7a) and keep working with the released extension builds.
3. Ship an extension build that implements `EXTENSION-LEASE-PROTOCOL.md` (claim, renew, release, `leaseGeneration`
   + `leaseInstance` on every run call).
4. Remove legacy mode (§7a) in a later server release.
5. Rollback: revert the code first, then run `rollbacks/salesnav_run_lease_fencing_rollback.sql`. It refuses while
   any open run holds a live lease, has a page reserved under a lease, or is waiting for reconciliation.

### 7a. Transition: legacy runs and lease-managed runs (review 2 S4-1)

Enforcement is decided **per run**, from durable state in the row, never from what a caller sends:

| Run | Marker | `/next`, `/pages`, `/pause`, `/close` |
|---|---|---|
| **legacy** | `lease_generation = 0`: no lease function has ever changed its holder | the pre-lease behaviour, unchanged. The engine writes carry `lease_generation = 0` as a guard (`store.LEGACY_UNLEASED`), so a legacy write that loaded the run before a first claim changes no row. |
| **lease-managed** | `lease_generation >= 1`: set by the first claim, handoff, release, uncertain close, reconcile or engine selection | lease required (`409 LEASE_REQUIRED` / `LEASE_FENCED`) |

- A run becomes lease-managed the first time an engine claims it, or when the Control Plane selects its engine
  (`salesnav_run_select_engine` bumps the generation). Every Control Plane run that can execute is lease-managed.
- A lease-managed run never falls back to legacy. The generation never decreases (trigger
  `salesnav_extraction_runs_lease_fence`), and `service_role` cannot write the lease columns directly (S4-8). This
  holds even with no current holder, for example after a release.
- An extension build that speaks the protocol can claim a legacy run, which makes it lease-managed from then on. A
  claim while a legacy page reservation is outstanding closes the run `unknown/response_lost`, because the page may
  have been read. That is the same rule as for a lapsed lease.
- **Legacy mode is removed** (every run lease-managed: `isLeaseManaged` returns true, and `/runs` starts runs
  already claimed) after **an extension release that speaks the lease protocol is the minimum supported build**,
  that is, when no supported build is left that sends `/next` without `leaseGeneration`. Until then, removing it would
  break Sales Navigator extraction for every existing client.

## 8. Provider authentication is an EXECUTION precondition, not an assignment precondition (Round 4, 2026-11-29)

Owner rule (supersedes "LinkedIn sign-in is reported but never blocks a run" wherever that is read as "an engine may
start without it"): a request may exist while it waits for authentication; the run may be created, assigned and its
lease claimed; but **no engine starts a provider operation without positive evidence of provider authentication AND
of the bound provider account, obtained for that operation**. A heartbeat is never that evidence. A session is never
used for a different provider account.

| Stage | Extension engine | Playwright engine |
|---|---|---|
| request acceptance | `salesNavEngineSelection.submitSalesNavExtraction` -> `submitInner` (shape, membership, binding, idempotency, governance, entitlement) - no auth needed | same |
| run (job) creation | `store.startSalesNavRun` (queued), called only from `submitInner` | same |
| engine assignment | `evaluateEngineEligibility` + `recordSelection` -> `salesnav_run_select_engine` (availability is advisory: heartbeat, product, token, binding, membership) | same; needs the worker + an eligible tenant session (a stored session marked reauth_required is `session_session_invalid` -> not selected) |
| lease claim | `extensionRoutes.leaseHandler` claim (run's own member, governance) - no auth evidence needed | `driveRunUnderLease` claim (`salesnav_run_lease_claim`), after the dispatcher's governance |
| provider authentication | THIS `/next`'s `attestedMemberId` + `attestation` (REQUIRED by default; rollback env `SALESNAV_EXTENSION_ATTESTATION_REQUIRED=false` exactly - EXTENSION-LEASE-PROTOCOL.md 12.3; never a plaintext-session rollback) | E's identity probe on the NEUTRAL page (server bytes; `openSalesNavReaderSession` is ok only on a match) |
| provider-account identity | `attestedMemberId` == run.member_id | `ReaderSession.observedMemberId` == run.member_id (`salesNavDispatchLoop.prepare`) |
| execution authorisation (first provider op) | `decideNextPage`'s `providerEvidence` hook (`extensionRoutes.providerEvidenceHook`) on the loop's OWN read, immediately before a NEW reservation (review R-7: one read decides both), then the fenced reservation | `prepare` -> `proceed`, then `decideNextPage` reserves -> `readPage` |
| refusal | pause `auth_expired/logged_out` (not attempted, nothing reserved); a positively attested other member keeps `refused/member_mismatch` | pause `auth_expired/logged_out` (not attempted, nothing reserved), mismatch included (A-Q3) |

Engine choice is unchanged: extension when eligible -> Playwright when eligible and authorised -> customer
intervention. An engine known to be unauthenticated at assignment (Playwright's stored session) is passed over for the
eligible alternative before anything runs, and the alternative still needs its own evidence. After assignment nothing
switches automatically: an auth pause waits for the customer (a resubmission returns the same run on the same engine),
and only a run whose page is `confirmed_not_sent` could ever be handed to another engine (`mayHandOffAutomatically`;
automatic re-selection belongs to B, A-Q4 - not built). Tests: `backend/tests/unit/authEligibility*.test.ts`.
