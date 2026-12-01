# D4 query approval pack (Agent F, round 4) - NOT APPROVED, NOT EXECUTED

Prepared 2026-11-29 @ `69eefa570` for the owner's per-query approval. **Nothing in this file has been run against
Production.** The SQL of Q1 to Q11 below is extracted byte-for-byte from `D4-production-read-plan.md` (sha256 prefixes
in section 5); Q3m, Q4m, Q7c, Q12 and Q13 are Agent F's proposed replacements and additions and need the same approval.

## 1. Independent inspection: findings

| # | Severity | Finding | Fix proposed |
|---|---|---|---|
| D4-1 | **blocking for execution as documented** | The named runner `C:/omnivyra-archive/tools/prod-readonly-catalog-query.js` sends `{"query": sql}` with **no `read_only: true`** (line 29). The Management API then runs the query as its default (privileged) role with `transaction_read_only = off`; the only protection is the runner's keyword filter (lines 10-16). The 17A label read shows the API supports a read-only call (`run-17a.js` passes `read_only:true` and asserts `current_user = supabase_read_only_user`, `transaction_read_only = on`). | Runner variant (section 3) that sends `read_only: true` and refuses to print rows unless the returned identity columns say `ro = on` and `role_name = supabase_read_only_user` |
| D4-2 | **blocking for execution as documented** | The "Safeguards common to Q7 to Q11" block (`BEGIN ... READ ONLY; SET LOCAL ...; ROLLBACK;`) **cannot be sent**: the runner refuses anything that is not one SELECT/WITH and refuses the `SET` keyword (proven: `f3-d4-filter-check.js` -> COMMON REFUSED). Even if sent, the Management API returns only the **last** statement's rows, which would be the `ROLLBACK`'s (empty) result, so every query would look empty. | The read-only property comes from `read_only: true` (D4-1). Timeouts: the runner variant may send exactly the fixed prefix `SET LOCAL statement_timeout = '5s'; SET LOCAL lock_timeout = '1s';` before the single query, and each query returns `current_setting('statement_timeout')` / `lock_timeout` in its identity row (Q7c shows the pattern). If those columns do not show `5s` / `1s`, the read is recorded as run **without** timeouts (acceptable only for the catalog-only Q1, Q8, Q9, Q12, Q13) |
| D4-3 | **wrong answer (false alarm)** | Q7 `written_after_containment` uses `updated_at > '2026-11-10 07:00:00+00'`, but the containment itself set `updated_at = now()` at **07:00:26Z** (`closure-r17-rpa-containment-20261110/run-17a.js`, statement B). The 4 marker rows would count 4, not the expected 0, and trigger "login block leaked: stop". | Q7c (corrected predicate: after 07:05Z, or a marker whose `updated_at` is > 5 s from its own `invalidated_at`) |
| D4-4 | tenant-identifiable | Q3 returns `left(md5(organization_id::text), 8)`. An unsalted md5 of a known uuid is linkable by anyone holding the company list: a pseudonymous tenant identifier. | Q3m: counts and `count(DISTINCT organization_id)` only |
| D4-5 | tenant-identifiable | Q4 returns `dispatch_lease_holder_id` raw. Extension holder ids are 32-hex hashes derived from a session (`pages/api/extension/commands.ts@d9d047ae8:68-77`), i.e. per-user pseudonymous ids. The plan says they are "reported only as extension:<count>", but the SQL returns them; the minimisation would happen after the data left the database. | Q4m: classify in SQL (`scheduler` / `manual` / `extension` / `other`) |
| D4-6 | impact unknown | Q2, Q3, Q4, Q5 scan `community_ai_actions` / `community_ai_execution_metric_events` with JSONB or non-indexed predicates; their sizes are unrecorded. A 5 s timeout bounds them only if D4-2's prefix takes effect. | Run Q13 (sizes, catalog only) first; skip or narrow any query on a table above ~1M rows |
| D4-7 | low | Q1 to Q6 have no identity row: an empty result cannot be told apart from "the read did not run read-only". | Add the `ident` CTE (as Q3m/Q4m do) when they are re-approved |
| D4-8 | info | Q1/Q8/Q9/Q12/Q13 read catalog and statistics only. Q8 needs statistics visibility (`pg_stat_*` columns are visible to the read-only role per the 17A record's use of the same role; confirm on first run) | none |
| D4-9 | **blocking for any execution** | D4-1 and D4-2 stay open (kept as written above): no runner exists today that sends `read_only: true`, proves the read-only identity, and applies the timeouts. An owner approval of a query is therefore **not executable** until the runner change in section 3 is written, reviewed (with a failing control: a query run without `read_only: true` must be refused by the runner), and recorded with its sha. | section 3, then per-query approvals |

**Writes, locks, side effects (independent check, local throwaway PG17 at S_k and at S0, never Production).** Each
query ran inside `BEGIN READ ONLY` with the timeouts, followed by a `pg_locks` probe of its own backend:
**11/11 parse, the only lock mode taken is `AccessShareLock`, and no transaction id was assigned (no write)**
(`C:/omnivyra-archive/evidence/agentF-20261129/agentF-f3-d4-local-parse.log`; the replacements: section 5). Functions used:
`now`, `current_setting`, `md5`, `left`, `date_trunc`, `to_regclass`, `to_regprocedure`, `pg_get_constraintdef`,
`pg_relation_size`, `pg_total_relation_size`, `has_function_privilege`, `jsonb_typeof`, jsonb operators,
`count`/`min`/`max`/`string_agg`: all read-only, none with a side effect. No sequence, no `pg_advisory*`, no
`set_config`, no `dblink`, no `pg_read_file`. No query selects `storage_state`, `session_token`, `execution_result`
bodies, texts, user ids or contact identifiers.

## 2. Per query

Common to all (once D4-1/D4-2 are fixed): read-only transaction enforced by the API (`read_only: true`),
`statement_timeout 5s`, `lock_timeout 1s`, one statement per call, output pasted as a table, nothing stored on disk.
Lock: ACCESS SHARE only (conflicts only with ACCESS EXCLUSIVE, e.g. a concurrent migration; `lock_timeout` then
fails the read, never waits). WAL: none.

### Q1 - reaper function identity
- Purpose: prove the live `reap_community_ai_action_leases()` is the 20260713 body (pre-image of 20270315000001's
  rollback). Tables/functions: `pg_proc`, `pg_namespace`, `md5`, `has_function_privilege`.
- Expected: 1 row; `security_definer` true; `config` NULL; anon/authenticated EXECUTE false; service_role true;
  `body_md5` = `bf2a0d9d9adcc1ec53a8b6404e14192d` (local reference, run 10), or the CR-normalised compare.
- Minimisation: catalog only; the ACL text names roles, not tenants. Impact: catalog, microseconds.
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

### Q2 - reaper-mislabelled `failed` rows
- Purpose: size R2 legacy (claimed dispatches labelled failed). Table: `community_ai_actions`.
- Expected: 0 or few rows. Minimisation: counts, org count, day; `error_code` is a code. Impact: scan of
  `community_ai_actions` (D4-6).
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

### Q3 - claimed browser dispatches with an expired lease (as written: D4-4) and Q3m (proposed)
- Purpose: operator-review list size. Table: `community_ai_actions`. Expected: 0 or few.
- Minimisation: Q3 returns an org hash (D4-4); **approve Q3m instead**. Impact: as Q2.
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
Proposed replacement Q3m:
```sql
WITH ident AS (
  SELECT now() AS read_at, current_setting('transaction_read_only') AS ro, current_user::text AS role_name
), agg AS (
  SELECT (dispatch_acknowledged_at IS NOT NULL)       AS acknowledged,
         count(*)                                     AS n,
         count(DISTINCT organization_id)              AS orgs,
         min(dispatch_lease_expires_at)::date         AS oldest_expiry_day
  FROM   community_ai_actions
  WHERE  status = 'pending'
    AND  execution_mode = 'browser'
    AND  dispatch_lease_id IS NOT NULL
    AND  dispatch_lease_expires_at < now()
  GROUP  BY 1
)
SELECT i.*, a.* FROM ident i LEFT JOIN agg a ON true ORDER BY a.n DESC
```

### Q4 - approved rows held by an expired server-side lease (as written: D4-5) and Q4m (proposed)
- Purpose: stuck rows by holder class. Table: `community_ai_actions`. Expected: 0 or few.
- Minimisation: Q4 returns raw holder ids (D4-5); **approve Q4m instead**. Impact: as Q2.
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
Proposed replacement Q4m:
```sql
WITH ident AS (
  SELECT now() AS read_at, current_setting('transaction_read_only') AS ro, current_user::text AS role_name
), agg AS (
  SELECT CASE WHEN dispatch_lease_holder_id IN ('community_ai_scheduler', 'community_ai_manual_execute')
              THEN dispatch_lease_holder_id
              WHEN dispatch_lease_holder_id ~ '^[0-9a-f]{32}$' THEN 'extension'
              ELSE 'other' END                        AS holder_class,
         count(*)                                     AS n,
         count(DISTINCT organization_id)              AS orgs,
         min(dispatch_lease_expires_at)::date         AS oldest_expiry_day
  FROM   community_ai_actions
  WHERE  status = 'approved'
    AND  dispatch_lease_id IS NOT NULL
    AND  dispatch_lease_expires_at < now()
  GROUP  BY 1
)
SELECT i.*, a.* FROM ident i LEFT JOIN agg a ON true ORDER BY a.n DESC
```

### Q5 - lease expiry events, last 30 days
- Purpose: live exposure of R2/R3. Table: `community_ai_execution_metric_events`. Expected: counts per phase/day.
- Minimisation: phase, mode, day, count. Impact: 30-day range scan (D4-6).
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

### Q6 - RPA retry queue armed rows
- Purpose: confirm no pending RPA retry work before 20270314000001. Table: `rpa_retry_queue`. Expected: 0 / 0
  (11-28 authorised read: empty). Minimisation: two counts. Impact: tiny table.
```sql
SELECT count(*)                                     AS total,
       count(*) FILTER (WHERE next_retry_at <= now()) AS due_now
FROM   rpa_retry_queue;
```

### Common block (as written: NOT SENDABLE, D4-2)
```sql
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '1s';
SET LOCAL idle_in_transaction_session_timeout = '15s';
-- the one query
ROLLBACK;
```

### Q7 - `rpa_sessions` scrub candidates (as written: D4-3) and Q7c (proposed)
- Purpose: D6, the rows 010 would rewrite, org count, and proof the login block held. Table: `rpa_sessions`.
- Expected (Q7c): 4 rows, all `marker` / `containment_17a`, platforms facebook/instagram/linkedin/twitter,
  `orgs_total` 1, `plaintext_key_rows` 0, `not_expired_rows` 0, `written_after_containment` 0; identity row
  `ro = on`, `role_name = supabase_read_only_user`, `stmt_timeout = 5s`, `lock_timeout = 1s`.
- Minimisation: `storage_state` evaluated in the database, only booleans aggregated; marker reason whitelisted;
  org identity is a count. Impact: scan of ~4 rows.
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
Proposed replacement Q7c:
```sql
WITH ident AS (
  SELECT now() AS read_at, current_setting('transaction_read_only') AS ro, current_user::text AS role_name,
         current_setting('statement_timeout') AS stmt_timeout, current_setting('lock_timeout') AS lock_timeout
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
         -- corrected (round 4): the containment wrote updated_at and invalidated_at = now() at 07:00:26Z in ONE
         -- statement. A row counts as written after containment only if it changed after that write: updated after
         -- 07:05Z, or (a containment marker) updated_at more than 5 s away from its own invalidated_at.
         (s.updated_at > timestamptz '2026-11-10 07:05:00+00'
          OR (s.storage_state->>'reason' = 'containment_17a'
              AND (s.storage_state->>'invalidated_at') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
              AND abs(extract(epoch FROM s.updated_at - (s.storage_state->>'invalidated_at')::timestamptz)) > 5)
         )                                                          AS written_after_containment,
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
SELECT i.read_at, i.ro, i.role_name, i.stmt_timeout, i.lock_timeout, a.*,
       (SELECT count(DISTINCT organization_id) FROM cls) AS orgs_total
FROM ident i LEFT JOIN agg a ON true
ORDER BY a.cls, a.platform
```

### Q8 - `rpa_sessions` dead tuples and vacuum state
- Purpose: D6 secure deletion, before and after the vacuum step. Views: `pg_class`, `pg_stat_user_tables`,
  `pg_stat_all_tables` (TOAST), `pg_stat_database`; `to_regclass`, `pg_relation_size`.
- Expected: present; `n_live_tup` ~4; vacuum timestamps; `db_stats_reset` checked. Minimisation: statistics only.
  Impact: catalog/statistics.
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

### Q9 - `salesnav_extraction_runs` catalog state
- Purpose: 073 pre-image for 020's rollback and 060; 020/060 absent; size. Catalog only.
- Expected: present; md5s = `9442f857...` / `6f9ea2d9...` / `cc05b397...` (local reference, run 10);
  validated true; 060 absent (0); lease columns absent; `reltuples` small. Impact: catalog.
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

### Q10 - NULL `status_code` under a code-requiring status
- Purpose: 060's path (validate in-file or NOT VALID + 20270315000061) and the open-run count; also whether runs
  were created while the legal switch was `true` (2026-11-21..26). Table: `salesnav_extraction_runs`.
- Expected: `violators_060 = 0`; small totals; `orgs = 1`. Minimisation: closed-set status/transport, counts, days;
  no run id. Impact: two scans of a small table.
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

### Q11 - live extension sessions by product state
- Purpose: size the Sales Navigator re-pair after S1. Table: `extension_sessions` (no `session_token`).
- Expected: small counts; `product_column_present` false before 030. Minimisation: counts. Impact: small scan.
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

### Q12 (new) - deploy-readiness probe
- Purpose: the gate before the merge to `main` (RELEASE-COMPATIBILITY-MATRIX section 3 step 4): every object the
  candidate code needs exists. Catalog only (`pg_proc`, `pg_attribute`, `pg_constraint`, `to_regclass`).
- Expected before the applies: `present` < `required`, `missing` lists them; after 314-010/040/020/060/080:
  `present = required = 23`, `missing` NULL. Minimisation: object names only. Impact: catalog.
```sql
WITH need(kind, name) AS (
  VALUES ('fn', 'public.extension_claim_code_issue'), ('fn', 'public.extension_claim_code_peek'),
         ('fn', 'public.extension_claim_code_redeem'), ('fn', 'public.extension_request_nonce_record'),
         ('fn', 'public.usage_claim_reserve'), ('fn', 'public.usage_claim_settle'),
         ('fn', 'public.salesnav_run_lease_claim'), ('fn', 'public.salesnav_run_lease_renew'),
         ('fn', 'public.salesnav_run_lease_release'), ('fn', 'public.salesnav_run_lease_handoff'),
         ('fn', 'public.salesnav_run_lease_reconcile'), ('fn', 'public.salesnav_run_lease_stop_not_attempted'),
         ('fn', 'public.salesnav_run_lease_close_uncertain'), ('fn', 'public.salesnav_run_select_engine'),
         ('fn', 'public.salesnav_run_lease_fence_guard'),
         ('col', 'lease_generation'), ('col', 'engine_selection_reason'), ('col', 'page_submit_claimed_at'),
         ('col', 'submission_key'),
         ('con', 'salesnav_extraction_runs_status_code_required'),
         ('tab', 'public.extension_claim_codes'), ('tab', 'public.extension_request_nonces'),
         ('tab', 'public.usage_meter_claims')
), ident AS (
  SELECT now() AS read_at, current_setting('transaction_read_only') AS ro, current_user::text AS role_name
), chk AS (
  SELECT need.kind, need.name,
         CASE need.kind
           WHEN 'fn'  THEN EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
                                    WHERE s.nspname || '.' || p.proname = need.name)
           WHEN 'col' THEN EXISTS (SELECT 1 FROM pg_attribute a
                                    WHERE a.attrelid = to_regclass('public.salesnav_extraction_runs')
                                      AND a.attname = need.name AND NOT a.attisdropped)
           WHEN 'con' THEN EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conname = need.name
                                      AND k.conrelid = to_regclass('public.salesnav_extraction_runs'))
           WHEN 'tab' THEN to_regclass(need.name) IS NOT NULL
         END AS present
  FROM need
)
SELECT i.read_at, i.ro, i.role_name,
       (SELECT count(*) FROM chk)                       AS required,
       (SELECT count(*) FROM chk WHERE present)         AS present,
       (SELECT string_agg(kind || ':' || name, ', ' ORDER BY name) FROM chk WHERE NOT present) AS missing
FROM ident i
```

### Q13 (new) - table sizes for lock planning
- Purpose: size the tables whose DDL holds ACCESS EXCLUSIVE during a validation scan (F3-2: `email_jobs`,
  `consent_records`), the hot `extension_sessions`, the live runs table, and the D4-6 tables. Catalog/statistics only.
- Expected: one row per table; `reltuples` may be -1 if never analysed (then use `n_live_tup`). Minimisation: table
  names and sizes. Impact: catalog.
```sql
WITH ident AS (
  SELECT now() AS read_at, current_setting('transaction_read_only') AS ro, current_user::text AS role_name
)
SELECT i.*, c.relname, c.reltuples::bigint AS reltuples, pg_total_relation_size(c.oid) AS total_bytes,
       st.n_live_tup, st.last_analyze, st.last_autoanalyze
FROM ident i
LEFT JOIN pg_class c ON c.oid IN (to_regclass('public.email_jobs'), to_regclass('public.consent_records'),
                                  to_regclass('public.extension_sessions'), to_regclass('public.salesnav_extraction_runs'),
                                  to_regclass('public.community_ai_actions'),
                                  to_regclass('public.community_ai_execution_metric_events'))
LEFT JOIN pg_stat_user_tables st ON st.relid = c.oid
ORDER BY c.relname
```

## 3. Runner change required before any approval is used (proposal; the tool is not in this repository)

1. Body `{"query": <sql>, "read_only": true}` (as `run-17a.js` does).
2. Accept exactly one SELECT/WITH, optionally preceded by the fixed literal prefix
   `SET LOCAL statement_timeout = '5s'; SET LOCAL lock_timeout = '1s'; ` (string-equal, nothing else allowed).
3. Refuse to print rows unless the first row carries `ro = 'on'` and `role_name = 'supabase_read_only_user'`.
4. Print `stmt_timeout` / `lock_timeout` from the identity row; record the run as "without timeouts" otherwise.
5. An HTTP error or an `error` body is a **failed read**, never "zero rows" (feedback rule: a null error is not an
   answer).

## 4. Order of use

Round 4d: 20270315000110 (outreach safeguard) needs no D4 read (new objects only, no existing data). It is applied
before the merge to `main` together with 314-010/040/020/060/080; Q12 does not cover it yet - add
`('fn', 'public.outreach_recipient_send_commit')`, `('tab', 'public.outreach_recipient_sends')` and
`('tab', 'public.outreach_recipient_policies')` to Q12's list when the merge carries D's code (Q12 then expects 26/26).


Q13 first (sizes; catalog only) -> Q9, Q10 (020/060/080 applies) -> Q12 before the merge -> Q7c, Q8 (D6) -> Q1
(315-001) -> Q11 (re-pair sizing) -> Q2, Q3m, Q4m, Q5 only if Q13 shows the tables are small -> Q6 only if the 314-001
window moves.

## 5. Provenance

| Query | Source | sha256 (first 16) | Runner filter | Local parse / locks |
|---|---|---|---|---|
| Q1 | D4-production-read-plan.md (verbatim) | `4183db5a02fda08d` | ACCEPTED | parse OK, AccessShareLock only, no xid |
| Q2 | D4-production-read-plan.md (verbatim) | `50107f68a7db36e3` | ACCEPTED | parse OK, AccessShareLock only, no xid |
| Q3 | D4-production-read-plan.md (verbatim) | `4416a63188abbf7b` | ACCEPTED | parse OK, AccessShareLock only, no xid |
| Q4 | D4-production-read-plan.md (verbatim) | `361e6a8f252d31ff` | ACCEPTED | parse OK, AccessShareLock only, no xid |
| Q5 | D4-production-read-plan.md (verbatim) | `1e446a806aa85a25` | ACCEPTED | parse OK, AccessShareLock only, no xid |
| Q6 | D4-production-read-plan.md (verbatim) | `eecc7a8b6f151264` | ACCEPTED | parse OK, AccessShareLock only, no xid |
| COMMON | D4-production-read-plan.md (verbatim) | `1b2517e44d450a76` | REFUSED: only a single SELECT / WITH query | n/a (wrapper) |
| Q7 | D4-production-read-plan.md (verbatim) | `349506cb3432087b` | ACCEPTED | parse OK, AccessShareLock only, no xid |
| Q8 | D4-production-read-plan.md (verbatim) | `befd38272d468cbc` | ACCEPTED | parse OK, AccessShareLock only, no xid |
| Q9 | D4-production-read-plan.md (verbatim) | `1e81a4a9c27886d4` | ACCEPTED | parse OK, AccessShareLock only, no xid |
| Q10 | D4-production-read-plan.md (verbatim) | `b33523dfe9ee7a6b` | ACCEPTED | parse OK, AccessShareLock only, no xid |
| Q11 | D4-production-read-plan.md (verbatim) | `ed536991e6c9f256` | ACCEPTED | parse OK, AccessShareLock only, no xid |
| Q3m | Agent F round 4 (proposed) | `acb27cef47c0d410` | ACCEPTED | parse OK, AccessShareLock only, no xid |
| Q4m | Agent F round 4 (proposed) | `4c619b2be1a2ad05` | ACCEPTED | parse OK, AccessShareLock only, no xid |
| Q7c | Agent F round 4 (proposed) | `4eba6a1f1fd991c8` | ACCEPTED | parse OK, AccessShareLock only, no xid |
| Q12 | Agent F round 4 (proposed) | `b8b049afc498aed0` | ACCEPTED | parse OK, AccessShareLock only, no xid |
| Q13 | Agent F round 4 (proposed) | `c6d1dddf05bb57c2` | ACCEPTED | parse OK, AccessShareLock only, no xid |

The verbatim blocks were extracted from `D4-production-read-plan.md` @ 69eefa570 by fenced-block order; the files are archived in `C:/omnivyra-archive/evidence/agentF-20261129/d4-sql/`. Filter check: `C:/omnivyra-archive/tools/agentF/f3-d4-filter-check.js` (the runner's rules, copied; no network). Local parse/lock logs: `agentF-f3-d4-local-parse.log` (Q1-Q11, two databases), `agentF-f3-d4-new-parse.log` (Q3m/Q4m/Q7c/Q12/Q13). Controls: `agentF-f3-d4-controls.log` (`f3-d4-controls.sql`): the original Q7 predicate counts the 4 containment-shaped markers as written after containment (4, the false alarm), Q7c counts 0, and a marker updated 2026-11-12 is counted by Q7c (1, red control); Q12 with one function dropped reports `present 22 / required 23`, `missing fn:public.extension_request_nonce_record` (red control); at S_k it reports 23/23.
