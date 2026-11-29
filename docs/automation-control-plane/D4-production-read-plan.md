# D4 — Proposed Production read plan (NOT APPROVED, NOT EXECUTED)

**Round 4 (2026-11-29): use `D4-QUERY-APPROVAL-PACK.md` for approval.** It carries this file's SQL verbatim plus findings D4-1..D4-8 (the runner sends no `read_only:true` and cannot send the common block; Q7 false alarm; Q3/Q4 tenant-identifiable) and the replacements Q3m/Q4m/Q7c, Q12, Q13.

Status: **prepared only** (owner D4, 2026-11-28: "Prepare the exact read-only SQL, scope, expected
outputs and data-minimisation plan. Do not connect to Production or execute queries.")

Nothing in this file has been run against Production. Each query needs separate, explicit owner
approval, and runs, if approved, only through the existing read-only path
(`C:/omnivyra-archive/tools/prod-readonly-catalog-query.js`: read-only transaction, statement
timeout, no role minting, no Supabase CLI).

## Purpose

These reads settle facts the integration branch's safety fixes depend on. No code path needs
them in order to be correct. They tell the release plan how much existing data is affected.

| # | Question | Why it matters |
|---|---|---|
| Q1 | Is the live `reap_community_ai_action_leases()` the repo's 20260713 body? | The rollback for 20270315000001 re-creates that body; the pre-image must be proven, not assumed (body md5 alone is not the function). |
| Q2 | How many rows did the old reaper label `failed` after a claim (R2 legacy)? | These are `outcome_unknown`, not failures. Sizes the operator review; decides whether a data-correction migration is needed. |
| Q3 | Are there `pending`+`browser` rows with an expired, unreleased lease right now? | After R3 these are never re-offered; they become operator-review items. |
| Q4 | Are there `approved` rows held by an expired scheduler or manual lease? | They are blocked (safe), but stuck; sizes the reconciliation tooling. |
| Q5 | How often did leases expire in the last 30 days, by phase? | Tells whether R2/R3 were theoretical or live. |
| Q6 | Are any `rpa_retry_queue` rows armed? | Confirms the RPA retry path has no pending work before the claim migration. |
| Q7 | How many `rpa_sessions` rows would 20270315000010 scrub, how many orgs, and has anything been written since the 2026-11-10 containment? | D6: sizes the wipe, the re-authentication and the customer communication. Proves the login block held. (Agent F, 2026-11-29) |
| Q8 | Are the pre-containment plaintext tuples of `rpa_sessions` still in the heap or TOAST (dead tuples / last vacuum)? | D6: secure-deletion verification, before and after the VACUUM step. |
| Q9 | Is 073's `salesnav_extraction_runs` present with its exact status_code CHECK, and is 020 really absent? | D7 / 020: the pre-image for 020's rollback and for 060; table size for the lock plan. |
| Q10 | How many runs carry a NULL `status_code` under a status that requires one? | D7: decides whether 060 validates in-file (0) or needs data remediation and a separate VALIDATE. |
| Q11 | How many live extension sessions exist, and how many carry a product? | D5: the existing-session compatibility (the Sales Navigator re-pair after the integration deploy). |

## Data minimisation (applies to every query)

- **Counts and aggregates only.** No `target_id`, `suggested_text`, `final_text`, `execution_result` bodies,
  user ids or contact identifiers are selected.
- Organisation identity is reduced to `md5(organization_id::text)` truncated to 8 characters, and only where
  a per-org distribution is needed (Q2, Q3). No company names are selected.
- Time is bucketed to the day.
- Output is pasted into the report as a table; no raw rows are stored on disk.

## Queries

### Q1 — reaper function identity (catalog only)

```sql
SELECT p.oid::regprocedure                         AS fn,
       p.prosecdef                                 AS security_definer,
       p.proconfig                                 AS config,
       md5(p.prosrc)                               AS body_md5,
       p.proacl::text                              AS acl,
       has_function_privilege('anon', p.oid, 'EXECUTE')          AS anon_exec,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_exec,
       has_function_privilege('service_role', p.oid, 'EXECUTE')  AS service_role_exec
FROM   pg_proc p
JOIN   pg_namespace n ON n.oid = p.pronamespace
WHERE  n.nspname = 'public' AND p.proname = 'reap_community_ai_action_leases';
```

Expected: one row. `security_definer = true`, `config = NULL`, `anon_exec = authenticated_exec = false`,
`service_role_exec = true`, and `body_md5` equal to the md5 of the 20260713 `prosrc`. The comparison value
is computed locally from the replayed function, not hand-typed. A mismatch means the rollback is not the
pre-image, and it must be re-derived from Production before 20270315000001 can be approved.
Local reference value (Agent F, 2026-11-29, replay on local PG17 by `C:/omnivyra-archive/tools/agentF/f-migration-proof.py`):
`md5(prosrc)` = `bf2a0d9d9adcc1ec53a8b6404e14192d`. The 20270315000001 rollback's postcondition pins this value
(F-R2). Q1 uses `md5(p.prosrc)`. If Production's body carries CR line ends, compare `md5(replace(prosrc, E'\r', ''))`.

### Q2 — reaper-mislabelled `failed` rows (R2 legacy)

```sql
SELECT execution_result->>'error_code'              AS reaper_code,
       execution_mode,
       date_trunc('day', updated_at)::date          AS day,
       count(*)                                     AS n,
       count(DISTINCT organization_id)              AS orgs
FROM   community_ai_actions
WHERE  status = 'failed'
  AND  execution_result->>'source' = 'lease_reaper'
GROUP  BY 1, 2, 3
ORDER  BY 3 DESC, 1;
```

Expected: possibly zero. Before 20260713 the reaper raised 42601 on every run, so it never wrote. Any row is
a claimed dispatch whose delivery is unknown.

### Q3 — claimed browser dispatches, lease expired unreleased (now)

```sql
SELECT left(md5(organization_id::text), 8)          AS org_hash,
       (dispatch_acknowledged_at IS NOT NULL)       AS acknowledged,
       count(*)                                     AS n,
       min(dispatch_lease_expires_at)::date         AS oldest_expiry_day
FROM   community_ai_actions
WHERE  status = 'pending'
  AND  execution_mode = 'browser'
  AND  dispatch_lease_id IS NOT NULL
  AND  dispatch_lease_expires_at < now()
GROUP  BY 1, 2
ORDER  BY 3 DESC;
```

### Q4 — approved rows held by an expired server-side lease

```sql
SELECT dispatch_lease_holder_id                     AS holder,   -- 'community_ai_scheduler' / 'community_ai_manual_execute' / extension holder hash
       count(*)                                     AS n,
       min(dispatch_lease_expires_at)::date         AS oldest_expiry_day
FROM   community_ai_actions
WHERE  status = 'approved'
  AND  dispatch_lease_id IS NOT NULL
  AND  dispatch_lease_expires_at < now()
GROUP  BY 1
ORDER  BY 2 DESC;
```

Holder ids that are extension holder hashes (32 hex characters) are reported only as `extension:<count>`;
the hash value is not reported.

### Q5 — lease expiry events, last 30 days

```sql
SELECT metadata->>'phase'                           AS phase,
       execution_mode,
       date_trunc('day', created_at)::date          AS day,
       count(*)                                     AS n
FROM   community_ai_execution_metric_events
WHERE  event_type = 'lease_expired'
  AND  created_at >= now() - interval '30 days'
GROUP  BY 1, 2, 3
ORDER  BY 3 DESC, 1;
```

### Q6 — RPA retry queue armed rows

```sql
SELECT count(*)                                     AS total,
       count(*) FILTER (WHERE next_retry_at <= now()) AS due_now
FROM   rpa_retry_queue;
```

(Prior authorised read, 11-28: empty. Re-read only if the claim migration's release window moves.)

### Safeguards common to Q7 to Q11 (Agent F, 2026-11-29)

Each query runs, if approved, as its own call through `prod-readonly-catalog-query.js`. Inside that call:

```sql
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '1s';
SET LOCAL idle_in_transaction_session_timeout = '15s';
-- the one query
ROLLBACK;
```

- The Management API returns only the **last** statement's rows and drops NOTICEs. The tool must return the
  query's rows, never the `SET` result. Each query also returns `transaction_read_only` and `read_at` from a
  one-row identity CTE joined `LEFT JOIN ... ON true`, so an empty payload still returns one row that proves it
  ran read-only. One row with all payload columns NULL means "no matching rows". It does not mean the read failed.
  An error is a failed read, never "zero".
- Only SELECTs on catalog views, statistics views and the named tables. No functions with side effects, no role
  minting, no Supabase CLI (`migration list --linked` creates a login role).
- **Expected DB impact:** a sequential scan of a table with fewer than 1,000 rows (Q7, Q10, Q11), or catalog and
  statistics reads only (Q8, Q9). They take ACCESS SHARE locks, which conflict only with ACCESS EXCLUSIVE, and run
  in milliseconds. No writes, no WAL beyond the transaction's own virtual xid.
- **No tenant-identifiable data** is returned unless a query says otherwise. Output is counts, closed-set enum
  values (status, platform, transport) and dates. `storage_state` is never selected. It is evaluated by
  predicates inside the database, and only booleans are aggregated. `session_token` is never selected.

### Q7 — `rpa_sessions` scrub candidates (D6)

Tables: `public.rpa_sessions` (the pre-010 columns only: `organization_id`, `platform`, `storage_state`,
`expires_at`, `updated_at`), so the query works before and after 010. Run Q9-style presence first only if
`rpa_sessions` might be absent. It existed on 2026-11-10.

```sql
WITH ident AS (
  SELECT now() AS read_at, current_setting('transaction_read_only') AS ro
), cls AS (
  SELECT s.platform,
         CASE
           WHEN jsonb_typeof(s.storage_state) = 'object'
            AND s.storage_state->>'format' IN ('omnivyra.rpa_session.invalidated', 'omnivyra.rpa_session.revoked')
            AND (s.storage_state - ARRAY['format', 'reason', 'invalidated_at', 'revoked_at']) = '{}'::jsonb
             THEN 'marker'
           WHEN jsonb_typeof(s.storage_state) = 'object'
            AND s.storage_state->>'format' = 'omnivyra.rpa_session.v1'
            AND s.storage_state->>'alg' = 'aes-256-gcm'
            AND jsonb_typeof(s.storage_state->'ciphertext') = 'string'
            AND (s.storage_state->>'ciphertext') ~ '^(k1:[0-9a-f]{8}:)?[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$'
             THEN 'envelope_v1'
           ELSE 'other'
         END                                                        AS cls,
         CASE WHEN (s.storage_state->>'reason') IN ('containment_17a', 'legacy_plaintext', 'account_unbound')
              THEN s.storage_state->>'reason' ELSE NULL END          AS marker_reason,
         (s.storage_state ? 'cookies' OR s.storage_state ? 'origins') AS plaintext_keys,
         (s.expires_at IS NULL OR s.expires_at > now())              AS not_expired,
         (s.updated_at > timestamptz '2026-11-10 07:00:00+00')       AS written_after_containment,
         s.organization_id
  FROM public.rpa_sessions s
), agg AS (
  SELECT cls, platform, marker_reason,
         count(*)                                         AS n,
         count(DISTINCT organization_id)                  AS orgs,
         count(*) FILTER (WHERE plaintext_keys)           AS plaintext_key_rows,
         count(*) FILTER (WHERE not_expired)              AS not_expired_rows,
         count(*) FILTER (WHERE written_after_containment) AS written_after_containment
  FROM cls GROUP BY cls, platform, marker_reason
)
SELECT i.read_at, i.ro, a.*,
       (SELECT count(DISTINCT organization_id) FROM cls) AS orgs_total
FROM ident i LEFT JOIN agg a ON true
ORDER BY a.cls, a.platform;
```

- Purpose: the number of rows 010 would rewrite (`cls = 'other'` or `envelope_v1`; markers are skipped) and the
  number of organisations, plus proof that nothing was written after the 2026-11-10 containment.
- Expected (from the 2026-11-10 record): four rows, all `marker` / `containment_17a`, platforms facebook,
  instagram, linkedin and twitter, `orgs_total = 1`, `plaintext_key_rows = 0`, `written_after_containment = 0`.
  `not_expired_rows = 0`, because the containment set `expires_at = now()`.
- Tenant-identifiable data: **none.** Org identity is reduced to counts. Platforms are a closed set. The marker reason is
  whitelisted to three internal values.
- Safeguards: common block. Impact: a sequential scan of a table of about 4 rows.
- Any `other` row, `plaintext_key_rows > 0`, `written_after_containment > 0` or `orgs_total > 1` **stops the D6
  plan**: the login block leaked (an incident). Report counts only, then go to the owner.

### Q8 — `rpa_sessions` dead tuples and vacuum state (D6, secure deletion)

Views: `pg_class`, `pg_stat_user_tables`, `pg_stat_all_tables` (TOAST), `pg_stat_database`. Functions:
`to_regclass`, `pg_relation_size` (read-only).

```sql
WITH ident AS (
  SELECT now() AS read_at, current_setting('transaction_read_only') AS ro,
         to_regclass('public.rpa_sessions') AS rel
)
SELECT i.read_at, i.ro, (i.rel IS NOT NULL) AS present,
       st.n_live_tup, st.n_dead_tup, st.n_tup_upd, st.n_tup_hot_upd,
       st.last_vacuum, st.last_autovacuum, st.vacuum_count, st.autovacuum_count,
       pg_relation_size(c.oid)                              AS heap_bytes,
       CASE WHEN c.reltoastrelid <> 0 THEN pg_relation_size(c.reltoastrelid) END AS toast_bytes,
       tt.n_dead_tup                                        AS toast_dead_tup,
       tt.last_autovacuum                                   AS toast_last_autovacuum,
       tt.last_vacuum                                       AS toast_last_vacuum,
       d.stats_reset                                        AS db_stats_reset
FROM ident i
LEFT JOIN pg_class c              ON c.oid = i.rel
LEFT JOIN pg_stat_user_tables st  ON st.relid = c.oid
LEFT JOIN pg_stat_all_tables tt   ON tt.relid = NULLIF(c.reltoastrelid, 0)
LEFT JOIN pg_stat_database d      ON d.datname = current_database();
```

- Purpose: whether the plaintext tuples superseded on 2026-11-10 07:00Z can still be in the heap or TOAST. Run it
  before the 010 apply, and again after the owner's VACUUM / VACUUM FULL step.
- Expected: `present = true`, `n_live_tup` about 4. If `last_autovacuum` or `last_vacuum` (heap **and** TOAST) is
  after 2026-11-10 07:00Z and `n_dead_tup = 0`, the dead tuples were reclaimed. Space reclaimed is not zeroed
  (RELEASE-READINESS-PLAN 3.7). If `db_stats_reset` is after 2026-11-10, the counters cannot prove the past, so
  rely on `VACUUM FULL` plus a re-read.
- Tenant-identifiable data: none (statistics only). Safeguards: common block. Impact: catalog and statistics reads
  only. Needs `pg_monitor` / `pg_read_all_stats` (the read-only path's role has it).

### Q9 — `salesnav_extraction_runs` catalog state (D7 / 020 / 060)

Views: `pg_class`, `pg_constraint`, `pg_attribute`, `pg_indexes`. Functions: `to_regclass`,
`pg_get_constraintdef`, `md5`.

```sql
WITH ident AS (
  SELECT now() AS read_at, current_setting('transaction_read_only') AS ro,
         to_regclass('public.salesnav_extraction_runs') AS rel
)
SELECT i.read_at, i.ro, (i.rel IS NOT NULL) AS present,
       (SELECT c.reltuples::bigint FROM pg_class c WHERE c.oid = i.rel)                      AS reltuples,
       (SELECT md5(pg_get_constraintdef(k.oid)) FROM pg_constraint k
         WHERE k.conrelid = i.rel AND k.conname = 'salesnav_extraction_runs_status_code')    AS status_code_def_md5,
       (SELECT k.convalidated FROM pg_constraint k
         WHERE k.conrelid = i.rel AND k.conname = 'salesnav_extraction_runs_status_code')    AS status_code_validated,
       (SELECT md5(pg_get_constraintdef(k.oid)) FROM pg_constraint k
         WHERE k.conrelid = i.rel AND k.conname = 'salesnav_extraction_runs_closed_at')      AS closed_at_def_md5,
       (SELECT count(*) FROM pg_constraint k
         WHERE k.conrelid = i.rel AND k.conname = 'salesnav_extraction_runs_status_code_required') AS corrective_060_present,
       EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = i.rel AND a.attname = 'lease_generation'
                 AND NOT a.attisdropped)                                                     AS lease_columns_020_present,
       (SELECT md5(x.indexdef) FROM pg_indexes x WHERE x.schemaname = 'public'
         AND x.indexname = 'salesnav_extraction_runs_one_open_per_member')                    AS open_index_def_md5
FROM ident i;
```

- Purpose: prove 073 is applied with exactly the repo's CHECK, closed_at CHECK and open-run index text, which are
  the pre-image that 020's rollback restores. Prove that 020 and 060 are absent, and size the table.
- Expected: `present = true`; the three md5 values equal the values computed **locally** from a replay of 073
  (`pg_get_constraintdef` / `indexdef` of the replayed objects; never hand-typed); `status_code_validated = true`;
  `corrective_060_present = 0`; `lease_columns_020_present = false`; `reltuples` small (it may be `-1` if the table
  was never analysed, in which case use Q10's total).
- Local reference values (Agent F, 2026-11-29, 073 as replayed on local PG17): `status_code_def_md5` =
  `9442f85770adee0dc4f206eaaf0132b5`, `closed_at_def_md5` = `6f9ea2d92052d9ee5f7f7bd5c0dd7bf7`,
  `open_index_def_md5` = `cc05b39723241ae3ecff82f4a6e0c9a3`.
- A mismatch means drift: 020's rollback is not the pre-image, and 020 and 060 are held until it is reconciled.
- Tenant-identifiable data: none. Safeguards: common block. Impact: catalog only.

### Q10 — runs whose status requires a code but whose code is NULL (D7)

Table: `public.salesnav_extraction_runs` (073 columns only: `status`, `status_code`, `transport`,
`organization_id`, `created_at`, `closed_at`).

```sql
WITH ident AS (
  SELECT now() AS read_at, current_setting('transaction_read_only') AS ro
), agg AS (
  SELECT status,
         (status_code IS NULL)                         AS code_null,
         transport,
         count(*)                                      AS n,
         count(DISTINCT organization_id)               AS orgs,
         min(created_at)::date                         AS first_day,
         max(created_at)::date                         AS last_day,
         count(*) FILTER (WHERE closed_at IS NULL)     AS open_rows
  FROM public.salesnav_extraction_runs
  GROUP BY 1, 2, 3
)
SELECT i.read_at, i.ro, a.*,
       (SELECT count(*) FROM public.salesnav_extraction_runs
         WHERE status NOT IN ('queued', 'running') AND status_code IS NULL) AS violators_060
FROM ident i LEFT JOIN agg a ON true
ORDER BY a.status, a.code_null, a.transport;
```

- Purpose: `violators_060` decides 060's path. 0 means it adds the constraint and validates it in-file. More
  than 0 means per-row evidence-based remediation, and a NOT VALID constraint until then. `open_rows` also sizes
  the legacy-run window (020) and the rollback refusals.
- Expected: `violators_060 = 0` (every writer refuses NULL: MIGRATION-GRAPH section 5); a small total; `orgs = 1`
  (Sales Navigator ON for the Omnivyra company only).
- Tenant-identifiable data: none. Status and transport are closed sets, orgs is a count, dates are days. **No
  run id is returned.** If remediation is needed, the run ids come from a separate, separately approved read.
- Safeguards: common block. Impact: a sequential scan of a small table, twice (milliseconds).

### Q11 — live extension sessions by product state (D5, optional)

Table: `public.extension_sessions` (`org_id`, `last_seen`, `expires_at`, and `product` only if 030 is applied:
not before, so this form omits it). `session_token` is **never** selected.

```sql
WITH ident AS (
  SELECT now() AS read_at, current_setting('transaction_read_only') AS ro,
         EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = to_regclass('public.extension_sessions')
                   AND a.attname = 'product' AND NOT a.attisdropped) AS product_column_present
), agg AS (
  SELECT count(*)                                                        AS unexpired_sessions,
         count(*) FILTER (WHERE last_seen > (now() AT TIME ZONE 'UTC') - interval '7 days') AS seen_7d,
         count(DISTINCT org_id)                                          AS orgs
  FROM public.extension_sessions
  WHERE expires_at > (now() AT TIME ZONE 'UTC')
)
SELECT i.*, a.* FROM ident i LEFT JOIN agg a ON true;
```

- Purpose: size the sessions that predate the product split (all of them on S0) and therefore the Sales Navigator
  re-pair after the integration deploy. `product_column_present` must be false before 030.
- Note: `last_seen` / `expires_at` are `timestamp without time zone`, so the comparison uses
  `now() AT TIME ZONE 'UTC'`. If the writer stores local time, the 7-day bucket is off by the offset. That is
  acceptable for sizing.
- Expected: small counts; few orgs.
- Tenant-identifiable data: none (counts only). Safeguards: common block. Impact: a sequential scan of a small table.

## What happens with the answers

- Q1 mismatch → re-derive the rollback from Production. 20270315000001 is not proposed for application until then.
- Q2 > 0 → propose (do not apply) a forward data-correction migration: `failed` + `lease_reaper` →
  `skipped` + `OUTCOME_UNKNOWN`, evidence preserved. Owner approval needed, as for any Production migration.
- Q3/Q4 > 0 → the operator review list (`listClaimedUnknownDispatches`, plus a scheduler/manual equivalent)
  is a release prerequisite.
- Q5 → recorded in the release evidence as the live exposure of R2/R3 before the fix.
- Q7 as expected → D6 needs no external customer communication, and 010 scrubs 0 rows. Any deviation → stop and
  treat it as an incident (the login block leaked).
- Q8 → decides whether the owner runs `VACUUM FULL public.rpa_sessions` after 010, and re-reads Q8 afterwards.
- Q9 mismatch → 020 and 060 are held, and the pre-image is re-derived from Production.
- Q10 `violators_060 = 0` → 060 validates in-file. Above 0 → evidence-based remediation, a NOT VALID constraint,
  and a request for a second version for the VALIDATE.
- Q11 → sizes the Sales Navigator re-pair communication (RELEASE-READINESS-PLAN 1.2 step 10).
