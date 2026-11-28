# D4 — Proposed Production read plan (NOT APPROVED, NOT EXECUTED)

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

## What happens with the answers

- Q1 mismatch → re-derive the rollback from Production. 20270315000001 is not proposed for application until then.
- Q2 > 0 → propose (do not apply) a forward data-correction migration: `failed` + `lease_reaper` →
  `skipped` + `OUTCOME_UNKNOWN`, evidence preserved. Owner approval needed, as for any Production migration.
- Q3/Q4 > 0 → the operator review list (`listClaimedUnknownDispatches`, plus a scheduler/manual equivalent)
  is a release prerequisite.
- Q5 → recorded in the release evidence as the live exposure of R2/R3 before the fix.
