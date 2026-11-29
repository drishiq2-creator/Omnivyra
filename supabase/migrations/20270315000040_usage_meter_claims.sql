-- ============================================================================
-- usage_meter_claims: one claim per CANONICAL request against the EXISTING
-- monthly plan meter (version 20270315000040)
-- prepared 2026-11-29 (Runtime Control Tower, Agent C) · NOT APPLIED ANYWHERE
-- ============================================================================
--
-- WHY. Plan enforcement for new automation work (community-AI executor, the
-- extension hand-out, the Control Tower) was a read-then-act check that
-- answered "allowed" whenever a read failed, and the meter
-- (usage_meter_monthly via increment_usage_meter) has no idempotency: a retried
-- call adds again, and an extension-executed write was never metered at all.
-- Contract: docs/automation-control-plane/contracts/ENTITLEMENT.md.
--
-- WHAT THIS IS / IS NOT. A STATE register keyed by the canonical request
-- (`community_ai_action:<uuid>`). It holds NO amounts, NO credits, NO cost:
-- one row = one unit of automation_executions, in one of four states:
--   reserved  counts against the limit (work may still start or is under way)
--   held      outcome unknown (lost response): counts, NOT metered
--   consumed  metered: increment_usage_meter(+1) ran exactly once, in the same
--             transaction as the transition. Final.
--   released  proven not done: counts for nothing
-- usage_meter_monthly stays the ONLY counter; usage_events the only usage
-- ledger; the credit ledger (credit_transactions) is not touched.
--
-- WHAT CHANGES
--   1. public.usage_meter_claims (+ open-claims index). RLS ENABLED, no policy.
--   2. public.usage_claim_reserve(org, resource, request_key, units, allowed_until)
--      -> exactly one row (decision, claim_state, newly_reserved, used,
--      outstanding, period_year, period_month). units 0 = check only (records
--      nothing; QA m-2: it is allowed only while one more unit would still fit -
--      used + outstanding + 1 <= allowed_until, i.e. refused once used +
--      outstanding >= the allowance: an EXHAUSTED quota refuses new work even
--      when the work itself is not metered). The org's current-month meter row is locked FOR UPDATE first,
--      which serialises every reserve/settle of that org-month: concurrent
--      requests cannot exceed allowed_until (NULL = unlimited).
--   3. public.usage_claim_settle(org, resource, request_key, outcome)
--      outcome consume | release | hold_unknown -> exactly one row (status
--      settled|already|none, transitioned, claim_state, prior_state,
--      period_year, period_month). consume increments the EXISTING
--      increment_usage_meter for the claim's own period, once. A consume of a
--      RELEASED claim (the work was called "not done", then reported done)
--      still meters - the work happened - and prior_state = 'released' lets the
--      caller raise an operator-visible anomaly (review F40-3).
--   4. Grants: table and both functions REVOKE ALL FROM PUBLIC, anon,
--      authenticated, service_role; then service_role gets SELECT on the table
--      (the settlement sweep reads open claims) and EXECUTE on the functions.
--      Writes happen only inside the two SECURITY DEFINER functions.
--   5. lock_timeout / statement_timeout for the DDL; each function carries its
--      own lock_timeout so a stuck lock is an error (the caller answers
--      'unavailable', fail-closed) rather than a hang.
--   6. Postconditions (count-only messages), ACLs proven both ways.
--
-- DEPLOY ORDER. Apply BEFORE the code that calls these functions ships: until
-- then decideEntitlement answers 'unavailable' and new quota-controlled work
-- is refused (fail-closed by contract). The settlement sweep is inert until
-- applied (its read fails and it does nothing).
-- Rollback: rollbacks/usage_meter_claims_rollback.sql.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $preflight$
BEGIN
  IF to_regclass('public.usage_meter_monthly') IS NULL THEN
    RAISE EXCEPTION 'UMC preflight: public.usage_meter_monthly is missing';
  END IF;
  IF to_regprocedure('public.increment_usage_meter(uuid,integer,integer,bigint,bigint,bigint,bigint,bigint,numeric)') IS NULL THEN
    RAISE EXCEPTION 'UMC preflight: public.increment_usage_meter(uuid,integer,integer,bigint,bigint,bigint,bigint,bigint,numeric) is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.usage_meter_monthly'::regclass AND contype = 'u'
                    AND conname = 'usage_meter_monthly_organization_id_year_month_key') THEN
    RAISE EXCEPTION 'UMC preflight: usage_meter_monthly UNIQUE (organization_id, year, month) is missing - refusing to build on an unknown shape';
  END IF;
END
$preflight$;

CREATE TABLE IF NOT EXISTS public.usage_meter_claims (
  id              uuid        NOT NULL DEFAULT gen_random_uuid() CONSTRAINT usage_meter_claims_pkey PRIMARY KEY,
  organization_id uuid        NOT NULL,
  resource_key    text        NOT NULL CONSTRAINT usage_meter_claims_resource_check CHECK (resource_key = 'automation_executions'),
  request_key     text        NOT NULL CONSTRAINT usage_meter_claims_request_key_check
                    CHECK (request_key ~ '^(community_ai_action|salesnav_run):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  state           text        NOT NULL CONSTRAINT usage_meter_claims_state_check CHECK (state IN ('reserved', 'held', 'consumed', 'released')),
  period_year     integer     NOT NULL CONSTRAINT usage_meter_claims_year_check CHECK (period_year BETWEEN 2000 AND 9999),
  period_month    integer     NOT NULL CONSTRAINT usage_meter_claims_month_check CHECK (period_month BETWEEN 1 AND 12),
  reserved_at     timestamptz NOT NULL DEFAULT now(),
  settled_at      timestamptz,
  consumed_at     timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT usage_meter_claims_request_unique UNIQUE (organization_id, resource_key, request_key),
  CONSTRAINT usage_meter_claims_consumed_stamp CHECK ((state = 'consumed') = (consumed_at IS NOT NULL))
);

-- the outstanding count (reserved + held) of one org-month, and the settlement sweep's scan
CREATE INDEX IF NOT EXISTS idx_usage_meter_claims_open
  ON public.usage_meter_claims USING btree (organization_id, resource_key, period_year, period_month)
  WHERE state IN ('reserved', 'held');
CREATE INDEX IF NOT EXISTS idx_usage_meter_claims_open_age
  ON public.usage_meter_claims USING btree (reserved_at)
  WHERE state IN ('reserved', 'held');

ALTER TABLE public.usage_meter_claims ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE public.usage_meter_claims IS
  'ENTITLEMENT.md claim register: one row per canonical request key (community_ai_action:<uuid>) against usage_meter_monthly.automation_executions. STATE ONLY (reserved|held|consumed|released), no amounts. Written only by usage_claim_reserve / usage_claim_settle (SECURITY DEFINER). Not a ledger: usage_meter_monthly is the counter, usage_events the usage ledger.';

-- ----------------------------------------------------------------------------
-- reserve
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.usage_claim_reserve(
  p_organization_id uuid,
  p_resource_key    text,
  p_request_key     text,
  p_units           integer,
  p_allowed_until   numeric
) RETURNS TABLE (
  decision       text,
  claim_state    text,
  newly_reserved boolean,
  used           bigint,
  outstanding    bigint,
  period_year    integer,
  period_month   integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '3s'
AS $fn$
DECLARE
  v_now   timestamp := (now() AT TIME ZONE 'UTC');
  v_year  integer := extract(year FROM v_now)::integer;
  v_month integer := extract(month FROM v_now)::integer;
  v_used  bigint;
  v_out   bigint;
  v_state text;
BEGIN
  IF p_organization_id IS NULL OR p_resource_key IS DISTINCT FROM 'automation_executions'
     OR p_request_key IS NULL
     OR p_request_key !~ '^(community_ai_action|salesnav_run):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR p_units IS NULL OR p_units NOT IN (0, 1)
     OR (p_allowed_until IS NOT NULL AND p_allowed_until < 0) THEN
    RAISE EXCEPTION 'usage_claim_reserve: invalid arguments' USING ERRCODE = '22023';
  END IF;

  -- serialise this org-month: every reserve and settle takes this row lock FIRST
  INSERT INTO public.usage_meter_monthly AS m (organization_id, year, month)
  VALUES (p_organization_id, v_year, v_month)
  ON CONFLICT (organization_id, year, month) DO NOTHING;
  SELECT m.automation_executions INTO v_used
    FROM public.usage_meter_monthly m
   WHERE m.organization_id = p_organization_id AND m.year = v_year AND m.month = v_month
   FOR UPDATE;

  SELECT count(*) INTO v_out
    FROM public.usage_meter_claims c
   WHERE c.organization_id = p_organization_id AND c.resource_key = p_resource_key
     AND c.period_year = v_year AND c.period_month = v_month
     AND c.state IN ('reserved', 'held');

  IF p_units = 0 THEN
    -- check only: nothing is recorded, nothing is metered. QA m-2: the SAME capacity test as a units-1 reserve
    -- (would one more unit fit?) - at used + outstanding = allowance the quota is exhausted and new work is refused
    -- (with an integer allowance this is exactly "refuse when used + outstanding >= allowance")
    RETURN QUERY SELECT
      CASE WHEN p_allowed_until IS NULL OR (v_used + v_out + 1) <= p_allowed_until THEN 'allowed' ELSE 'quota_exceeded' END,
      NULL::text, false, v_used, v_out, v_year, v_month;
    RETURN;
  END IF;

  SELECT c.state INTO v_state
    FROM public.usage_meter_claims c
   WHERE c.organization_id = p_organization_id AND c.resource_key = p_resource_key AND c.request_key = p_request_key
   FOR UPDATE;

  -- the same canonical request again: never a second reservation, never a second charge
  IF v_state IN ('reserved', 'held', 'consumed') THEN
    RETURN QUERY SELECT 'allowed'::text, v_state, false, v_used, v_out, v_year, v_month;
    RETURN;
  END IF;

  IF p_allowed_until IS NOT NULL AND (v_used + v_out + 1) > p_allowed_until THEN
    RETURN QUERY SELECT 'quota_exceeded'::text, v_state, false, v_used, v_out, v_year, v_month;
    RETURN;
  END IF;

  IF v_state = 'released' THEN
    -- a proven-unsent request started again: it is reserved in THIS period
    UPDATE public.usage_meter_claims c
       SET state = 'reserved', period_year = v_year, period_month = v_month,
           reserved_at = now(), settled_at = NULL, updated_at = now()
     WHERE c.organization_id = p_organization_id AND c.resource_key = p_resource_key AND c.request_key = p_request_key;
  ELSE
    INSERT INTO public.usage_meter_claims (organization_id, resource_key, request_key, state, period_year, period_month)
    VALUES (p_organization_id, p_resource_key, p_request_key, 'reserved', v_year, v_month);
  END IF;

  RETURN QUERY SELECT 'allowed'::text, 'reserved'::text, true, v_used, v_out + 1, v_year, v_month;
END
$fn$;

-- ----------------------------------------------------------------------------
-- settle
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.usage_claim_settle(
  p_organization_id uuid,
  p_resource_key    text,
  p_request_key     text,
  p_outcome         text
) RETURNS TABLE (
  status        text,
  transitioned  boolean,
  claim_state   text,
  prior_state   text,
  period_year   integer,
  period_month  integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '3s'
AS $fn$
DECLARE
  v_now   timestamp := (now() AT TIME ZONE 'UTC');
  v_year  integer;
  v_month integer;
  v_state text;
  v_y2    integer;
  v_m2    integer;
  v_try   integer := 0;
BEGIN
  IF p_organization_id IS NULL OR p_resource_key IS DISTINCT FROM 'automation_executions'
     OR p_request_key IS NULL
     OR p_request_key !~ '^(community_ai_action|salesnav_run):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR p_outcome IS NULL OR p_outcome NOT IN ('consume', 'release', 'hold_unknown') THEN
    RAISE EXCEPTION 'usage_claim_settle: invalid arguments' USING ERRCODE = '22023';
  END IF;

  -- lock order = reserve's: the claim's period meter row first, then the claim
  LOOP
    v_try := v_try + 1;
    v_year := NULL; v_month := NULL;
    SELECT c.period_year, c.period_month INTO v_year, v_month
      FROM public.usage_meter_claims c
     WHERE c.organization_id = p_organization_id AND c.resource_key = p_resource_key AND c.request_key = p_request_key;
    IF v_year IS NULL THEN
      v_year := extract(year FROM v_now)::integer;
      v_month := extract(month FROM v_now)::integer;
    END IF;
    INSERT INTO public.usage_meter_monthly AS m (organization_id, year, month)
    VALUES (p_organization_id, v_year, v_month)
    ON CONFLICT (organization_id, year, month) DO NOTHING;
    PERFORM 1 FROM public.usage_meter_monthly m
     WHERE m.organization_id = p_organization_id AND m.year = v_year AND m.month = v_month
     FOR UPDATE;

    v_state := NULL; v_y2 := NULL; v_m2 := NULL;
    SELECT c.state, c.period_year, c.period_month INTO v_state, v_y2, v_m2
      FROM public.usage_meter_claims c
     WHERE c.organization_id = p_organization_id AND c.resource_key = p_resource_key AND c.request_key = p_request_key
     FOR UPDATE;
    EXIT WHEN v_state IS NULL OR (v_y2 = v_year AND v_m2 = v_month);
    IF v_try >= 3 THEN
      RAISE EXCEPTION 'usage_claim_settle: the claim period kept moving' USING ERRCODE = '40001';
    END IF;
  END LOOP;

  IF p_outcome = 'consume' THEN
    IF v_state = 'consumed' THEN
      RETURN QUERY SELECT 'already'::text, false, v_state, v_state, v_year, v_month;
      RETURN;
    END IF;
    IF v_state IS NULL THEN
      -- work that was never reserved (dispatched before this register existed, or a lost reserve): metered once
      INSERT INTO public.usage_meter_claims (organization_id, resource_key, request_key, state, period_year, period_month, settled_at, consumed_at)
      VALUES (p_organization_id, p_resource_key, p_request_key, 'consumed', v_year, v_month, now(), now());
    ELSE
      UPDATE public.usage_meter_claims c
         SET state = 'consumed', settled_at = now(), consumed_at = now(), updated_at = now()
       WHERE c.organization_id = p_organization_id AND c.resource_key = p_resource_key AND c.request_key = p_request_key;
    END IF;
    PERFORM public.increment_usage_meter(
      p_organization_id, v_year, v_month,
      0::bigint, 0::bigint, 0::bigint, 0::bigint, 1::bigint, 0::numeric);
    RETURN QUERY SELECT 'settled'::text, true, 'consumed'::text, v_state, v_year, v_month;
    RETURN;
  END IF;

  IF p_outcome = 'release' THEN
    IF v_state IN ('reserved', 'held') THEN
      UPDATE public.usage_meter_claims c
         SET state = 'released', settled_at = now(), updated_at = now()
       WHERE c.organization_id = p_organization_id AND c.resource_key = p_resource_key AND c.request_key = p_request_key;
      RETURN QUERY SELECT 'settled'::text, true, 'released'::text, v_state, v_year, v_month;
      RETURN;
    END IF;
    -- consumed is final (completed work is never un-charged); nothing to release when absent
    RETURN QUERY SELECT CASE WHEN v_state IS NULL THEN 'none' ELSE 'already' END, false, v_state, v_state, v_year, v_month;
    RETURN;
  END IF;

  -- hold_unknown: may have been done -> keeps counting, not metered until resolved
  IF v_state = 'reserved' THEN
    UPDATE public.usage_meter_claims c
       SET state = 'held', settled_at = now(), updated_at = now()
     WHERE c.organization_id = p_organization_id AND c.resource_key = p_resource_key AND c.request_key = p_request_key;
    RETURN QUERY SELECT 'settled'::text, true, 'held'::text, v_state, v_year, v_month;
    RETURN;
  END IF;
  IF v_state IS NULL THEN
    INSERT INTO public.usage_meter_claims (organization_id, resource_key, request_key, state, period_year, period_month, settled_at)
    VALUES (p_organization_id, p_resource_key, p_request_key, 'held', v_year, v_month, now());
    RETURN QUERY SELECT 'settled'::text, true, 'held'::text, v_state, v_year, v_month;
    RETURN;
  END IF;
  RETURN QUERY SELECT 'already'::text, false, v_state, v_state, v_year, v_month;
END
$fn$;

-- ----------------------------------------------------------------------------
-- grants (Supabase default privileges hand every new table/function to the client roles: revoke first)
-- ----------------------------------------------------------------------------
REVOKE ALL ON TABLE public.usage_meter_claims FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.usage_meter_claims TO service_role;

REVOKE ALL ON FUNCTION public.usage_claim_reserve(uuid, text, text, integer, numeric) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.usage_claim_settle(uuid, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.usage_claim_reserve(uuid, text, text, integer, numeric) TO service_role;
GRANT EXECUTE ON FUNCTION public.usage_claim_settle(uuid, text, text, text) TO service_role;

COMMENT ON FUNCTION public.usage_claim_reserve(uuid, text, text, integer, numeric) IS
  'ENTITLEMENT.md: reserve one unit for a canonical request (idempotent per key) or check only (units 0), under the org-month meter row lock. allowed_until NULL = unlimited. service_role only.';
COMMENT ON FUNCTION public.usage_claim_settle(uuid, text, text, text) IS
  'ENTITLEMENT.md: settle a canonical request (consume|release|hold_unknown) from the work row; consume runs increment_usage_meter(+1) exactly once. service_role only.';

-- ----------------------------------------------------------------------------
-- postconditions
-- ----------------------------------------------------------------------------
DO $verify$
DECLARE
  v_n int;
  r text;
  p text;
  f text;
BEGIN
  IF to_regclass('public.usage_meter_claims') IS NULL THEN
    RAISE EXCEPTION 'UMC postcondition: public.usage_meter_claims is missing';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.usage_meter_claims'::regclass) THEN
    RAISE EXCEPTION 'UMC postcondition: RLS must be enabled on usage_meter_claims';
  END IF;
  SELECT count(*) INTO v_n FROM pg_policies WHERE schemaname = 'public' AND tablename = 'usage_meter_claims';
  IF v_n <> 0 THEN RAISE EXCEPTION 'UMC postcondition: usage_meter_claims must have no policy (found %)', v_n; END IF;

  -- no amount column: the register is state only
  SELECT count(*) INTO v_n FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'usage_meter_claims'
     AND column_name NOT IN ('id', 'organization_id', 'resource_key', 'request_key', 'state', 'period_year', 'period_month',
                             'reserved_at', 'settled_at', 'consumed_at', 'updated_at');
  IF v_n <> 0 THEN RAISE EXCEPTION 'UMC postcondition: usage_meter_claims has % unexpected column(s)', v_n; END IF;

  SELECT count(*) INTO v_n FROM pg_constraint
   WHERE conrelid = 'public.usage_meter_claims'::regclass AND conname = 'usage_meter_claims_request_unique' AND contype = 'u';
  IF v_n <> 1 THEN RAISE EXCEPTION 'UMC postcondition: UNIQUE (organization_id, resource_key, request_key) is missing'; END IF;

  -- table: client roles hold nothing; service_role reads only
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN CONTINUE; END IF;
    FOREACH p IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.usage_meter_claims', p) THEN
        RAISE EXCEPTION 'UMC postcondition: % must not hold % on usage_meter_claims', r, p;
      END IF;
    END LOOP;
    IF r <> 'service_role' AND has_table_privilege(r, 'public.usage_meter_claims', 'SELECT') THEN
      RAISE EXCEPTION 'UMC postcondition: % must not hold SELECT on usage_meter_claims', r;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role')
     AND NOT has_table_privilege('service_role', 'public.usage_meter_claims', 'SELECT') THEN
    RAISE EXCEPTION 'UMC postcondition: service_role must hold SELECT on usage_meter_claims (the settlement sweep)';
  END IF;

  -- review F40-2: MAINTAIN (PostgreSQL 17+) is a table privilege too - nobody but the owner holds it
  IF current_setting('server_version_num')::int >= 170000 THEN
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) AND has_table_privilege(r, 'public.usage_meter_claims', 'MAINTAIN') THEN
        RAISE EXCEPTION 'UMC postcondition: % must not hold MAINTAIN on usage_meter_claims', r;
      END IF;
    END LOOP;
  END IF;

  -- review F40-2: column-level privileges, both ways. Client roles hold none on any column; service_role reads
  -- every column (the sweep) and writes none (writes go through the two functions).
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN CONTINUE; END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
      IF has_any_column_privilege(r, 'public.usage_meter_claims', p) THEN
        RAISE EXCEPTION 'UMC postcondition: % holds a column-level % on usage_meter_claims', r, p;
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    FOREACH p IN ARRAY ARRAY['INSERT', 'UPDATE', 'REFERENCES'] LOOP
      IF has_any_column_privilege('service_role', 'public.usage_meter_claims', p) THEN
        RAISE EXCEPTION 'UMC postcondition: service_role holds a column-level % on usage_meter_claims (writes go through the functions)', p;
      END IF;
    END LOOP;
    SELECT count(*) INTO v_n FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND c.table_name = 'usage_meter_claims'
       AND NOT has_column_privilege('service_role', 'public.usage_meter_claims', c.column_name, 'SELECT');
    IF v_n <> 0 THEN RAISE EXCEPTION 'UMC postcondition: service_role cannot read % column(s) of usage_meter_claims', v_n; END IF;
  END IF;
  -- PUBLIC: no grant at all in the table ACL (grantee 0)
  SELECT count(*) INTO v_n FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
   WHERE c.oid = 'public.usage_meter_claims'::regclass AND a.grantee = 0;
  IF v_n <> 0 THEN RAISE EXCEPTION 'UMC postcondition: PUBLIC holds % privilege(s) on usage_meter_claims', v_n; END IF;

  -- functions: SECURITY DEFINER, pinned search_path + lock_timeout, EXECUTE for service_role only
  FOREACH f IN ARRAY ARRAY['public.usage_claim_reserve(uuid,text,text,integer,numeric)', 'public.usage_claim_settle(uuid,text,text,text)'] LOOP
    IF to_regprocedure(f) IS NULL THEN RAISE EXCEPTION 'UMC postcondition: % is missing', f; END IF;
    IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = to_regprocedure(f)) THEN
      RAISE EXCEPTION 'UMC postcondition: % must be SECURITY DEFINER', f;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure(f)
                    AND proconfig @> ARRAY['search_path=public, pg_temp'] AND proconfig @> ARRAY['lock_timeout=3s']) THEN
      RAISE EXCEPTION 'UMC postcondition: % must pin search_path and lock_timeout', f;
    END IF;
    IF has_function_privilege('public', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'UMC postcondition: PUBLIC must not hold EXECUTE on %', f;
    END IF;
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) AND has_function_privilege(r, f, 'EXECUTE') THEN
        RAISE EXCEPTION 'UMC postcondition: % must not hold EXECUTE on %', r, f;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') AND NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'UMC postcondition: service_role must hold EXECUTE on %', f;
    END IF;
  END LOOP;

  -- QA m-2: the check-only branch refuses an EXHAUSTED quota (the capacity test counts the unit it would need)
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('public.usage_claim_reserve(uuid,text,text,integer,numeric)')
                  AND prosrc LIKE '%IF p_units = 0 THEN%(v_used + v_out + 1) <= p_allowed_until THEN ''allowed''%'
                  AND prosrc NOT LIKE '%(v_used + v_out) <= p_allowed_until%') THEN
    RAISE EXCEPTION 'UMC postcondition: usage_claim_reserve units 0 must refuse when used + outstanding >= allowed_until';
  END IF;

  SELECT count(*) INTO v_n FROM public.usage_meter_claims;
  RAISE NOTICE 'UMC: usage_meter_claims verified (state only, RLS on, no policy, service_role SELECT only, 2 functions service_role EXECUTE only); rows: %', v_n;
END
$verify$;

COMMIT;
