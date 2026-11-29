# Migration final review: the 12 programme migrations @ 69eefa570 (Agent F, round 4)

Owner: Agent F. Written 2026-11-29 on `wsF3/release-assurance-20261129` (base `69eefa570`, branch
`fix/rct-qa-findings-20261129`). **Local only.** No Production, E2E or shared database was read or written. No
Supabase CLI, no Docker. Nothing in `supabase/` was edited in this round (round-4 ownership: docs, registry metadata,
certification baseline only). Companion: `contracts/MIGRATION-GRAPH.md` (the contract; sections 1 to 10 remain the
design record), `RELEASE-COMPATIBILITY-MATRIX.md` (deploy order), `D4-QUERY-APPROVAL-PACK.md` (the reads).

## 1. Verdict

| | Result @ 69eefa570 |
|---|---|
| Local PG17 chain R1 to R7, all 12 files (run 10) | **PASS**. CI order: 0 programme failures (4 known local-only failures, 3 `vector` + 1 dependent, outside the programme). Reference chain: 12/12 idempotent re-apply, 12/12 rollback == pre-image (twice), 12/12 re-apply == post-image, final forward == S_k, F-R2 red control raises and changes nothing |
| Data proof on Production-shaped rows (073 runs, 4 containment markers + 1 plaintext row) | **PASS 52/52** (unchanged count from run 3; the refusal controls' ERROR lines are the expected RAISEs) |
| 040 proof | **PASS 32/32** |
| 080 proof | **PASS 20/20** |
| New: 020 reconcile I-1 probe (e0846f1e8) | **PASS 5/5** |
| New: 040 units-0 boundary probe (7d1298f90) | **PASS** (at allowance `quota_exceeded`, below `allowed`, NULL `allowed`, nothing recorded) |
| D4 Q1 to Q11 parse + lock check (local only, see D4 pack) | 11/11 parse; only `AccessShareLock`; no xid assigned |
| Post-approval changes to approved files | **2** (020 by e0846f1e8, 040 by 7d1298f90). Both reviewed below: **APPROVED** |
| New findings | F3-1 (low), F3-2 (medium, TPIG only), F3-3 (registry, metadata). None blocking the Control Tower line |

Evidence (durable): `C:/omnivyra-archive/evidence/agentF-20261129/`
- `migration-proof-report-run10-69eefa570.json`, `migration-proof-verdict-run10-69eefa570.json`
- `agentF-data-proof-run4-69eefa570.log`, `agentF-040-proof-69eefa570.log`, `agentF-080-proof-69eefa570.log`
- `agentF-f3-reconcile-i1-probe.log` (tool `C:/omnivyra-archive/tools/agentF/f3-reconcile-i1-probe.sql`)
- `agentF-f3-040-m2-probe.log` (tool `.../f3-040-m2-probe.sql`)
- `agentF-f3-d4-local-parse.log`

Run: `python -I C:/omnivyra-archive/tools/agentF/f-migration-proof.py run C:/tmp/wsF3 C:/tmp/f3-replay 55591`, then
the three proof SQL files with `psql -v repo=C:/tmp/wsF3`, then `... stop C:/tmp/f3-replay` (cluster stopped and
directory removed 2026-11-29).

Local reference values, re-derived at 69eefa570 (unchanged from run 4/9; D4 Q1/Q9 compare against these):
reaper `md5(prosrc)` `bf2a0d9d9adcc1ec53a8b6404e14192d`; 073 `status_code` def md5 `9442f85770adee0dc4f206eaaf0132b5`;
073 `closed_at` def md5 `6f9ea2d92052d9ee5f7f7bd5c0dd7bf7`; one-open-run index def md5 `cc05b39723241ae3ecff82f4a6e0c9a3`.

## 2. The twelve files

Applied status: none of the twelve is applied anywhere (ownership register 2026-11-29, B-Q1; registry `REPO_ONLY`).
073/074/075 are applied in Production (release record `apply-salesnav3-20261121/APPLY-SALESNAV3-RECORD-2026-11-21T16-33-26-126Z.json`,
postconditions pass; the file bytes are identical at the applied tip `f54ff2987`, `origin/main` `d9d047ae8` and `69eefa570`).

| # | Version | Object | Touches a live table? | Txn / lock_timeout / statement_timeout | Rollback (refusal rule) |
|---|---|---|---|---|---|
| 1 | 20270312000001 | `consent_records_capability_check` + TPIG capabilities | yes, `consent_records` (CHECK replaced; NOT VALID then VALIDATE in the same txn) | yes / 5s / 120s | refuses while a TPIG consent row exists |
| 2 | 20270312000002 | TPIG documents/requests tables + storage bucket | no (new objects) | yes / yes / yes | refuses while a TPIG document exists |
| 3 | 20270312000003 | `email_jobs_job_type_check` + `tpig_agreement_notice` | yes, `email_jobs` (same pattern as 1) | yes / yes / yes | refuses while a `tpig_agreement_notice` job exists |
| 4 | 20270314000001 | `rpa_retry_queue` claim + `provider_account_id` | yes, `rpa_retry_queue` (empty per the 11-28 read) | yes / yes / yes | refuses while a claimed row exists |
| 5 | 20270314000010 | extension claim codes + request nonces + 4 functions | no (new objects) | yes / yes / yes | drops the store |
| 6 | 20270315000001 | `reap_community_ai_action_leases()` body | no (function only) | **no explicit txn, no timeouts** (F3-1) | restores the 20260713 body, md5-pinned postcondition (F-R2) |
| 7 | 20270315000010 | encrypted `rpa_sessions` store + scrub | yes, `rpa_sessions` (4 rows) | yes / 5s / 120s | keeps REVOKE; installs `rpa_sessions_no_plaintext_chk` (F-R1); refuses with >1 envelope per pair |
| 8 | 20270315000020 | run lease + fencing + `paused_engine_unavailable` | **yes, `salesnav_extraction_runs` (live, SN applied)** | yes / 5s / 120s | refuses while 080 is applied (`$order_guard$`) and while any run is `paused_engine_unavailable` |
| 9 | 20270315000030 | `extension_sessions.product` | yes, `extension_sessions` (hot: every heartbeat writes it) | yes / 5s / 120s | drops the column |
| 10 | 20270315000040 | `usage_meter_claims` + reserve/settle | no table change to `usage_meter_monthly` | yes / 5s / 60s; functions pin `lock_timeout 3s` | refuses while any claim is reserved/held (F40-1) |
| 11 | 20270315000060 | `salesnav_extraction_runs_status_code_required` | yes, live runs table | yes / 5s / 120s | DROP CONSTRAINT (order-independent; run before 020's) |
| 12 | 20270315000080 | submission identity columns + unique index | yes, live runs table | yes / 5s / 60s | drops the columns (loses submission identity); must run before 020's rollback |

## 3. Dependency graph (schema / code / pre-image)

`A -> B`: B must not be applied before A. **S** = B's preflight or DDL needs A's objects. **P** = B pins A's exact
definition (pre-image). **C** = the application at 69eefa570 needs B before deploy.

```
PRODUCTION (applied)                         PROGRAMME (applied nowhere)
20270217000075 consent_records (9) ---P,S---> 20270312000001 ---S---> 20270312000002 ---S---> 20270312000003
20260639 email_jobs (7 types) ------------P-------------------------------------------------> 20270312000003
companies, storage.buckets ---------------S---> 20270312000002
20260527/phase9 rpa_retry_queue ----------S---> 20270314000001  (logical: provider_account_id names an rpa_sessions
20260527 rpa_sessions + audit_events -----S---> 20270315000010   account; apply 010 first or together)
20270204000000 R-1 REVOKE (prod-only) ----idempotent with 010's REVOKE
auth.role() ------------------------------S---> 20270314000010
20260713 reaper body ---------------------P---> 20270315000001 (rollback re-creates it: D4 Q1)
20270217000073 runs + 3 named objects ----S,P-> 20270315000020 ---S---> 20270315000080
                    |                                 |  (080 preflight needs engine_selection_reason; 020's
                    |                                 |   managed 34-column grant list is the base of 080's grants)
                    +---------------S---------------> 20270315000060 (independent of 020's DDL; composes with both)
extension_sessions -----------------------S---> 20270315000030
usage_meter_monthly + increment_usage_meter S---> 20270315000040
```

Code edges (deploy blockers) at 69eefa570, each verified by reading the caller:

| Migration | Needed by | If the code ships first |
|---|---|---|
| 20270314000010 | `extensionHandshakeStore.ts:44-56` (any RPC error -> `ExtensionHandshakeStoreUnavailableError`) -> `extensionSessionService.ts:196-198` | **every signed extension request answers 503 `REPLAY_STORE_UNAVAILABLE`** (both packages, released and RC builds); pairing fails. BLOCKER |
| 20270315000020 | `store.ts:256-262` `RUN_COLUMNS` (every run read selects the lease columns), `store.ts:744-785` (`page_submit_claimed_at`), `runLease.ts`, `loop.ts`, `pageReconciliation.ts`, lease RPCs | every Sales Navigator run read fails (PostgREST 42703), so `/runs/open`, `/runs/:id`, `/next`, `/pages`, `/pause`, `/close`, `/cancel` and the UI run view fail closed. BLOCKER (detail in the matrix) |
| 20270315000040 | `decideEntitlement` -> `usage_claim_reserve` (C's owner item) | `unavailable` for every new quota-controlled execution: community-AI sends and extension write hand-outs refuse (fail closed, re-executable per W-9). BLOCKER for engagement writes |
| 20270315000080 | `store.ts:225-230` | tolerant: a key-less insert retries without the columns; a KEYED (workflow / idempotent) submission refuses `idempotency_unavailable`. Not a blocker while the workflow runtime is unregistered |
| 20270315000030 | heartbeat/presence | tolerant (030 header "DEPLOY ORDER"): product reads unknown, the extension is never selected for Sales Navigator |
| 20270315000010 | `rpaSessionStore.ts` | RPA login is blocked (`rpaLoginBlock.ts`, owner #17); restores read `reauth_required`; no plaintext path opens |
| 20270314000001 | `rpaRetryQueue.ts` claim RPCs | RPA retry flush fails closed (RPA disabled) |
| 20270315000001 | reaper cron (no code dependency) | old body keeps mislabelling (R2) until applied |
| 20270312000001..3 | TPIG services | `TPIG_ENFORCEMENT_MODE` unset = `off`: nothing is read. The Control Plane treats TPIG `off` as closed (`governanceTpig.ts` rule 2), so the Control Plane never opens a Sales Navigator engine without TPIG `observe`/`enforce` **and** these three migrations |

## 4. Apply order (final)

Each step is its own owner approval, broadcast to all sessions, with the D4 read it depends on run first.

1. **20270314000010** (no D4 read needed; new objects only).
2. **20270315000040** (no D4 read needed; new objects only).
3. **20270315000020**, after D4 Q9 (pre-image md5s) and Q10 (size, open runs).
4. **20270315000060**, after Q10 `violators_060` (0 -> validates in-file; >0 -> NOT VALID + 20270315000061 later).
5. **20270315000080** (preflight requires 020).
6. **20270315000030** (any time; tolerated). Apply at a quiet moment: its CHECK is added and validated on the hot
   `extension_sessions` table under `lock_timeout 5s`; a lock timeout is a clean failure, retry.
7. **20270315000001**, after D4 Q1 matches the local reference md5.
8. **20270315000010**, then the owner's `VACUUM` step (D6 plan), then **20270314000001**. Not on the Control Tower
   critical path; they wait for `SESSION-STORE-ACTIVATION.md`.
9. **20270315000110** (Agent D, outreach safeguard; round 4d): independent of every other file; apply it **before the
   merge to `main`** that carries the outreach-safeguard code (a merge deploys the worker).
   `OUTREACH_RECIPIENT_SAFEGUARD_ENFORCED` stays unset until the owner decides.
10. **20270312000001 -> 002 -> 003** (TPIG; owner D-1/D-4/counsel). Needed before any `TPIG_ENFORCEMENT_MODE` other than
   `off` - and, because of the Control Plane rule above, before the Control Plane can open Sales Navigator at all.

Steps 1 to 5 must all precede the integration web deploy (matrix section 3). Rollback order is the exact reverse;
SQL enforces two of the pairs (080 before 020; 074 before 073) and the paused-status refusal on 020.

## 5. Changes after F's approvals, reviewed in this round

### 5.1 20270315000020 @ e0846f1e8 (QA I-1, owner rule D3): APPROVED
- `salesnav_run_lease_reconcile` 'confirmed_not_sent' on an `unknown/response_lost` run now writes
  `paused_engine_unavailable / lease_unconfirmed`, clears `retry_after_at`, `closed_at`, the lease and the uncertain
  page, and bumps the generation. It never writes `running` (new postcondition: the body contains the paused pair and
  no `SET status = 'running'`).
- The pair is in 020's widened status_code CHECK; the one-open-run index includes `paused_engine_unavailable`, so the
  existing `unique_violation` handler still answers `member_has_open_run`.
- Proven on rows (probe, local S_k): reopened -> `paused_engine_unavailable/lease_unconfirmed`, closed_at NULL,
  generation 3 -> 4, no lease owner; a second unknown run of the same member -> `member_has_open_run`, stays
  `unknown/response_lost`; no row in `running`. Chain run 10: idempotent, rollback == pre-image.
- Rollback consequence (documented in the rollback header): a reconciled run now **blocks** 020's rollback until the
  customer resumes or the operator cancels it. Correct direction (073 cannot represent the status).
- No extension impact: the extension acts on `command`; a paused run is not `running`, so no build reads it.

### 5.2 20270315000040 @ 7d1298f90 (QA m-2): APPROVED
- The units-0 (check-only) branch now uses `used + outstanding + 1 <= allowed_until`. A new postcondition pins the
  branch text and the absence of the old comparison.
- Proven: 5/5 -> `quota_exceeded`; 5/6 -> `allowed`; NULL -> `allowed`; units 1 at 5/5 -> `quota_exceeded`; zero
  claims recorded by the three check-only calls. 040 proof 32/32, chain idempotent, rollback == pre-image.
- `RETURNS TABLE` shape unchanged, so no "cannot change return type" risk.

## 6. Existing-data compatibility (Production-shaped rows)

- **073 runs** (`salesnav_extraction_runs`): 11 seeded rows covering every 073 status, legacy runs (no lease),
  `extension`/`rpa`/`unipile` transports, open and closed, `vendor_cursor`, `seen_lead_keys`. 020 changes no row
  (all legacy: generation 0); 060 validates with 0 violators and changes no row; 080 adds NULL columns; every rollback
  keeps every run. The violator path (a `('completed', NULL)` row) leaves 060 NOT VALID and untouched (no placeholder
  code). Production values come from D4 Q9/Q10.
- **074** (`salesnav_daily_quota`): no programme migration touches it (040 shares no object; 020 reads nothing from it).
- **075** consent rows: 20270312000001's new CHECK is a strict superset of 075's nine values, added NOT VALID and
  validated; every existing row passes by construction.
- **`rpa_sessions` markers**: the 4 containment markers (`{format: invalidated, reason: containment_17a,
  invalidated_at}`) stay byte-identical, keep `reauth_reason = 'containment_17a'` (F-R5), 0 audit rows; a plaintext
  row of another org is scrubbed with one count-only audit row; after the rollback plaintext is refused (F-R1).
- **`extension_sessions`**: every existing row gets `product` NULL (legacy session).
- **`rpa_retry_queue`**: empty at the 11-28 authorised read (D4 Q6), so the new shape CHECKs validate trivially.

## 7. Extension compatibility (per migration)

| Migration | Released 1.5.2 / 1.0.0 | RC 1.5.3 / 1.0.1 (`20d307be6`) |
|---|---|---|
| 314-010 | needed by both (the server-side nonce store); no wire change | same |
| 020 | 1.0.0 keeps legacy runs (`lease_generation = 0`); lease-managed runs answer `LEASE_REQUIRED` | 1.0.1 speaks lease protocol 2.5; on a server without `/lease` it falls back to legacy (`li15Worker.js` `snLeaseAnswer` 'absent') |
| 030 | sessions redeemed before 030 carry no product: Sales Navigator re-pair needed | 1.0.1/1.5.3 send `product` at redeem |
| 040 | write hand-outs need it (no wire change) | same |
| 060, 080, 315-001, 010, 314-001, TPIG | no wire change | no wire change |

## 8. Findings (new in round 4)

- **F3-1 (low, 20270315000001).** No explicit `BEGIN/COMMIT` and no `SET LOCAL lock_timeout/statement_timeout`. Four
  statements (CREATE OR REPLACE, REVOKE, GRANT, postcondition DO). Applied through `psql -f`, a failing postcondition
  leaves the new body in place; through the Management API (one simple-query message = one implicit transaction) it
  rolls back. Proposed in-place fix (Agent F, a later round with supabase/ ownership): wrap in `BEGIN; SET LOCAL
  lock_timeout = '5s'; SET LOCAL statement_timeout = '60s'; ... COMMIT;` as its rollback already does. Not applied
  in this round (round-4 ownership excludes supabase/).
- **F3-2 (medium, TPIG 001/003).** The CHECK on `consent_records` and on `email_jobs` is added NOT VALID and then
  VALIDATEd **in the same transaction**, so the ACCESS EXCLUSIVE lock from ADD CONSTRAINT is held during the
  validation scan. `email_jobs` is a working queue of unknown size: the scan blocks the email workers for its duration
  (bounded by `statement_timeout 120s`). Before TPIG is applied: add a count-only size read (`reltuples` of both
  tables) to D4, and if `email_jobs` is not small, split the VALIDATE into its own transaction (it then takes only
  SHARE UPDATE EXCLUSIVE). Not on the Control Tower critical path.
- **F3-3 (registry metadata).** The round-4 slots 20270315000090 (A), 100 (B), 110 (D) were not registered; the
  020 and 040 notes do not mention the post-approval changes. Fixed in the registry commit of this round
  (metadata only). The 073/074/075 correction stays a separate proposal for cb.

## 9. Round 4b re-review (Agent E finding E-1) and the column-completeness control (E-4)

### 9.1 Per-sha verdicts

Diff basis: `git diff <last approval> 69eefa570 -- <file> <rollback>`. For both files the only commit in the range is
the QA fix named below (`git log c824d8394..69eefa570` / `17db55c7f..69eefa570` on the four paths).

| Migration | State reviewed | Previous approval | Non-comment change | Verdict |
|---|---|---|---|---|
| 20270315000020 + rollback | `e0846f1e8` (= file at `69eefa570`) | `c824d8394` YES | reconcile reopen `running` -> `paused_engine_unavailable/lease_unconfirmed` (+ `retry_after_at = NULL`); one new postcondition. Rollback: comments only | **YES @ e0846f1e8** |
| 20270315000040 + rollback | `7d1298f90` (= file at `69eefa570`) | `17db55c7f` YES | units-0 test `used + outstanding + 1 <= allowed_until`; one new postcondition. Rollback unchanged | **YES @ 7d1298f90** |

### 9.2 Evidence (local throwaway PG17 only; `tpig-local-replay.py start C:/tmp/wsF3 C:/tmp/f3b-replay 55593`, stopped and removed afterwards)

Tool `C:/omnivyra-archive/tools/agentF/f3b-020-040-rereview.sh`; log
`C:/omnivyra-archive/evidence/agentF-20261129/agentF-f3b-020-040-rereview.log` (replay log
`agentF-f3b-replay-start.log`, gap failures none). **37/37 CHECK OK, FAILS=0.** Catalog snapshot (columns + column ACLs,
table ACL/RLS, constraints + validated, indexes, triggers, `salesnav_run_*` / `usage_claim_*` functions with body md5,
secdef, config, ACL) of S_k: `6ba9b528505ea0bf062a7a9b6b05213f`.
- **040:** re-run succeeds and equals S_k (idempotent). With one open (`reserved`) claim the rollback **refuses**
  ("UMC rollback refused: 1 open claim"), changes nothing (snapshot = S_k) and the claim stays `reserved`. After a
  `release` settle the rollback drops the register; re-apply equals S_k; units 0 at allowance 0 -> `quota_exceeded`.
- **020:** before and after a **020 re-run with 080 applied**, service_role on `submission_key` = INSERT yes / UPDATE
  no, `status` UPDATE yes (**B80-4 holds**); the re-run equals S_k. The 020 rollback **refuses while 080 is applied**
  (no change). A run reconciled `confirmed_not_sent` reopens `paused_engine_unavailable/lease_unconfirmed`; after the
  080 and 060 rollbacks the 020 rollback **refuses while that run exists** and keeps the lease columns; once the run is
  resolved it runs and restores 073's exact CHECKs and index (md5 `9442f857...`, `6f9ea2d9...`, `cc05b397...`) and removes
  the reconcile function. Re-applying 020 + 060 + 080 equals S_k, with 080's grants intact; final snapshot = S_k.

### 9.3 E-4: column completeness with a failing control

`backend/tests/realschema/salesnav_runs_column_completeness.test.ts` (commit `d3684d7b6`): every catalog column of
`salesnav_extraction_runs` must be in MANAGED (34), LEASE (11) or SUBMISSION (080's 5, INSERT-only when present);
non-vacuous (34 + 11 present). On the same replay (`W6_DB_URL=.../proof`), log
`agentF-f3b-e4-completeness.log`:
- green at S_k: **4 passed**;
- **failing control:** `ALTER TABLE public.salesnav_extraction_runs ADD COLUMN f3_planted_extra text` -> **1 failed,
  3 passed**, the failure names `"f3_planted_extra"`;
- column dropped -> **4 passed** again.

## 10. Round 4d: review of Agent D's 20270315000110_outreach_recipient_safeguard

Reviewed at `C:/tmp/wsD3` `wsD3/outreach-dedup-20261129` @ **`0c47442c6`** (base `69eefa570`; the two files were added
by `dd8db30d9`, `git diff 69eefa570 0c47442c6 -- supabase/ scripts/migrations/` = exactly the migration and its
rollback). Nothing committed in wsD3.

### 10.1 Verdict

| Migration | Sha | Verdict |
|---|---|---|
| 20270315000110 + `rollbacks/outreach_recipient_safeguard_rollback.sql` | `0c47442c6` | YES with F110-1 open - **superseded** by the edit at `0453d1c7f` (10.5) |
| 20270315000110 + rollback | `0453d1c7f` | YES (F110-1/2/3 closed; section 10.5) - **superseded** by `c09220078` (10.6) |
| 20270315000110 + rollback | **`c09220078`** | **YES** (R-6 key bound 16 -> 64; section 10.6) |

### 10.2 Checklist (memory `feedback_migration_review_checklist.md`)

1. **Applied anywhere? No.** Without Production access: the file exists only from `dd8db30d9` on the wsD3 branch
   (`git log --all`), it is absent from `origin/main` `d9d047ae8`, its version was allocated on 2026-11-29 (register
   ROUND 4), every Production apply needs an owner-approved apply record and none in
   `final-20261108/apply-*` names it, and its header says "NOT APPLIED ANYWHERE". It is edited in place until applied.
2. **Views:** none.
3. **Grants.** `REVOKE ALL ... FROM PUBLIC, anon, authenticated, service_role` on both tables and the function
   **before** the grants. Proven both ways with `aclexplode(coalesce(acl, acldefault))` (PUBLIC included), column ACLs
   and MAINTAIN, on the replay **and again under the worst default ACL** (an added `ALTER DEFAULT PRIVILEGES ... GRANT
   ALL ON TABLES/FUNCTIONS TO anon, authenticated, service_role, PUBLIC` before a fresh apply): the non-owner ACL is
   exactly `service_role` SELECT on the ledger; SELECT/INSERT/UPDATE on the policy table; EXECUTE on the function. No
   column ACL, no MAINTAIN for any role, no PUBLIC. `anon` calling the function: permission denied; `service_role`
   INSERT into the ledger or DELETE from the policies: permission denied. Its own postcondition covers the same,
   including MAINTAIN on PG17 and `has_any_column_privilege`.
4. **Renames:** none.
5. **Function.** SECURITY DEFINER; `proconfig` exactly `{"search_path=public, pg_temp",lock_timeout=3s}` (pg_temp
   LAST); every relation in the body is schema-qualified (`public.`), so the pin is defence in depth; no other
   definition of the function exists (new name). `lock_timeout` also bounds the advisory-lock waits.
6. **Silent no-ops:** explicit `BEGIN;`/`COMMIT;`, so the `SET LOCAL lock_timeout 5s / statement_timeout 60s` apply.
- **Expand/contract closure: OK.** Pure EXPAND (two new tables, one new function); depends only on
  `public.community_ai_actions` and `gen_random_uuid()` (both in the Production baseline); no dependency on any
  2027031x programme file and none on it; its rollback needs nothing a later migration creates.
- **check-migration-quality** in wsD3: OK (146 new valid, 0 violations); in wsF3 after the registry commit: OK.

### 10.3 Replay (local throwaway PG17; whole chain 20270312* .. 20270315000110)

`tpig-local-replay.py start C:/tmp/wsD3 C:/tmp/f3d-replay 55594` (no failed file; stopped and removed afterwards).
Tool `C:/omnivyra-archive/tools/agentF/f3d-110-review.sh`, log
`C:/omnivyra-archive/evidence/agentF-20261129/agentF-f3d-110-review.log`: **34/34 CHECK OK, FAILS=0**.
- forward (in the chain) and an **idempotent re-run** == snapshot S110 `2710480f0a69719728bcd1207a2debea`;
- rollback on an empty ledger removes exactly the three objects (== pre-image S0 `fc967abd...`); re-apply == S110;
- behaviour: first send `reserved`; same action `already_reserved`; another action with an overlapping key it did not
  see `conflict` (names the holder); one that saw it `reserved`; a refusal `refusal_recorded`; a malformed key 22023;
- **rollback refusal:** with 5 live reservations it REFUSES ("ORS rollback refused: 5 live ...") and changes nothing
  (snapshot equal, 6 ledger rows kept); after releasing the others and ageing the last to 31 days it runs, equals S0,
  and the re-apply equals S110.

### 10.4 Findings (for Agent D, via the Control Tower)

- **F110-1 (LOW, correct-sending defence in depth; fix before apply).** The key check is on
  `array_to_string(recipient_keys, ',')`, both in the table CHECK and in the function's argument check.
  `array_to_string` skips NULL elements, and a comma inside one element is indistinguishable from a separator. Proven
  (probes in the log):
  - `ARRAY['<64 hex>', NULL]` is admitted;
  - an element `'<key e>,<key f>'` is admitted as ONE key, and a later send to `<key f>` does **not** conflict with it
    (`&&` compares whole elements).
  Today's code always passes 64-hex sha256 elements, so the path needs a buggy or hostile `service_role` caller.
  Proposed fix (both places): add `array_position(recipient_keys, NULL) IS NULL AND
  strpos(array_to_string(recipient_keys, ''), ',') = 0` (function: the same on `p_recipient_keys`), plus a
  postcondition/real-schema case for each probe.
- **F110-2 (INFO, owner/D decision).** The rollback guard counts live reservations younger than **30 days**, but a
  tenant's `duplicate_window_seconds` and `uncertain_hold_seconds` go up to **90 days** (7776000). A 31-to-90-day-old
  reservation still protects a person for such a tenant, and the rollback drops it without refusing. Option: refuse on
  any live reservation younger than the largest configured window (or 90 days).
- **F110-3 (INFO).** The postcondition checks no column-level privilege on `outreach_recipient_policies` for
  `service_role` (the live state is correct: no column ACL exists).

### 10.5 Round 4e re-review @ `0453d1c7f` (Agent D's in-place fix of F110-1/2/3; parent `0c47442c6`): **YES**

`git diff 0c47442c6 0453d1c7f -- supabase/` touches only the migration and its rollback (plus D's real-schema test):
- **F110-1 closed.** Table CHECK adds `array_position(recipient_keys, NULL) IS NULL AND
  strpos(array_to_string(recipient_keys, ''), ',') = 0` before the join test; the function validates every element on
  its own (`EXISTS (SELECT 1 FROM unnest(p_recipient_keys) k WHERE k IS NULL OR k !~ '^[0-9a-f]{64}$')`).
- **F110-2 closed.** The rollback guard counts live reservations younger than `greatest(90 days, the largest window in
  any policy row)` after locking BOTH tables ACCESS EXCLUSIVE; the message names the window.
- **F110-3 closed.** The postcondition now proves, per column, service_role SELECT/INSERT/UPDATE on every policy column
  and no column-level REFERENCES, and SELECT on every ledger column. (It enumerates columns through
  `information_schema.columns`, which shows the applier only the columns it may see; the applier is the owner, so it
  sees all. Not a finding.)
- Nothing else changed (no grant, lock, timeout, function config or rollback-order change).

Replay: throwaway local PG17, whole chain 20270312* .. 20270315000110 from `C:/tmp/wsD3` @ `0453d1c7f`
(`tpig-local-replay.py start ... 55595`, no failed file; stopped and removed). Tool
`C:/omnivyra-archive/tools/agentF/f3e-110-rereview.sh`, log `agentF-f3e-110-rereview.log` (replay
`agentF-f3e-replay-start.log`): **44/44 CHECK OK, FAILS=0**.
- forward + idempotent re-run == S110 `114cc97afb80317edcd502a4ae8b3675`; every grant check of 10.2 passes again,
  including under the worst default ACL;
- **F110-1 probes now refused:** a NULL element -> function 22023 and table CHECK `outreach_recipient_sends_keys_check`;
  a comma-joined element -> the same two refusals; control: a clean two-key array is still admitted;
- **F110-2:** with live reservations the rollback refuses (3 live) and changes nothing; a **31-day** and an **89-day**
  live reservation now each **block** the rollback; control: at **91 days** (outside every window) it runs;
- **F110-3:** service_role holds SELECT/INSERT/UPDATE on every policy column, no role holds a column-level REFERENCES
  (or anon SELECT / authenticated UPDATE); **red control:** the migration's own `$verify$` block, extracted from the file
  and run after a planted `GRANT REFERENCES (organization_id)`, RAISES "column-level REFERENCES on
  outreach_recipient_policies" (rolled back; no grant left);
- clean rollback == pre-image S0 `fc967abdf18dda8d7a3b649f9c2015cb`; re-apply == S110.
- `check-migration-quality` in wsD3 @ `0453d1c7f`: OK (146 new valid).

### 10.6 Round 4f re-review @ `c09220078` (R-6; parent `0453d1c7f`): **YES**

- **Diff.** `git diff 0453d1c7f c09220078 -- supabase/`: the migration only (the rollback is byte-unchanged, so its
  90-day guard is unchanged). Two code lines and one comment: `cardinality(recipient_keys) BETWEEN 1 AND 64` in the
  table CHECK and `cardinality(p_recipient_keys) NOT BETWEEN 1 AND 64` in the function (both were 16). No grant, lock,
  timeout, `search_path`/`proconfig`, postcondition or rollback change. (The module change, refuse above 64 instead of
  truncating, is D's code, not reviewed here.)
- **Replay.** Throwaway local PG17, whole chain 20270312* .. 20270315000110 from `C:/tmp/wsD3` @ `c09220078`
  (`tpig-local-replay.py start ... 55596`, no failed file; stopped and removed).
  - The full f3e set: **44/44** (`agentF-f3f-110-f3e-set.log`): forward + idempotent re-run == S110
    `1dd15e2bffdfc8da32057b7e696a90f9`; grants both ways incl. the worst default ACL; F110-1 probes refused (function
    22023, CHECK); F110-2 31- and 89-day reservations block the rollback, 91 days lets it run; F110-3 column grants both
    ways with the red control; clean rollback == S0 `fc967abd...`; re-apply == S110.
  - R-6 probes (`f3f-110-r6-probes.sh`, `agentF-f3f-110-r6-probes.log`): **12/12**. 64 keys accepted by the function
    (`reserved`, 64 distinct keys stored) and by the CHECK; 65 keys refused by the function (22023) and by the CHECK
    (23514 `outreach_recipient_sends_keys_check`). Concurrency: 3 rounds of two sessions committing 64-key decisions for
    the same person with **opposite key orders**, overlapping in time (each holds its transaction 1.5 s): every round
    exactly one `reserved` and one `conflict`, **no deadlock** (the function sorts the keys before locking).
- **Lock footprint (note).** One 64-key decision holds **64 advisory locks** (75 locks in all in that transaction,
  measured). `max_locks_per_transaction` is not a per-transaction cap: it sizes the SHARED lock table at
  `max_locks_per_transaction x (max_connections + max_prepared_transactions)` slots (locally 64 x 100 = 6,400), and one
  transaction may hold more than 64 while the table has room. 64 advisory locks therefore fit under the PostgreSQL
  default (64) unless very many such decisions run at once alongside other lock-heavy work. **Supabase's Production
  value is UNVERIFIED**: the repository holds no `max_locks_per_transaction` setting (`git grep` over the tree finds
  none), so I assume the PostgreSQL default of 64 and Supabase's plan-sized `max_connections`. A read-only `SHOW
  max_locks_per_transaction` would settle it (a D4-style catalog read; not proposed as blocking). Exhaustion would
  surface as "out of shared memory" on the lock, which the caller treats as unavailable (fail closed, nothing sent).
- `check-migration-quality` in wsD3 @ `c09220078`: OK (146 new valid).
