-- ============================================================================
-- 20270316000040  salesnav_company_daily_cap  (reserved by virality-82, scripts/migrations/version-reservations.json)
--                 Section 6.1 of SALESNAV-LIVE-READINESS-CHECKLIST-20261202.md, owner-approved 2026-12-03.
--                 LOCAL implementation: applying it anywhere is a SEPARATE owner approval.
--
-- A COMPANY-WIDE daily ceiling on Sales Navigator lead reads, on top of the per-LinkedIn-member cap of 074.
--  - Before: only the per-member cap (default 150, hard max 200); a company with 3 linked members could read 450/day.
--  - Now: a company ceiling, DEFAULT 300 per UTC day, configurable per company (salesnav_company_daily_cap_setting,
--    written by a platform admin through service_role only), HARD MAX 600 enforced by CHECK.
--  - The STRICTEST applicable limit wins: a page is granted only when BOTH the member's and the company's remaining
--    counts allow it, and both are consumed in the SAME transaction (salesnav_consume_member_company_quota).
--  - Internal ceilings only. They authorise nothing: the tenant flags, the legal stops, TPIG, the binding / ownership
--    checks and every provider restriction (rate limits, retry_after, a LinkedIn warning) are decided elsewhere and
--    take precedence; this function can only LOWER what is read.
--
-- ATOMIC (no read-then-write in Node): under the 074 owner-row FOR SHARE lock, the function locks the company's row
-- for the day, then the member's row for the day (always in that order: company, member - no lock cycle between two
-- calls), checks both remainders and adds p_count to both, or to neither. Two members of one company, or two engines of
-- one member, serialise on the company row, so the ceiling cannot be exceeded by a race. Consume-on-reserve, never
-- refunded (the 074 rule, unchanged).
--
-- Additive only: two new tables and one new function. 074's salesnav_daily_quota and salesnav_consume_daily_quota are
-- APPLIED in production and are NOT changed (the new function writes 074's table with the same CHECKs; 074's grants
-- are unchanged - service_role already holds SELECT, INSERT, UPDATE there).
-- Fail-closed rules at the caller (backend/services/salesNav/store.ts): any error from this function -> granted 0; the
-- function missing (this file not applied) -> granted 0, NEVER a fall-back to the member-only 074 function.
-- No person data: organization id, opaque canonical member id (074), counts.
--
-- ROLLING DEPLOY (G review L-1): the company count is enforced ONLY by salesnav_consume_member_company_quota. Until
-- every web instance and Railway worker runs the code that calls it, an OLD process still calls the member-only 074
-- function salesnav_consume_daily_quota, which consumes the member count and NOT the company count: during that
-- window a company can read past its ceiling (bounded by the member caps, as before this migration), and what the
-- old processes read is not counted against the company for that UTC day. Mitigation (operational, not in this file):
-- apply this file, then deploy off-peak with every Sales Navigator transport paused (or the salesnav_extraction flag
-- off) until the old web and worker instances are gone. REVOKING EXECUTE on the 074 function would close the window
-- but would stop every old process from reading at all; it is deliberately NOT done here.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $preflight$
BEGIN
  IF to_regclass('public.salesnav_company_daily_quota') IS NOT NULL
     OR to_regclass('public.salesnav_company_daily_cap_setting') IS NOT NULL
     OR to_regprocedure('public.salesnav_consume_member_company_quota(uuid, text, date, integer, integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'SNCC preflight: salesnav_company_daily_cap objects already exist - refusing to re-apply';
  END IF;
  IF to_regclass('public.companies') IS NULL THEN
    RAISE EXCEPTION 'SNCC preflight: public.companies is missing';
  END IF;
  IF to_regprocedure('auth.role()') IS NULL THEN
    RAISE EXCEPTION 'SNCC preflight: auth.role() is missing - the house service_role policy cannot be expressed';
  END IF;
  IF to_regclass('public.salesnav_member_owner') IS NULL THEN
    RAISE EXCEPTION 'SNCC preflight: public.salesnav_member_owner (073) is missing';
  END IF;
  IF to_regclass('public.salesnav_daily_quota') IS NULL
     OR to_regprocedure('public.salesnav_consume_daily_quota(uuid, text, date, integer, integer)') IS NULL THEN
    RAISE EXCEPTION 'SNCC preflight: 074 (salesnav_daily_quota + salesnav_consume_daily_quota) is missing';
  END IF;
  -- the member count must be the RE-KEYED 074 shape (per member, no organization_id): the function relies on it
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.salesnav_daily_quota'::regclass AND contype = 'p'
                  AND pg_get_constraintdef(oid) = 'PRIMARY KEY (member_id, usage_day)') THEN
    RAISE EXCEPTION 'SNCC preflight: salesnav_daily_quota is not keyed (member_id, usage_day)';
  END IF;
END
$preflight$;

-- 1. the per-company setting (a platform admin's choice; absent = the default 300)
CREATE TABLE IF NOT EXISTS public.salesnav_company_daily_cap_setting (   -- the preflight already refused existing objects
  organization_id uuid        NOT NULL
    CONSTRAINT salesnav_company_daily_cap_setting_pkey PRIMARY KEY
    CONSTRAINT salesnav_company_daily_cap_setting_org_fk REFERENCES public.companies (id) ON DELETE CASCADE,
  daily_cap       integer     NOT NULL
    CONSTRAINT salesnav_company_daily_cap_setting_bounds CHECK (daily_cap >= 1 AND daily_cap <= 600),
  updated_by      uuid        NULL,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.salesnav_company_daily_cap_setting IS
  'Sales Navigator company-wide daily ceiling per company (1..600; no row = the default 300). Changed by a platform '
  'admin only (service_role). An internal ceiling: it authorises nothing.';

-- 2. the company count per (company, UTC day)
CREATE TABLE IF NOT EXISTS public.salesnav_company_daily_quota (
  organization_id uuid        NOT NULL
    CONSTRAINT salesnav_company_daily_quota_org_fk REFERENCES public.companies (id) ON DELETE CASCADE,
  usage_day       date        NOT NULL,
  consumed        integer     NOT NULL DEFAULT 0
    CONSTRAINT salesnav_company_daily_quota_consumed_bounds CHECK (consumed >= 0 AND consumed <= 600),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT salesnav_company_daily_quota_pkey PRIMARY KEY (organization_id, usage_day)
);
COMMENT ON TABLE public.salesnav_company_daily_quota IS
  'Sales Navigator company-wide daily count per (company, UTC day), shared by every member and engine of the company. '
  'Written ONLY by salesnav_consume_member_company_quota (atomic with the member count, all-or-nothing).';

ALTER TABLE public.salesnav_company_daily_cap_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.salesnav_company_daily_quota ENABLE ROW LEVEL SECURITY;
CREATE POLICY salesnav_company_daily_cap_setting_service_role ON public.salesnav_company_daily_cap_setting
  FOR ALL TO service_role USING (auth.role() = 'service_role') WITH CHECK (auth.role() = 'service_role');
CREATE POLICY salesnav_company_daily_quota_service_role ON public.salesnav_company_daily_quota
  FOR ALL TO service_role USING (auth.role() = 'service_role') WITH CHECK (auth.role() = 'service_role');

-- REVOKE ALL (not a list: PG17 adds MAINTAIN) from every client role AND service_role, then grant only what is used.
REVOKE ALL ON TABLE public.salesnav_company_daily_cap_setting FROM PUBLIC, anon, authenticated, authenticator, service_role;
REVOKE ALL ON TABLE public.salesnav_company_daily_quota FROM PUBLIC, anon, authenticated, authenticator, service_role;
-- the setting: read by the function and status, written (and reset to the default by DELETE) by a platform admin
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.salesnav_company_daily_cap_setting TO service_role;
-- the count: read by status, written by the function only (no DELETE: a deleted row would hand back a full ceiling)
GRANT SELECT, INSERT, UPDATE ON TABLE public.salesnav_company_daily_quota TO service_role;

-- 3. the combined, atomic consume
CREATE FUNCTION public.salesnav_consume_member_company_quota(
  p_organization_id uuid,
  p_member_id       text,
  p_usage_day       date,
  p_count           integer,
  p_cap             integer          -- the MEMBER cap the caller resolved (1..200, 074 rule)
)
RETURNS TABLE (
  granted           integer,         -- p_count or 0 (all-or-nothing)
  consumed          integer,         -- the member's count after the call (074's column meaning)
  remaining         integer,         -- the STRICTEST remaining: least(member_remaining, company_remaining)
  member_remaining  integer,
  company_cap       integer,
  company_consumed  integer,
  company_remaining integer
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_company_cap integer;
  v_cc          integer;
  v_mc          integer;
  v_mr          integer;
  v_cr          integer;
BEGIN
  IF p_organization_id IS NULL OR p_member_id IS NULL OR p_usage_day IS NULL OR p_count IS NULL OR p_cap IS NULL
     OR p_count < 1 OR p_cap < 1 OR p_cap > 200
     OR p_member_id !~ '^ACoAA[A-Za-z0-9_-]{10,80}$' THEN
    RAISE EXCEPTION 'salesnav_consume_member_company_quota: invalid arguments' USING ERRCODE = '22023';
  END IF;

  -- OWNERSHIP under lock (074's rule): a transfer cannot interleave; a non-owner learns nothing and writes nothing.
  PERFORM 1 FROM public.salesnav_member_owner o
   WHERE o.member_id = p_member_id AND o.organization_id = p_organization_id
     FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 0, 0, 0, 0, 0, 0, 0;
    RETURN;
  END IF;

  -- the company ceiling: the setting (CHECK 1..600) or the default 300; never above 600
  SELECT s.daily_cap INTO v_company_cap
    FROM public.salesnav_company_daily_cap_setting s
   WHERE s.organization_id = p_organization_id
     FOR SHARE;
  v_company_cap := least(coalesce(v_company_cap, 300), 600);

  -- LOCK ORDER: company row, then member row. The row exists after the INSERT (or a concurrent one that committed);
  -- FOR UPDATE then waits for any in-flight consume of the same company and reads its committed count.
  INSERT INTO public.salesnav_company_daily_quota (organization_id, usage_day, consumed)
  VALUES (p_organization_id, p_usage_day, 0)
  ON CONFLICT (organization_id, usage_day) DO NOTHING;
  SELECT q.consumed INTO v_cc
    FROM public.salesnav_company_daily_quota q
   WHERE q.organization_id = p_organization_id AND q.usage_day = p_usage_day
     FOR UPDATE;

  INSERT INTO public.salesnav_daily_quota (member_id, usage_day, consumed)
  VALUES (p_member_id, p_usage_day, 0)
  ON CONFLICT (member_id, usage_day) DO NOTHING;
  SELECT d.consumed INTO v_mc
    FROM public.salesnav_daily_quota d
   WHERE d.member_id = p_member_id AND d.usage_day = p_usage_day
     FOR UPDATE;

  -- G review L-4: least() IGNORES NULL, so a row that could not be read would silently skip that limit. Both rows
  -- must exist after the INSERTs above; if either read returns nothing, refuse loudly (the caller grants 0).
  IF v_cc IS NULL OR v_mc IS NULL THEN
    RAISE EXCEPTION 'salesnav_consume_member_company_quota: the % count row is missing after insert',
      CASE WHEN v_cc IS NULL THEN 'company' ELSE 'member' END;
  END IF;

  v_mr := greatest(0, p_cap - v_mc);
  v_cr := greatest(0, v_company_cap - v_cc);

  IF p_count > least(v_mr, v_cr) THEN
    -- refused: nothing consumed; report the strictest remaining so the caller can retry ONCE with exactly that
    RETURN QUERY SELECT 0, v_mc, least(v_mr, v_cr), v_mr, v_company_cap, v_cc, v_cr;
    RETURN;
  END IF;

  UPDATE public.salesnav_company_daily_quota q
     SET consumed = q.consumed + p_count, updated_at = now()
   WHERE q.organization_id = p_organization_id AND q.usage_day = p_usage_day;
  UPDATE public.salesnav_daily_quota d
     SET consumed = d.consumed + p_count, updated_at = now()
   WHERE d.member_id = p_member_id AND d.usage_day = p_usage_day;

  RETURN QUERY SELECT p_count, v_mc + p_count, least(v_mr, v_cr) - p_count, v_mr - p_count,
                      v_company_cap, v_cc + p_count, v_cr - p_count;
END
$fn$;

COMMENT ON FUNCTION public.salesnav_consume_member_company_quota(uuid, text, date, integer, integer) IS
  'Atomically consume p_count of BOTH the member daily cap p_cap (1..200, 074) and the company daily ceiling (setting '
  '1..600, default 300) for one UTC day, ALL-OR-NOTHING, only when p_organization_id OWNS the member. The strictest '
  'remaining wins. granted = 0 means nothing was consumed. Internal ceiling only: it authorises nothing.';

REVOKE ALL ON FUNCTION public.salesnav_consume_member_company_quota(uuid, text, date, integer, integer) FROM PUBLIC, anon, authenticated, authenticator, service_role;
GRANT EXECUTE ON FUNCTION public.salesnav_consume_member_company_quota(uuid, text, date, integer, integer) TO service_role;

-- POSTCONDITIONS, both directions (each RAISEs; the trip input is named).
DO $verify$
DECLARE
  t text; r text; p text; v_priv text[]; v_leaked text[]; v_n integer; v_rls boolean; v_force boolean; v_pol_roles text[];
  v_qual text; v_check text; v_cmd text;
  v_fn regprocedure := to_regprocedure('public.salesnav_consume_member_company_quota(uuid, text, date, integer, integer)');
  v_secdef boolean; v_config text[];
BEGIN
  FOREACH t IN ARRAY ARRAY['salesnav_company_daily_cap_setting', 'salesnav_company_daily_quota'] LOOP
    IF to_regclass('public.' || t) IS NULL THEN RAISE EXCEPTION 'SNCC postcondition: % is missing', t; END IF;
    SELECT c.relrowsecurity, c.relforcerowsecurity INTO v_rls, v_force FROM pg_class c WHERE c.oid = ('public.' || t)::regclass;
    IF NOT v_rls THEN RAISE EXCEPTION 'SNCC postcondition: RLS must be enabled on %', t; END IF;
    -- G review I-4: as 074 - enabled, NOT forced (the table owner runs migrations; service_role passes the policy)
    IF v_force THEN RAISE EXCEPTION 'SNCC postcondition: row level security must NOT be FORCED on %', t; END IF;
    SELECT count(*) INTO v_n FROM pg_policies WHERE schemaname = 'public' AND tablename = t;
    IF v_n <> 1 THEN RAISE EXCEPTION 'SNCC postcondition: expected exactly 1 policy on %, found %', t, v_n; END IF;
    SELECT roles::text[] INTO v_pol_roles FROM pg_policies WHERE schemaname = 'public' AND tablename = t;
    IF v_pol_roles IS DISTINCT FROM ARRAY['service_role'] THEN
      RAISE EXCEPTION 'SNCC postcondition: the policy on % must apply to exactly {service_role}, found %', t, v_pol_roles;
    END IF;
    -- G review I-4: the policy is the house service_role policy, FOR ALL, with exactly the auth.role() expressions
    SELECT pol.cmd, pol.qual, pol.with_check INTO v_cmd, v_qual, v_check FROM pg_policies pol
     WHERE pol.schemaname = 'public' AND pol.tablename = t AND pol.policyname = t || '_service_role';
    IF v_cmd IS DISTINCT FROM 'ALL' THEN RAISE EXCEPTION 'SNCC postcondition: policy %_service_role must be FOR ALL, found %', t, v_cmd; END IF;
    IF v_qual IS DISTINCT FROM '(auth.role() = ''service_role''::text)' OR v_check IS DISTINCT FROM '(auth.role() = ''service_role''::text)' THEN
      RAISE EXCEPTION 'SNCC postcondition: policy %_service_role expressions drifted: USING % WITH CHECK %', t, v_qual, v_check;
    END IF;
    -- direction 1: no client role holds anything, table- or column-level, granted or effective
    SELECT array_agg(DISTINCT coalesce(r2.rolname, 'PUBLIC') || ':' || a.privilege_type) INTO v_leaked
      FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a LEFT JOIN pg_roles r2 ON r2.oid = a.grantee
     WHERE c.oid = ('public.' || t)::regclass AND (a.grantee = 0 OR r2.rolname IN ('anon', 'authenticated', 'authenticator'));
    IF v_leaked IS NOT NULL THEN RAISE EXCEPTION 'SNCC postcondition: a client role holds a privilege on %: %', t, v_leaked; END IF;
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r);
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, 'public.' || t, p) THEN RAISE EXCEPTION 'SNCC postcondition: % holds % on %', r, p, t; END IF;
      END LOOP;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
        IF has_any_column_privilege(r, 'public.' || t, p) THEN RAISE EXCEPTION 'SNCC postcondition: % holds column-level % on %', r, p, t; END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  -- direction 2: service_role holds EXACTLY what was granted
  SELECT array_agg(DISTINCT a.privilege_type ORDER BY a.privilege_type) INTO v_priv
    FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r2 ON r2.oid = a.grantee
   WHERE c.oid = 'public.salesnav_company_daily_quota'::regclass AND r2.rolname = 'service_role';
  IF v_priv IS DISTINCT FROM ARRAY['INSERT', 'SELECT', 'UPDATE'] THEN
    RAISE EXCEPTION 'SNCC postcondition: service_role must hold exactly {INSERT,SELECT,UPDATE} on salesnav_company_daily_quota, found %', coalesce(v_priv::text, '{}');
  END IF;
  SELECT array_agg(DISTINCT a.privilege_type ORDER BY a.privilege_type) INTO v_priv
    FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r2 ON r2.oid = a.grantee
   WHERE c.oid = 'public.salesnav_company_daily_cap_setting'::regclass AND r2.rolname = 'service_role';
  IF v_priv IS DISTINCT FROM ARRAY['DELETE', 'INSERT', 'SELECT', 'UPDATE'] THEN
    RAISE EXCEPTION 'SNCC postcondition: service_role must hold exactly {DELETE,INSERT,SELECT,UPDATE} on salesnav_company_daily_cap_setting, found %', coalesce(v_priv::text, '{}');
  END IF;

  -- the ceilings are in the database
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'salesnav_company_daily_cap_setting_bounds'
                  AND conrelid = 'public.salesnav_company_daily_cap_setting'::regclass
                  AND pg_get_constraintdef(oid) = 'CHECK (((daily_cap >= 1) AND (daily_cap <= 600)))') THEN
    RAISE EXCEPTION 'SNCC postcondition: the company setting must be bounded 1..600';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'salesnav_company_daily_quota_consumed_bounds'
                  AND conrelid = 'public.salesnav_company_daily_quota'::regclass
                  AND pg_get_constraintdef(oid) = 'CHECK (((consumed >= 0) AND (consumed <= 600)))') THEN
    RAISE EXCEPTION 'SNCC postcondition: the company count must be bounded 0..600';
  END IF;

  -- the function: INVOKER, exact proconfig, EXECUTE service_role only (proacl, not has_function_privilege)
  IF v_fn IS NULL THEN RAISE EXCEPTION 'SNCC postcondition: salesnav_consume_member_company_quota is missing'; END IF;
  SELECT p2.prosecdef, p2.proconfig INTO v_secdef, v_config FROM pg_proc p2 WHERE p2.oid = v_fn;
  IF v_secdef THEN RAISE EXCEPTION 'SNCC postcondition: the function must be SECURITY INVOKER'; END IF;
  IF v_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp'] THEN
    RAISE EXCEPTION 'SNCC postcondition: proconfig must be exactly {search_path=pg_catalog, public, pg_temp}, found %', coalesce(v_config::text, '{}');
  END IF;
  SELECT array_agg(DISTINCT coalesce(r2.rolname, 'PUBLIC')) INTO v_leaked
    FROM pg_proc p2 CROSS JOIN LATERAL aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a
    LEFT JOIN pg_roles r2 ON r2.oid = a.grantee
   WHERE p2.oid = v_fn AND a.privilege_type = 'EXECUTE'
     AND (a.grantee = 0 OR r2.rolname IN ('anon', 'authenticated', 'authenticator'));
  IF v_leaked IS NOT NULL THEN RAISE EXCEPTION 'SNCC postcondition: EXECUTE must not be held by %', v_leaked; END IF;
  SELECT count(*) INTO v_n
    FROM pg_proc p2 CROSS JOIN LATERAL aclexplode(p2.proacl) a JOIN pg_roles r2 ON r2.oid = a.grantee
   WHERE p2.oid = v_fn AND a.privilege_type = 'EXECUTE' AND r2.rolname = 'service_role';
  IF v_n <> 1 THEN RAISE EXCEPTION 'SNCC postcondition: service_role must hold EXECUTE on the function'; END IF;

  -- 074 untouched: its function still exists with its own signature
  IF to_regprocedure('public.salesnav_consume_daily_quota(uuid, text, date, integer, integer)') IS NULL THEN
    RAISE EXCEPTION 'SNCC postcondition: 074 salesnav_consume_daily_quota must still exist';
  END IF;

  RAISE NOTICE 'SNCC: salesnav_company_daily_cap verified - 2 tables RLS on (1 service_role policy each), client roles hold nothing, service_role exact grants, setting 1..600, count 0..600, combined consume INVOKER with EXECUTE service_role only.';
END
$verify$;

COMMIT;
