# Contract: migration graph for the Runtime Control Tower programme

Owner: **Agent F** (migration + extension release readiness). Other agents read this file and propose changes in
their reports; only Agent F edits it.

Baseline: server `integration/sn-exec-20261128` @ `9b3315b4e` (branch `wsF2/migration-release-20261129`).
Written 2026-11-29, phase 1 (investigation only). No migration was edited, replayed or applied to produce it.
Every "applied" statement below names its evidence. Where the evidence is a session note and not a catalog
read, it says so; the D4 count-only queries (Q7 to Q11) are the way to turn those notes into proof.

**Round 4 (2026-11-29, @ 69eefa570):** the final review of all 12 programme files, the two post-approval changes
(020 @ e0846f1e8, 040 @ 7d1298f90, both APPROVED), chain run 10 and findings F3-1..F3-3 are in
`../MIGRATION-FINAL-REVIEW.md`. Deploy order and compatibility: `../RELEASE-COMPATIBILITY-MATRIX.md`. Round-4 slots
20270315000090 (Agent A), 100 (Agent B), 110 (Agent D) are allocated by the ownership register.

## 1. Applied status (read this first)

| Version | Object | On `origin/main` (d9d047ae8) | Applied in Production | Evidence |
|---|---|---|---|---|
| 20260527 phase7 | `rpa_sessions` (plaintext `storage_state`) | yes | yes | D1 catalog read 2026-11-10 (4 rows, one org) |
| 20270204000000 | `rpa_sessions` / `rpa_retry_queue` client REVOKE (R-1) | **no** (not in this tree) | **yes**, 2026-11-10 08:15Z | session record 2026-11-10 |
| 20270209000002, 20270217000075 | `consent_records_capability_check` (9 values) | yes | yes (075 on 2026-11-21) | release record SALESNAV-073-075 |
| **20270217000073** | `salesnav_extraction_runs` + owner + bindings | **yes** | **yes, 2026-11-21**, exact ACL | release record SALESNAV-073-075. **The file header still says "never applied anywhere": that line is stale.** Never edit 073. |
| 20270217000074 | `salesnav_consume_daily_quota` | yes | yes (2026-11-21) | same record |
| 20270312000001..3 | TPIG | no | no | file headers; not in the registry (section 6) |
| 20270314000001 | `rpa_retry_queue` claim | no | no | registry `REPO_ONLY` |
| 20270314000010 | extension handshake store | no | no | registry `REPO_ONLY` |
| 20270315000001 | reaper never fails a claimed dispatch | no | no | registry `REPO_ONLY` |
| 20270315000010 | encrypted tenant session store + at-rest scrub | no | no | registry `REPO_ONLY` |
| 20270315000020 | run lease + fencing + `paused_engine_unavailable` | no | no | registry `REPO_ONLY` |
| 20270315000030 | `extension_sessions.product` | no | no | registry `REPO_ONLY` |
| 20270315000060 | `salesnav_extraction_runs_status_code_required` (D7) | no | no | **written in phase 3** (Agent F), proven locally (section 10) |
| 20270315000061 | separate VALIDATE for 060 (only if D4 Q10 finds violators) | no file | no | allocated to F (F-Q5) |
| 20270315000040/50/70/80 | allocated slots (section 4) | 080 drafted by Agent B (uncommitted); others no file | no | ownership register 2026-11-29 |

Consequences:

- 20270315000020 and the new 20270315000060 ALTER a table that **is live in Production and holds rows**
  (the Omnivyra company's Sales Navigator tenant flags are ON and the table is live; extraction itself is held by the legal switch: `../RELEASE-SALESNAV-LEGAL-STATE.md`). They are not greenfield migrations. Q9 and Q10 size the table.
- The "edit in place until applied" rule holds for every programme file from 20270312000001 to 20270315000030.
  It does **not** hold for 073, 074 or 075.
- Supabase GitHub integration on Production: "Deploy to production" was OFF at the owner's dashboard check on
  2026-11-23. A merge to `main` therefore does not apply migrations. Re-check that setting before any merge that
  carries these files.
- Production backups: PITR OFF, 7 daily physical backups, 7-day retention (read 2026-11-23). This matters for
  D6 (RELEASE-READINESS-PLAN section 3).

## 2. Dependency graph

An edge `A -> B` means B must not be applied before A. **Schema** means B's preflight or DDL needs A's objects.
**Code** means the application at `9b3315b4e` needs A before it is deployed. **Pre-image** means B's precondition
pins A's exact definition.

```
 PRODUCTION TODAY                               PROGRAMME (not applied)
 ----------------                               -----------------------

 20260639 email_jobs (7 job types) ----pre-image----> 20270312000003 email_jobs_tpig_agreement_notice
 20270217000075 consent_records (9) ---pre-image----> 20270312000001 consent_records_tpig_acks
                                                            |  schema (capability values + consent_records FK)
                                                            v
 companies, storage.buckets/objects ---schema-------> 20270312000002 tpig_agreement_documents_and_requests

 20260527/phase9 rpa_retry_queue ------schema-------> 20270314000001 rpa_retry_queue_claim
                                                            ^  logical (provider_account_id names an rpa_sessions
                                                            |  account; no FK) - apply 010 first or together
 20260527 rpa_sessions + audit_events -schema-------> 20270315000010 rpa_tenant_session_store
 20270204000000 (R-1 REVOKE, prod only) -idempotent-> 20270315000010 (its REVOKE is a no-op over R-1)

 auth.role() ---------------------------schema------> 20270314000010 extension_handshake_store
 20260713 reap_community_ai_action_leases -pre-image> 20270315000001 reap_leases_never_fail_claimed
                                                            (rollback re-creates the 20260713 body: D4 Q1)

 20270217000073 salesnav_extraction_runs -schema-----> 20270315000020 salesnav_run_lease_fencing
        |   (preflight: table, active_route,              |  (drops + re-adds 073's NAMED status_code and
        |    named status_code CHECK)                     |   closed_at CHECKs and the one-open-run index)
        |                                                 v
        +-------------------------------schema------> 20270315000060 salesnav_runs_status_code_required (PROPOSED)
                                                      (separate CHECK; independent of 020's DDL; version order
                                                       puts it after 020; it may be applied before 020 only
                                                       with a registry note: see section 5)

 extension_sessions (last_seen) --------schema------> 20270315000030 extension_sessions_product

 20270315000040 (Agent C, entitlement)       no file yet - dependencies to be declared by the owner agent
 20270315000050 (Agent D, heartbeat/health)  no file yet - likely extension_sessions (-> 030)
 20270315000070 (Agent A, worker dispatch)   no file yet - likely salesnav_extraction_runs (-> 020)
 20270315000080 (Agent B, workflow)          no file yet - likely salesnav_extraction_runs (-> 020)
```

Code dependencies at `9b3315b4e`. These decide the deploy order. The fail behaviour is from reading the callers.

| Migration | Code that needs it | If the code ships first |
|---|---|---|
| 20270314000010 | `extensionHandshakeStore.ts` (claim codes, request nonces) | **Every signed extension request answers 503 `REPLAY_STORE_UNAVAILABLE`** (`extensionSessionService.ts:198`), for both packages and the released builds too, and pairing fails. Fail-closed but a full extension outage. **Apply before the web deploy.** |
| 20270315000020 | `store.ts`, `runLease.ts`, `loop.ts`, `pageReconciliation.ts`, the Sales Navigator routes and the super-admin reconcile route | The lease RPCs and the lease columns are missing, so Sales Navigator reserve, page and lease calls fail closed. The table is live in Production (tenant flags ON for Omnivyra; extraction legally stopped), so the run reads, status and stop paths fail: an outage of a live feature. **Apply before the deploy.** |
| 20270315000030 | heartbeat and presence read | Tolerated: the code falls back when the column is absent (030 header, "DEPLOY ORDER"). The product reads as unknown, so the extension is never selected for Sales Navigator. |
| 20270315000010 | `rpaSessionStore.ts` (new columns) | RPA login stays blocked (owner #17, `rpaLoginBlock.ts`). Restores read `reauth_required`. No plaintext path opens. |
| 20270314000001 | `rpaRetryQueue.ts` claim RPCs | The RPA retry flush fails closed (RPA is disabled anyway). |
| 20270315000001 | the reaper cron | Not a code dependency. The old body keeps mislabelling (R2) until it is applied. |
| 20270312000001..3 | TPIG services (switches OFF) | TPIG switches are off. Readers fail closed on an unreadable ledger. |

## 3. Apply order (proposal, each step its own owner ask)

1. 20270314000010, before any web deploy of the integration line.
2. 20270315000020, then 20270315000060 (or 060 first: section 5), before any deploy that carries the lease code.
3. 20270315000030 (any time; the code tolerates either order).
4. 20270315000001, after D4 Q1 proves the rollback pre-image.
5. 20270315000010, then the VACUUM step, then 20270314000001. Both wait for the session-store activation
   prerequisites (`SESSION-STORE-ACTIVATION.md`). They are independent of the Sales Navigator line.
6. 20270312000001, then 002, then 003. TPIG has its own owner decisions (D-1/D-4/counsel). Not on the Control Tower
   critical path.
7. 040/050/070/080: as each owner agent declares, reviewed by Agent F for ordering, grants, postconditions and rollback.

**Rollback order is the exact reverse.** Every rollback below is valid only while everything applied after it has
been rolled back first. Two cases where the reverse order is enforced in SQL:
- the 073 rollback refuses while 074's function exists;
- the 020 rollback restores 073's exact CHECK text. Run 060's rollback first: it is a plain DROP, so the order is
  not enforced, but keep it.

## 4. Allocated slots (ownership register 2026-11-29)

| Version | Owner | Purpose | Status |
|---|---|---|---|
| 20270315000040 | Agent C | entitlement / usage enforcement | allocated, no file |
| 20270315000050 | Agent D | extension heartbeat / operational health | allocated, no file |
| 20270315000060 | Agent F | 073 status-code correction (D7) | **file written (phase 3)** |
| 20270315000061 | Agent F | separate VALIDATE of 060, only if D4 Q10 > 0 | allocated (F-Q5), no file |
| 20270315000070 | Agent A | worker dispatch / lifecycle | allocated, no file |
| 20270315000080 | Agent B | workflow / orchestration integration | allocated, no file |

All six (040/050/060/061/070/080) are registered in `scripts/migrations/version-reservations.json` (phase 3,
section 6). Only 060 pins a slug; the others record "slug pending" until their owner commits a file.

## 5. 20270315000060 (proposed, D7): explicit "code required" CHECK

**The defect.** 073's `salesnav_extraction_runs_status_code` is an OR of `(status = X AND status_code IN (...))`
clauses. For a code-requiring status with `status_code` NULL, the matching clause is `TRUE AND NULL`, which is NULL.
Every other clause is FALSE. The whole CHECK is NULL, and **a CHECK that evaluates to NULL passes**. So
`('failed', NULL)`, `('completed', NULL)`, `('paused_daily_cap', NULL)` and the rest are admitted. An unknown
status with NULL is still refused (every clause is FALSE). 020's re-created CHECK has the same shape, so it
admits `('paused_engine_unavailable', NULL)` too. The contract wanted a closed (status, code) set. NULL gets around it.

**Intended semantics** (`backend/services/salesNav/contract.ts`):

| Status | Code | Source |
|---|---|---|
| `queued`, `running` | must be NULL | 073 first clause; no entry in `SALESNAV_STATUS_CODES` or `SALESNAV_PAUSE_CODES` |
| `paused_daily_cap`, `auth_expired`, `paused_engine_unavailable` | required, from `SALESNAV_PAUSE_CODES` (`contract.ts:239-243`) | resumable |
| `completed`, `rate_limited`, `refused`, `failed`, `cancelled`, `unknown` | required, from `SALESNAV_STATUS_CODES` (`contract.ts:214-232`) | terminal |

Exactly two statuses permit no code. Every other status requires one.

**Writers.** Each one already refuses NULL, so the CHECK only puts what the application already does into the database:

| Writer (file:line @ 9b3315b4e) | How it sets the code | NULL possible? |
|---|---|---|
| `store.ts:182-185` lazy stale close | literal `run_stale` | no |
| `store.ts:187-194` insert | omitted, so NULL with status `queued`/`running` | correct |
| `store.ts:431-441` `recordSalesNavPage` close | literals, or `isAllowedClose`-checked code | no |
| `store.ts:474` completion | literal `empty_first_page` / `no_next_page` | no |
| `store.ts:496-500` `pauseSalesNavRun` | `isAllowedPause` (`String(null)` = `'null'`, not in the set) | no |
| `store.ts:529` resume | NULL with `running` | correct |
| `store.ts:545-549` `closeSalesNavRun` | `isAllowedClose` | no |
| `loop.ts:432` route pause report | `isAllowedPause` before the store | no |
| 020 `salesnav_run_lease_fence_guard` | rewrites `run_stale` to `response_lost` | no |
| 020 `salesnav_run_lease_close_uncertain` | literal `response_lost` | no |
| 020 `salesnav_run_lease_reconcile` | `response_lost`, or NULL with `running` | correct |
| 020 `salesnav_run_lease_stop_not_attempted` | refuses `p_code IS NULL` (it **knew** about the hole) | no |
| 020 `salesnav_run_select_engine` | NULL with `running` | correct |
| `runLease.ts:237` | passes the `isAllowedPause`/`isAllowedClose`-checked code | no |
| `origin/main` `store.ts:169,314,320,350,366,404` (the Production writer) | the same guards | no |

Only direct SQL (an operator, a Management API statement, a test) can create a NULL-coded row. **Expected Production
count: 0.** D4 Q10 proves it.

**Readers that a NULL code would mislead:**
- `loop.ts:135,139`: the `/next` answer carries `code: null` to the route. The extension acts on `command`, not on
  `code` (`li15Worker.js` ~1140: anything but `read` stops), so it is safe. The popup shows a generic state.
- `pageReconciliation.ts:61`, `store.ts:348`: `unknown` is reconcilable only with `response_lost`, so an
  `('unknown', NULL)` run can never be reconciled and stays stranded.
- `store.ts:324` view (`effectiveRunStatus`) and `pages/api/super-admin/salesnav/reconcile-page.ts:100`: shown as
  NULL.

**Implemented (phase 3):** `supabase/migrations/20270315000060_salesnav_runs_status_code_required.sql` and
`rollbacks/salesnav_runs_status_code_required_rollback.sql`. Both follow the design below. Beyond it, they add:
- a drift refusal (a same-name constraint with any other definition);
- postconditions: the definition is exact, `convalidated` equals "0 violators", and the 073/020 pair CHECK md5 and
  the table ACL are unchanged;
- `statement_timeout 120s`.
Static pins are in `backend/tests/unit/salesNavStatusCodeRequired060.test.ts`. The behaviour is proven on rows shaped
like Production's (section 10). The design as accepted:

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
-- preflight: table + 073 CHECK present (same refusals as 020's preflight); refuse if the constraint exists with a
-- different definition (drift), no-op if it exists with this one.
ALTER TABLE public.salesnav_extraction_runs
  ADD CONSTRAINT salesnav_extraction_runs_status_code_required
  CHECK (status IN ('queued', 'running') OR status_code IS NOT NULL) NOT VALID;
-- VALIDATE only when no row violates it (a SHARE UPDATE EXCLUSIVE scan of a small table); otherwise leave it
-- NOT VALID: new writes are enforced at once, and the remaining rows go to remediation. NOTICE with the count only.
DO $v$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.salesnav_extraction_runs
                  WHERE status NOT IN ('queued', 'running') AND status_code IS NULL) THEN
    ALTER TABLE public.salesnav_extraction_runs VALIDATE CONSTRAINT salesnav_extraction_runs_status_code_required;
  END IF;
END $v$;
-- postconditions: the constraint exists with exactly this definition; convalidated matches the count; 073/020's
-- status_code CHECK is unchanged (md5 of pg_get_constraintdef against the replayed value); no grant changed.
COMMIT;
```

Why it is a **separate** constraint and not a rewrite of `salesnav_extraction_runs_status_code`:
- 073 is applied and must not change, and 020 already DROPs and re-ADDs that name. A third definition of the same
  name would make the 020 rollback ("restore 073's exact text") and 060 fight over it.
- It composes with both shapes. Under 073 alone, `paused_engine_unavailable` is refused by the old CHECK. Under
  020, by the old CHECK if the code is wrong, or by 060 if it is NULL. 020's rollback leaves 060's constraint alone.
- No status vocabulary change, and no placeholder code invented.

NOT VALID and VALIDATE: ADD CONSTRAINT ... NOT VALID takes ACCESS EXCLUSIVE for a moment and does no scan. VALIDATE
takes SHARE UPDATE EXCLUSIVE, so writes continue. Inside one transaction the ACCESS EXCLUSIVE is held until COMMIT,
which is acceptable only because the table is small (Q9 `reltuples`, Q10 total). If Q10 shows a large table or any
violator, split the VALIDATE into its own version. **That needs a second allocation (proposed 20270315000061), which
the Control Tower must grant.** 060 has no spare number.

**Data remediation (only if Q10 shows violators).** Do not invent a code. Per row, an operator chooses a code
from the contract's closed set **from evidence** (route logs, `audit_events`, the run's counters: for example
`pages_read` and `last_has_next_page = false` support `completed/no_next_page`). The update is a named,
owner-approved data correction of its own, one row at a time, each with the row's before-image recorded. A row with
no evidence stays as it is. The constraint then stays NOT VALID, and the release record lists those row ids as
grandfathered. If the owner rules it, an alternative is a contract change that adds an explicit closed code meaning
"not recorded". That is a contract change by c6/Agent B, not a 060 decision.

**Rollback** (`rollbacks/salesnav_runs_status_code_required_rollback.sql`, phase 2):
`ALTER TABLE public.salesnav_extraction_runs DROP CONSTRAINT IF EXISTS salesnav_extraction_runs_status_code_required;`
with a postcondition that the constraint is gone and the status_code CHECK is unchanged. It loses no data, since
the constraint only stops new NULLs. It is order-independent of 020's rollback. Run it before 020's by convention.

**Tests to add in phase 2** (Agent F owns migration tests; G re-runs them):
- real-schema: for every code-requiring status, `(status, NULL)` is 23514, with a control that `(status, valid code)`
  is ok and `(queued|running, NULL)` is ok. Run it under 073 alone **and** under 073+020. A red control at 073 alone
  without 060 proves the hole.
- unit parity: `salesNavRunsMigrationParity.test.ts` gains an assertion that the 060 open set equals
  `contract.ts` statuses missing from both code maps (today only `queued` and `running`).
- test fixtures: `backend/tests/helpers/salesNavFakeDb.ts` / `salesNavLeaseFake.ts` do not enforce the CHECK. Add
  a NULL-code refusal to the fake **only** if a unit test needs it, since a fake that enforces a rule can hide a
  missing migration (feedback: test passes for the wrong reason).
- extension: no change. Extension builds ignore `code` for control flow. Version compatibility is unaffected.
- recovery/reconciliation: `pageReconciliation.ts` and `salesnav_run_lease_reconcile` write `response_lost` or
  NULL-with-`running` only, so they stay compatible.

## 6. Registry corrections (`scripts/migrations/version-reservations.json`)

**Done in phase 3** (Agent F, 2026-11-29). Items 1 to 3 below are applied, and the migration-quality gate passes.
Item 4 is **not applied** (F-Q6: cb owns those entries). The proposal for the Control Tower to raise with the
owner/cb follows the list. The original list:
1. **20270315000020 note** says "No new status". Correct it: 020 adds `paused_engine_unavailable` (codes
   `lease_unconfirmed`, `engine_offline`) and drops and re-adds 073's named `status_code` and `closed_at` CHECKs and
   the one-open-run index. Its rollback refuses while any run is in that status.
2. **Register 20270312000001, 20270312000002, 20270312000003** (TPIG Phase B, owner directive 2026-11-27,
   `REPO_ONLY`, not applied, with each rollback's refusal rule).
3. **Register 20270315000040, 050, 060, 070, 080** as `reserved` for their owners (section 4). 060's slug is
   `salesnav_runs_status_code_required`. The others have no slug until their owners name one, recorded as
   "slug pending, owner agent X".
4. **20270217000073 (and 074, 075) entries**: status `reserved` and evidence `REPO_ONLY` are stale. They are on
   `origin/main` and applied in Production 2026-11-21. Propose `merged` plus an "applied 2026-11-21 (release
   record SALESNAV-073-075)" note. The registry owner (cb, releases) confirms; Agent F proposes but does not
   decide another track's entry.
5. Re-check that `node scripts/check-migration-quality.js --scan-refs` passes after the edit. Run it as a
   light, non-jest check, and only when memory allows.

**Proposed correction for cb's entries (NOT applied; F-Q6).** Replace these three fields, and keep every other
field, including the long design notes:

| Version | `status` | `evidence` | note: prepend |
|---|---|---|---|
| 20270217000073 | `merged` | `PRODUCTION_CATALOG_VERIFIED` (once D4 Q9 has run; until then `REPO_ONLY`) | "APPLIED in Production 2026-11-21 with an exact ACL (release record SALESNAV-073-075); Sales Navigator ON for the Omnivyra company. Immutable: never edit, never use its rollback in Production (it drops all run history, F-R4); recovery is a forward fix. The file header's 'never applied anywhere' is stale. Corrected forward by 20270315000020 / 20270315000060." |
| 20270217000074 | `merged` | as above | "APPLIED in Production 2026-11-21 (release record SALESNAV-073-075). Immutable." |
| 20270217000075 | `merged` | as above | "APPLIED in Production 2026-11-21 (release record SALESNAV-073-075). Immutable. Pre-image of 20270312000001." |

## 7. Rollback verification plan

Applies to every file from 20270312000001 to 20270315000060. Run on a throwaway local PG17 cluster (never Docker
Desktop) or CI real-schema, one migration at a time, in a phase-2 session with enough free RAM:

| Step | Check | Pass criterion |
|---|---|---|
| R1 | Replay the full chain, then forward `N` | postconditions RAISE nothing |
| R2 | Catalog snapshot S(N) | tables, columns, constraints (`pg_get_constraintdef`), indexes, functions (`prosrc` md5 **and** `prosecdef`, `proconfig`, `proacl`), triggers, policies, ACLs including column ACLs |
| R3 | Rollback `N` | it RAISEs nothing on an empty table |
| R4 | Snapshot after the rollback equals S(N-1) | an exact diff, except where the rollback documents a kept item (010 keeps the REVOKE; 010 keeps the scrubbed markers and audit rows) |
| R5 | Refusal controls | seed the state each rollback must refuse (a TPIG consent row; a TPIG document; a `tpig_agreement_notice` job; a claimed `rpa_retry_queue` row; a leased or uncertain or `paused_engine_unavailable` run for 020; two envelope rows per (org, platform) for 010), then show it RAISEs **and** changes nothing |
| R6 | Re-apply `N` after the rollback | postconditions pass (an idempotent round trip) |
| R7 | Prod pre-image | 20270315000001's rollback re-creates the 20260713 body: D4 Q1. 020's rollback restores 073's CHECK: compare with D4 Q9's md5. 010's rollback restores the 20260527 shape **minus** the 20270204000000 REVOKE, which stays (a Production-only migration this tree lacks; R-1 in prod and 010's REVOKE agree) |

Known rollback findings. Status after phase 3 (2026-11-29): **F-R1, F-R2, F-R3 and F-R5 FIXED in place. F-R4
documented** (it is not a Production tool). **F-R6 and F-R7 were found and handled by the local proof** (section 10).
The original findings:
- **F-R1 (010 rollback re-opens plaintext STORAGE).** It does not restore plaintext *data*. It drops
  `rpa_sessions_at_rest_chk` and leaves **no** database-level guard, so any later writer (an older build, a manual
  statement) could store cookies again without anything failing. Proposed: the rollback adds, in the same
  transaction, `rpa_sessions_no_plaintext_chk`: `storage_state` is an object whose `format` is one of
  `omnivyra.rpa_session.v1` / `.invalidated` / `.revoked`, and it has neither a `cookies` nor an `origins` key.
  The CHECK is validated, and the postcondition checks it. Pre-split code that writes plaintext then fails at the
  database, which is the fail-closed outcome owner #17 wants.
- **F-R2 (rollbacks without postconditions).** `reap_leases_never_fail_claimed_rollback.sql` has no RAISE. Add a
  postcondition on the restored function's `prosrc` md5, `prosecdef`, `proconfig` and `proacl`, against Q1.
- **F-R3 (lock_timeout).** 010, 020, 030, 314-001 and 314-010 do not `SET LOCAL lock_timeout`. 020 and 060
  ALTER a live table. Add `SET LOCAL lock_timeout = '5s'` (as 20270312000003 does) so an apply cannot queue behind
  live traffic.
- **F-R4 (073 rollback is not a Production tool).** It drops the three tables and all run history. Once 073 is
  applied with data, the recovery for 073 is a forward fix, never its rollback. Record this in the 073 registry note.
- **F-R5 (minor, 010).** The 2026-11-10 containment marker reason `containment_17a` fails
  `^[a-z_]{1,40}$` (it has digits), so the follow-up UPDATE writes `reauth_reason = 'invalidated'` for the four
  Production rows. The discriminator survives in `storage_state.reason`, but the column loses it. Optional: widen
  both the inline regex and `rpa_sessions_reauth_reason_chk` to `^[a-z0-9_]{1,40}$`.

What was done:
- **F-R1 FIXED.** The 010 rollback adds a validated `rpa_sessions_no_plaintext_chk` **before** it drops the at-rest
  CHECK, in the same transaction, and its postcondition proves the guard. A re-apply of 010 drops the interim guard,
  because the at-rest CHECK is stronger.
- **F-R2 FIXED.** The reaper rollback is now one transaction with `lock_timeout` and a postcondition: body md5
  `bf2a0d9d9adcc1ec53a8b6404e14192d` (CR-normalised, the 20260713 body as replayed), SECURITY DEFINER, no config,
  returns jsonb, service_role EXECUTE, no anon/authenticated/PUBLIC EXECUTE. A red control with a wrong md5 RAISEs
  and changes nothing.
- **F-R3 FIXED.** `SET LOCAL lock_timeout = '5s'` and `statement_timeout = '120s'` are added in place to 010, 020,
  030, 314-001, 314-010, and also to TPIG 001/002/003 (003 already had lock_timeout). 060 has both.
- **F-R5 FIXED** (F-Q7). `^[a-z0-9_]{1,40}$` in both the backfill and `rpa_sessions_reauth_reason_chk`. Proven:
  the containment markers keep `containment_17a`.
- **F-R6 (new, cosmetic).** The 010 rollback restores the 20260527 table COMMENT. The baseline (a Production dump)
  shows **no** comment on `rpa_sessions`, so Production's pre-image may have none. This is harmless and recorded as
  a documented difference.
- **F-R7 (new, FIXED).** TPIG 001 and 003 were not re-runnable: their preconditions refused their own post-image
  ("drift"). They now accept exactly their own post-image on a re-run (a no-op re-create). Any other value set
  still refuses.

## 8. Compatibility matrix: server state x extension build

Server states:
- **S0**: Production today (`origin/main` line, 073/074/075 applied, no programme migration).
- **S1**: integration code deployed with 314-010 + 020 (+ 030) applied (the supported deploy).
- **S1-bad**: integration code deployed **without** 314-010 or 020 (unsupported).
- **S2**: S1 with minimum-version enforcement switched ON (`SALESNAV_EXTENSION_MIN_VERSION_ENFORCED`,
  `ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION_ENFORCED` = `'true'`).

| Build | S0 | S1 | S1-bad | S2 |
|---|---|---|---|---|
| Engagement released 1.5.2 (`a75ba57`) | works (today; R-1 TIMEOUT write retry) | works. Uncertain results are stored `OUTCOME_UNKNOWN`. Legacy session (no product) | **503 on every signed call** (no 314-010) | write commands withheld (no header: `version_missing`); the row stays unclaimed; reads continue |
| Engagement **1.5.3** (D5) | works (1.4 route) | works | 503 (no 314-010) | works |
| Combined source build 1.5.1 (owner test only) | works | works (legacy) | 503 | writes withheld (1.5.1 < 1.5.3) |
| Sales Navigator released 1.0.0 | legacy runs; legal stop | legacy runs only; `LEASE_REQUIRED` on lease-managed runs | 503 / SN calls fail closed (no 020) | lease-managed operations refused `EXTENSION_UPGRADE_REQUIRED`; legacy runs and stop calls still allowed |
| Sales Navigator **1.0.1** (D5) | legacy mode (no `/lease` on S0) | lease protocol 2.5; legal stop until cleared | fail closed | works |

Cross-cutting:
- Product identity: a session redeemed on S0 carries **no product** (S0's redeem ignores it). On S1 the heartbeat
  records `product` NULL for it, and the Control Tower never selects the extension for Sales Navigator
  (`salesNavEngineSelection.ts` presence: NULL means not `salesnav`). **Sales Navigator users must re-pair after
  S1 so that the extension engine can be selected.** Engagement legacy sessions keep pre-split behaviour (no re-pair
  needed).
- 060 changes no wire behaviour, so no extension build is affected.
- 010 affects no extension build (RPA only).

## 9. Review verdicts on other agents' migrations (Agent F reviews ordering, grants, postconditions, rollback)

| Version | Owner | State reviewed | Verdict | Findings |
|---|---|---|---|---|
| 20270315000040 | Agent C | `20270315000040_usage_meter_claims.sql` + rollback; first review @ 7dd28f01c, **re-review @ 17db55c7f** (branch wsC2/entitlement-20261129) | **APPROVED @ 17db55c7f** (7dd28f01c was NOT APPROVED: F40-1) | see "040 review" + "040 re-review" below |
| 20270315000050 | Agent D | no file (`C:/tmp/wsD2` @ 6ac9c86f2) | n/a | Review when committed |
| 20270315000070 | Agent A | no file (`C:/tmp/wsA2` @ 7d607abe2) | n/a | Review when committed |
| 20270315000080 | Agent B | `20270315000080_salesnav_run_submission_identity.sql` + rollback; first review = uncommitted draft, **re-review @ 83e6c38c2** (branch wsB2/workflow-integration-20261129) | **APPROVED @ 83e6c38c2** (the draft was NOT APPROVED: B80-1) | see "080 review" + "080 re-review" below |

**040 review (Agent C, commit 7dd28f01c, read with `git show`; reviewed 2026-11-29):**

Proven on local PG17. The chain R1 to R7 (run 5: the ten programme files plus 040, eleven in all) **PASSES**. For 040:
re-apply is idempotent; the rollback equals the pre-image (twice); a re-apply after the rollback equals the post-image.
The semantic and privilege proof is `C:/omnivyra-archive/tools/agentF/f-040-proof.sql`, with log `agentF-040-proof.log`
in `C:/omnivyra-archive/evidence/agentF-20261129/`. The repo migration gate passes in `C:/tmp/wsC2`.

- **Grants, both ways: OK.**
  - anon and authenticated hold no table privilege, MAINTAIN included, and no column privilege.
  - PUBLIC is absent from the table ACL.
  - service_role holds exactly SELECT on the table.
  - EXECUTE on both functions: service_role only, besides the owner.
  - An `anon` call to `usage_claim_reserve` is refused with 42501.
- **SECURITY DEFINER with `search_path = public, pg_temp` and a function-level `lock_timeout = 3s` pinned: OK** (both
  functions).
- **lock_timeout 5s and statement_timeout 60s for the DDL: OK.**
- **Ordering: OK.** 040 depends only on `usage_meter_monthly` (with its `UNIQUE (organization_id, year, month)`) and on
  `increment_usage_meter(uuid,int,int,bigint x5,numeric)`. Both are in the Production-derived baseline with exactly
  that signature, and the preflight refuses otherwise. 040 shares no object with 020, 030 or 060. Version 040 sorts
  before 060, and the two are independent in either order.
- **Semantics proven:**
  - reserve is idempotent per key (no second reservation);
  - the quota holds, and held claims keep counting;
  - release frees the slot;
  - consume meters **exactly once** (the second call answers `already`, and the meter shows 1);
  - check-only (units 0) records nothing;
  - an invalid key is refused with 22023.
  - Lock order is the meter row, then the claim, in both functions.
- **F40-1 BLOCKING (money / evidence).** The rollback `DROP`s `usage_meter_claims` **with open claims inside it**. Proven:
  it ran with 2 open (reserved/held) claims and the table was dropped. A `held` claim is an outcome-unknown unit: the
  work may have been delivered and is not metered. Dropping it silently loses both the charge and the only record
  that one is owed. Fix, following the house pattern (TPIG, 020): the rollback REFUSES while any row is `reserved` or
  `held` and reports the count only. The operator settles them first (consume / release / hold resolution). A
  `consumed`/`released` history row may be dropped, because the meter keeps consumed units (proven: the meter still
  showed 2 after the rollback).
- **F40-2 (must fix, minor).** The forward postcondition's table loop lists INSERT..TRIGGER but **not MAINTAIN**
  (PG17), and it checks **no column-level** privilege. Add `MAINTAIN` when `server_version_num >= 170000`, and
  `has_any_column_privilege` for anon/authenticated (SELECT/INSERT/UPDATE/REFERENCES), as 073 does. The live state is
  correct (proven); only the proof is incomplete.
- **F40-3 (question for Agent C).** `usage_claim_settle(..., 'consume')` on a `released` claim meters it without a
  re-reserve (proven: `settled:consumed`). If `released` means "proven not done", a later consume contradicts it.
  Metering is the honest outcome, but it should be logged or flagged so an operator sees the contradiction. Confirm
  that this is intended.
- **Observation (pre-existing, not a migration matter, reported to C).** `settleCommunityAction` calls
  `logUsageEvent({ source_type: 'automation_execution' })` without a cost. `usageLedgerService.ts` (around line 319)
  refuses cost-less non-exempt rows with a critical `pricing_missing` anomaly. The same call shape exists at base
  9b3315b4e, so the usage_events row is probably never written either way.
- Rollback runnability: OK. It is one transaction, sets lock/statement timeouts, has a postcondition, and leaves
  `increment_usage_meter` untouched. A re-apply after the rollback is clean.

**Verdict: NOT APPROVED until F40-1 (blocking) and F40-2 are fixed. F40-3 needs C's answer.** Agent F re-runs the
chain and the 040 proof on the fixed commit.

**080 review (draft as read on 2026-11-29):**
- **B80-1 BLOCKING (correct sending / money: a workflow submission cannot be recorded).** The draft says "Grants:
  NONE ... the columns inherit the table's privileges". That is false after 20270315000020: 020 REVOKEs table-level
  INSERT/UPDATE from service_role and re-grants them **per column**, listing only the columns that existed at apply time.
  The five new columns therefore have **no** service_role INSERT/UPDATE.
  - Proven on local PG17 (073 + 020 + 060 applied, then the draft): `has_column_privilege('service_role', ..., 'INSERT')`
    is **false** for submission_key, submission_source, execution_mode, workflow_execution_id and workflow_step_id
    (true for status).
  - `SET ROLE service_role; INSERT ... (submission_key, submission_source)` fails with **permission denied** (42501).
  - The repo's migration gate already flags all five (rule SNRUNS-GRANT; `node scripts/check-migration-quality.js`
    in `C:/tmp/wsB2` exits non-zero).
  - Fix: `GRANT INSERT (submission_key, submission_source, execution_mode, workflow_execution_id, workflow_step_id)
    ON TABLE public.salesnav_extraction_runs TO service_role;`, plus `UPDATE (...)` only for any column the code
    updates after insert. If nothing updates them, record `-- snruns-grant-ok: insert-only` for UPDATE. Add a
    postcondition that service_role holds exactly those column privileges and no client role does.
- **B80-2 (must fix).** The client-privilege postcondition reads `information_schema.role_table_grants`, which shows only
  grants visible to the current role. That is not proof that PUBLIC/anon hold nothing (review2 S3-8). Use
  `aclexplode(relacl)` for PUBLIC (grantee 0) and `has_table_privilege` / `has_any_column_privilege` for anon and
  authenticated, as 073 and 020 do.
- **B80-3 (minor).** The unique index is built inside the transaction (not CONCURRENTLY). That is acceptable for this
  small table under `lock_timeout 5s`, and it is stated in the header. Add D4-style evidence before apply (Q10 total) so
  "small" is a measurement, not a belief.
- **Ordering and dependencies: OK.** The preflight requires 020 (`engine_selection_reason`). It is independent of 060,
  which runs earlier by version. 060's constraint and 080's CHECKs do not interact.
- **Rollback: OK in shape.** It drops only what 080 added, has a postcondition, and keeps the one-open-run index. It
  loses the submission identity (documented). Re-check the rollback order (080 first) in the R1-R7 chain once the fix
  lands. Agent F will run it.

## 10. Local PG17 proof (phase 3, 2026-11-29): R1 to R7 and Production-shaped data

The proof ran on a disposable local PostgreSQL 17 on `127.0.0.1:55525`: `initdb`, trust auth on loopback, fsync off,
and no Docker. Tools (durable): `C:/omnivyra-archive/tools/agentF/f-migration-proof.py` (chain) and
`f-migration-data-proof.sql` (data). Evidence is in `C:/omnivyra-archive/evidence/agentF-20261129/`
(`migration-proof-report-run4.json`, `migration-proof-verdict-run4.json`, `agentF-data-proof-run2.log`).
**This is a local proof only. It says nothing about the shared, E2E or Production databases.**

**Chain verdict: PASS** (run 4, files as committed with this change).
- **R1, CI order** (bootstrap + loose baseline + every migration after ledgerMax in version order + the gap manifest):
  every programme file applies (**0 programme failures**). Four pre-existing failures are outside the programme and
  are local-only: three need the `vector` extension, which is not installed here (20260919000000, 20260922000000,
  20270111000003), and one is 20270111000002, whose preflight needs `company_topic_coverage`, a table created by the
  vector migration. CI's pgvector image has `vector`. Consequence: the local S0 lacks the class-wide EXECUTE
  hardening, so function ACL pre-images here are the un-hardened ones. The chain compares like with like, so the
  verdict holds, but Production ACL equality still needs D4 Q1.
- **R2 to R6, reference chain** (S0 = every non-programme file + gaps, which includes the Production-applied
  073/074/075). Then the ten programme files were applied one at a time, with a full catalog snapshot after each.
  The snapshot covers tables and ACLs, columns and column ACLs, constraint definitions and `convalidated`, indexes,
  functions (prosrc md5, secdef, config, ACL, volatility), triggers, policies and table comments. Then, in reverse
  order, for each file:
  - re-apply (== S_i: **idempotent, 10/10**);
  - rollback (== S_(i-1): **10/10**);
  - re-apply (== S_i: **10/10**);
  - rollback again (== S_(i-1): **10/10**).
  Finally, re-applying all ten forward == S_k.
  The only differences allowed are 010's documented kept items: the client REVOKE, `rpa_sessions_no_plaintext_chk`
  (F-R1), and the table comment (F-R6).
- **R5 refusal controls on data:**
  - the 020 rollback REFUSED while a run was `paused_engine_unavailable`, and left the lease columns in place;
  - the 060 drift refusal works;
  - the 010 rollback's two-envelope refusal is covered by `rpa_session_store_s3_2.test.ts` (S3-1 CONTROL);
  - the TPIG and 314-001 rollback refusals are covered by their own real-schema tests.
- **R7 / F-R2 red control:** the reaper rollback with a wrong expected md5 RAISES and leaves the function unchanged.
- **Local reference values** (for D4 Q1 and Q9; compare Production against these, never hand-typed):
  - reaper `md5(prosrc)` `bf2a0d9d9adcc1ec53a8b6404e14192d`;
  - 073 `status_code` def md5 `9442f85770adee0dc4f206eaaf0132b5`;
  - 073 `closed_at` def md5 `6f9ea2d92052d9ee5f7f7bd5c0dd7bf7`;
  - one-open-run index def md5 `cc05b39723241ae3ecff82f4a6e0c9a3`.
- Found by this proof and fixed in place: **F-R7** (TPIG 001/003 were not re-runnable). A harness note: 010's kept
  items carry over to every earlier rollback step, which is by design.

**Data proof: PASS, 52/52 checks** (`f-migration-data-proof.sql` on a template copy of S0).
- Seed: 11 runs shaped like Production's 073 rows. Every 073 status is present: legacy runs (no lease), browser and
  API transports, open and closed runs, `vendor_cursor`, `seen_lead_keys`.
- **Red controls (the hole is real):** 073 alone admits `('failed', NULL)` and `('paused_daily_cap', NULL)`; 020 alone
  admits `('paused_engine_unavailable', NULL)`. A wrong code is refused (control).
- **020 on live-shaped rows:** every row is unchanged, and all 11 are legacy (generation 0, no lease, no uncertain
  page).
- **060:** validated in-file (0 violators) and changed no row.
  - `(status, NULL)` is refused (23514) for **all nine** code-requiring statuses. Each `(status, valid code)` and
    `(queued|running, NULL)` is still admitted. An UPDATE to `('failed', NULL)` is refused, and a valid pause UPDATE
    is admitted.
  - A re-run is a no-op.
- **Rollbacks with rows:**
  - after the 060 rollback the hole is open again (red control);
  - the 020 rollback refuses while a run is `paused_engine_unavailable`; after that run is resolved it succeeds with
    every run intact, and 073 refuses `paused_engine_unavailable` again.
- **Violator path:** a `('completed', NULL)` row was created before 060. 060 still applies, stays **NOT VALID**,
  refuses a NEW NULL, and does not touch the violator (no placeholder code). After an evidence-based remediation
  (`no_next_page`), a 060 re-run **validates**.
- **Drift:** a same-name constraint with another definition makes 060 RAISE and add nothing.
- **010 on Production-shaped `rpa_sessions`:** the 4 containment markers (one org, four platforms) plus one plaintext
  row for another org.
  - The markers stay byte-identical, and `reauth_reason = 'containment_17a'` (F-R5).
  - The plaintext row is scrubbed (`legacy_plaintext`, no cookies left), with exactly one count-only audit row.
  - After the rollback, a plaintext or unformatted `storage_state` is **refused** (23514, F-R1) and a marker is
    admitted (control). All markers are kept.
  - A re-apply swaps the interim guard for the at-rest CHECK.
  - Red control: the pre-image (before 010) admits plaintext.
- **080 (Agent B draft) applied on top:** proves B80-1. service_role holds no INSERT/UPDATE on the five new columns,
  and an INSERT naming them is denied.

**Tests at d3e9077e7** (evidence `agentF-phase3-tests.log`, `agentF-rs-rerun.log`):
- **Unit:** 17 changed-file suites, **387/387 pass**. They include the new `salesNavStatusCodeRequired060.test.ts`,
  the F-R1/F-R5/K3 pins, the 020 parity, `consentCapabilityParity`, the TPIG suites, and the gov-H registry
  controls.
- **Real-schema:** 17 programme suites, run against the local chain database (S_k). 16 of 17 pass.
  - `rpa_session_store_s3_2` first failed: its pre-image helper inserts plaintext after the rollback, which F-R1
    now refuses. That was a test-setup change, not a regression. It now rebuilds the Production pre-image by
    dropping the guard, after asserting the guard is there, and gains an F-R1 case. It passes **7/7**.
  - **1 failure, pre-existing at base 9b3315b4e and not caused by any migration:**
    `rpa_session_restore_end_to_end` expects `rpaTenantSessionEligibility()` to answer `reason: 'unavailable'`.
    The code at `backend/services/rpaWorker/tenantSessionEligibility.ts:57` answers `'login_disabled'`, and neither
    file changed in this round. Raised to the Control Tower for that file's owner. Agent F does not own it.
- The local PG17 cluster was stopped and removed after the evidence was archived.
- **End gates @ d3e9077e7:** migration quality OK (143 new valid, 0 violations). Typecheck certification **PASS**
  (backend 0/0; backend-tests 146/153, 0 net-new identities, 7 baselined errors resolved elsewhere, baseline not
  lowered in this change). gitleaks 8.30.1: no leaks (9b3315b4e..HEAD). The reconcile-scope check shows no
  scope file and no new launch site.

### 040 re-review (Agent C, commit 17db55c7f), 2026-11-29: APPROVED
- **F40-1 FIXED.** The rollback takes `ACCESS EXCLUSIVE` on the register, counts `reserved`/`held` claims and REFUSES
  with the count only. Proven: with 2 open claims it refused, kept the table, and left both claims intact. After the
  operator settled them it dropped the register, and the meter kept every consumed unit (2). The postcondition also
  checks that `usage_meter_monthly` is untouched.
- **F40-2 FIXED.** The forward postcondition now covers MAINTAIN (PG17+), column-level privileges both ways (clients
  none; service_role reads every column and writes none) and PUBLIC through `aclexplode(coalesce(relacl,
  acldefault))`.
- **F40-3 ANSWERED.** Settle returns `prior_state`. Proven: a consume after a release reports
  `settled:consumed:released`. The caller records the operator-visible anomaly (C's code; not a migration concern).
- Note (informational): `usage_claim_settle`'s RETURNS TABLE gained a column. A `CREATE OR REPLACE` over a database
  holding the 7dd28f01c shape would fail with "cannot change return type". That draft was never applied anywhere,
  so this is no issue as long as no one applies an intermediate draft.
- Chain run 8 (12 programme files incl. 040 @ 17db55c7f and 080 @ 83e6c38c2): **PASS**. CI order shows 0 programme
  failures. For 040: idempotent re-apply; the rollback equals the pre-image (x2); re-apply equals the post-image. The
  040 proof passes 32/32. Evidence: `migration-proof-*-run8-final.json` and `agentF-040-proof-final.log` in
  `C:/omnivyra-archive/evidence/agentF-20261129/`.

### 080 re-review (Agent B, commit 83e6c38c2), 2026-11-29: APPROVED
- **B80-1 FIXED.** `GRANT INSERT (5 columns) TO service_role`, with UPDATE withheld on purpose (immutable submission
  identity). Proven as service_role:
  - INSERT naming all five columns works, and so does SELECT of them;
  - UPDATE of `submission_key` / `execution_mode` is refused with 42501;
  - UPDATE of an ordinary column (status) is still allowed (control).
  - The postcondition checks INSERT and no-UPDATE per column.
- **B80-2 FIXED.** The client postcondition reads the table and column ACLs through `aclexplode` (PUBLIC = grantee 0,
  anon, authenticated), plus `has_column_privilege`. Proven: anon INSERT is refused and authenticated SELECT is refused.
- **B80-3 FIXED.** The migration sets `lock_timeout 5s` and `statement_timeout 60s`, and the header notes the
  pre-apply size check (D4 Q10 total / `pg_total_relation_size`).
- **Semantics proven:**
  - the same key in the same company gives 23505, including after the holding run is CLOSED (the key spans every status);
  - the same key in another company is allowed;
  - a workflow submission without its ids is refused 23514, and so is a malformed key;
  - a key-less (pre-080 shape) insert is allowed;
  - 060 is still enforced alongside it.
- **Ordering: confirmed after 073 and 020.** The preflight requires 020's `engine_selection_reason`. It shares no object
  with 074. It is independent of 040 and 060.
- **B80-4 (new, found by this re-review, FIXED in Agent F's own 020 files):**
  - **(a)** 020's column-grant block re-granted "every column now in the catalog". A **re-run of 020 with 080 applied**
    first wiped 080's column grants, because a table-level REVOKE also revokes every column-level grant of that
    privilege. Proven: service_role lost INSERT on `submission_key`. Before the fix it would also have granted
    UPDATE on the immutable columns. 020 now:
    - revokes the table-level privileges only while they are still held (the first apply);
    - re-grants an **explicit** managed set (073's 33 columns plus `page_submit_claimed_at`);
    - checks only that set in its postcondition.
    Proven after the fix: a 020 re-run with 080 applied keeps service_role INSERT-yes / UPDATE-no on
    `submission_key`.
  - **(b)** 020's rollback ran **underneath** 080 (wrong order) and restored table-level UPDATE, so service_role could
    UPDATE `submission_key`. Proven before the fix. The rollback now REFUSES while 080's `submission_key` column
    exists, the same way 073 refuses while 074 exists. Proven: it refused and the lease columns were kept.
- Chain run 8, and run 9 after the guard move (12 files): **PASS**. For 080: idempotent re-apply; the rollback equals the pre-image (x2); re-apply equals the
  post-image. The 080 proof passes 20/20. The 020/060 data proof passes 52/52 again with the changed 020. Evidence:
  `agentF-080-proof-final.log`, `agentF-data-proof-run3.log`.
- The rollback loses the submission identity (documented by B). Roll 080 back **before** 020 (020 now enforces this).
- Follow-through in Agent F's files:
  - The 020 rollback's 080 check is a **separate** `$order_guard$` block, ahead of the lease-state `$guard$`, so the
    S4-9 tests that execute the `$guard$` block alone still test lease state.
  - The 020 catalog tests (`salesnav_lease_review2` S4-8, `salesnav_lease_review3` R3-6) now assert UPDATE (+INSERT)
    on the **34 managed columns** instead of "every non-lease column", with a count control of 34. A later
    migration's columns (080) carry their own grants.
  - With 080 applied on the local chain: all 9 salesnav / control-tower real-schema suites pass, **174/174**.
    Without 080: review2/3 pass 48/48.

