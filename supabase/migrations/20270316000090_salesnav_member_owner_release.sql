-- ============================================================================
-- 20270316000090  salesnav_member_owner_release  (SN; LOCAL ONLY. Version reserved by the Control Tower 2026-12-08;
--                 pushing and applying need SEPARATE owner approval)
--
-- Two changes on 073's tables, nothing else. No table, column, constraint, index, policy or trigger is created,
-- changed or dropped.
--
--   1. GRANT DELETE ON public.salesnav_member_bindings TO service_role (keeping SELECT, INSERT; still no UPDATE, no
--      TRUNCATE). The code paths: the server-login undo and the Company Admin unlink delete ONE binding row with a
--      conditional DELETE ... WHERE organization_id = $1 AND user_id = $2 AND transport = $3 AND member_id = $4.
--      The table comment is extended with the privilege line (the rollback restores 073's text exactly).
--
--   2. public.salesnav_release_member_owner(p_member text, p_org uuid) RETURNS text
--      Gives a company's claim on a LinkedIn member back (073 owner row) ONLY when no binding of that company names it.
--      Returns exactly one of:
--        released       the owner row (p_member, p_org) was deleted (no binding of p_org named it; nothing cascaded)
--        in_use         a binding of p_org names the member: nothing written
--        other_company  the member is owned by ANOTHER company: nothing written (never deletes another company's row)
--        absent         no owner row for p_member, or a NULL argument: nothing written (NULL -> 'absent', chosen over
--                       raising so the caller has ONE "nothing to release" code; it never touches a row)
--      THE RACE: a binding INSERT's FK check takes FOR KEY SHARE on the owner row; this function takes FOR UPDATE on
--      the same row before it looks at the bindings, and the two lock modes conflict. So
--        - an in-flight binding insert (uncommitted) makes the release WAIT; once it commits, the EXISTS (a new
--          statement snapshot, READ COMMITTED) sees the binding -> 'in_use';
--        - a release that holds the lock makes a later binding insert WAIT; once the release commits the row is gone
--          and the insert fails 23503 (foreign_key_violation): the caller sees the failure, nothing is silently lost.
--      A naive check-then-delete without the row lock lets an insert land between the check and the DELETE, and the
--      073 ON DELETE CASCADE then removes that new binding silently (shown by the replay's failing control).
--      Under REPEATABLE READ / SERIALIZABLE the cascade's RI crosscheck raises 40001 instead (replay-tested).
--      SECURITY INVOKER, called by service_role, which already holds what it uses (073 grants, preflighted):
--        owner SELECT + UPDATE (FOR UPDATE needs UPDATE) + DELETE; bindings SELECT.
--      search_path = '' (every name is schema-qualified; pg_catalog is always searched implicitly), VOLATILE.
--
-- NOTE (080 interplay, not changed here): the RPC checks 073 bindings only. If a table ever references the owner row
-- ON DELETE CASCADE (an earlier 20270316000080 draft's salesnav_account_usage_grants did), a 'released' deletes those
-- rows too (the RI cascade runs as the table owner, not as service_role). The 080 draft read by the replay is recorded
-- with its sha256 in replay.log, with what a release did to its usage grants.
--
-- FUNCTION DEFAULT PRIVILEGES (pg_default_acl, defaclobjtype 'f'): the hosted project grants EXECUTE on every new
-- function in public to anon / authenticated / service_role (and PG grants PUBLIC EXECUTE by default). They are
-- neutralised by the REVOKE ALL ... FROM PUBLIC, anon, authenticated, authenticator, service_role right after the
-- CREATE, then GRANT EXECUTE TO service_role only. A default naming ANY OTHER grantee is not revoked by name: the
-- proacl postcondition below (exactly owner + service_role=X) then RAISES and the whole apply rolls back (fail closed).
-- The preflight lists the applicable pg_default_acl rows as a NOTICE for the apply record.
--
-- PRODUCTION PRE-IMAGE (CT catalog read 2026-12-08), required EXACTLY by the preflight:
--   salesnav_member_bindings relacl {postgres=arwdDxtm/postgres,service_role=ar/postgres}
--   salesnav_member_owner    relacl {postgres=arwdDxtm/postgres,service_role=arwd/postgres}
--   RLS on, not forced; anon / authenticated / PUBLIC hold nothing on either table; FKs as in 073.
-- Re-apply: REFUSED by the preflight (as 080): the function already existing, or service_role already holding DELETE
-- on bindings, means 090 is (partly) applied.
-- Postconditions RAISE on any mismatch, both directions, incl. (G N-4) the body's FOR UPDATE row lock and the md5 of
-- the whole body. Rollback: rollbacks/salesnav_member_owner_release_rollback.sql
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- PREFLIGHT ---------------------------------------------------------------------------------------------------------
DO $preflight$
DECLARE
  r text; t text; v_owner text; v_acl text; v_n integer; v_defacl text;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);   -- deparsed texts qualify what is not on the path

  -- not applied yet (as 080: a re-apply is refused, never repeated)
  IF to_regprocedure('public.salesnav_release_member_owner(text, uuid)') IS NOT NULL THEN
    RAISE EXCEPTION 'SNOWN preflight: public.salesnav_release_member_owner(text, uuid) already exists - refusing to re-apply 20270316000090';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'public' AND p.proname = 'salesnav_release_member_owner') THEN
    RAISE EXCEPTION 'SNOWN preflight: a function public.salesnav_release_member_owner with a different signature exists - refusing 20270316000090';
  END IF;

  -- 073 prerequisites: both tables, the keys and the cascade FK the race reasoning relies on
  IF to_regclass('public.salesnav_member_owner') IS NULL OR to_regclass('public.salesnav_member_bindings') IS NULL THEN
    RAISE EXCEPTION 'SNOWN preflight: 20270217000073 (salesnav_member_owner / salesnav_member_bindings) is not applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_member_owner'::regclass
                  AND c.contype = 'p' AND pg_get_constraintdef(c.oid) = 'PRIMARY KEY (member_id)')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_member_owner'::regclass
                  AND c.contype = 'u' AND c.conname = 'salesnav_member_owner_member_org_key'
                  AND pg_get_constraintdef(c.oid) = 'UNIQUE (member_id, organization_id)')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_member_bindings'::regclass
                  AND c.contype = 'p' AND pg_get_constraintdef(c.oid) = 'PRIMARY KEY (organization_id, user_id, transport)') THEN
    RAISE EXCEPTION 'SNOWN preflight: 073 keys missing (owner PRIMARY KEY (member_id) + UNIQUE salesnav_member_owner_member_org_key (member_id, organization_id); bindings PRIMARY KEY (organization_id, user_id, transport))';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.salesnav_member_bindings'::regclass
                  AND c.contype = 'f' AND c.conname = 'salesnav_member_bindings_owner_fk'
                  AND c.confrelid = 'public.salesnav_member_owner'::regclass AND c.confdeltype = 'c' AND c.convalidated
                  AND pg_get_constraintdef(c.oid) = 'FOREIGN KEY (member_id, organization_id) REFERENCES public.salesnav_member_owner(member_id, organization_id) ON DELETE CASCADE') THEN
    RAISE EXCEPTION 'SNOWN preflight: 073 FK salesnav_member_bindings_owner_fk (member_id, organization_id) -> salesnav_member_owner ON DELETE CASCADE is missing or different';
  END IF;
  IF (SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod), ',' ORDER BY a.attname)
        FROM pg_attribute a WHERE a.attrelid = 'public.salesnav_member_owner'::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND a.attname IN ('member_id', 'organization_id')) IS DISTINCT FROM 'member_id:text,organization_id:uuid'
     OR (SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod), ',' ORDER BY a.attname)
        FROM pg_attribute a WHERE a.attrelid = 'public.salesnav_member_bindings'::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND a.attname IN ('organization_id', 'user_id', 'transport', 'member_id'))
        IS DISTINCT FROM 'member_id:text,organization_id:uuid,transport:text,user_id:uuid' THEN
    RAISE EXCEPTION 'SNOWN preflight: 073 owner / bindings columns are not as expected';
  END IF;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'authenticator', 'service_role'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      RAISE EXCEPTION 'SNOWN preflight: role % is missing', r;
    END IF;
  END LOOP;

  -- the PRE-IMAGE, exactly (the rollback restores this text)
  IF has_table_privilege('service_role', 'public.salesnav_member_bindings', 'DELETE') THEN
    RAISE EXCEPTION 'SNOWN preflight: service_role already holds DELETE on public.salesnav_member_bindings - 20270316000090 looks (partly) applied - refusing to re-apply';
  END IF;
  SELECT o.rolname, c.relacl::text INTO v_owner, v_acl
    FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner WHERE c.oid = 'public.salesnav_member_bindings'::regclass;
  IF v_acl IS DISTINCT FROM '{' || v_owner || '=arwdDxtm/' || v_owner || ',service_role=ar/' || v_owner || '}' THEN
    RAISE EXCEPTION 'SNOWN preflight: salesnav_member_bindings relacl is %, expected the pre-image {%=arwdDxtm/%,service_role=ar/%}', v_acl, v_owner, v_owner, v_owner;
  END IF;
  SELECT o.rolname, c.relacl::text INTO v_owner, v_acl
    FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner WHERE c.oid = 'public.salesnav_member_owner'::regclass;
  IF v_acl IS DISTINCT FROM '{' || v_owner || '=arwdDxtm/' || v_owner || ',service_role=arwd/' || v_owner || '}' THEN
    RAISE EXCEPTION 'SNOWN preflight: salesnav_member_owner relacl is %, expected the pre-image {%=arwdDxtm/%,service_role=arwd/%}', v_acl, v_owner, v_owner, v_owner;
  END IF;
  PERFORM set_config('snown.owner_relacl', v_acl, true);   -- compared after the change: the owner table is untouched
  FOREACH t IN ARRAY ARRAY['public.salesnav_member_owner', 'public.salesnav_member_bindings'] LOOP
    IF NOT (SELECT c.relrowsecurity AND NOT c.relforcerowsecurity FROM pg_class c WHERE c.oid = t::regclass) THEN
      RAISE EXCEPTION 'SNOWN preflight: % row level security is not (enabled, not forced)', t;
    END IF;
  END LOOP;
  IF (SELECT d.description FROM pg_description d
       WHERE d.objoid = 'public.salesnav_member_bindings'::regclass AND d.classoid = 'pg_class'::regclass AND d.objsubid = 0)
     IS DISTINCT FROM 'Sales Navigator: which canonical LinkedIn member each user of a company uses per transport (one per user + '
                      'transport). Can only name a member the same company owns (FK to salesnav_member_owner). Opaque id only, no name.' THEN
    RAISE EXCEPTION 'SNOWN preflight: the salesnav_member_bindings table comment is not 073''s text (the rollback restores 073''s text)';
  END IF;

  -- pre counts the postconditions compare against (no trigger / policy is added by 090)
  SELECT count(*) INTO v_n FROM pg_trigger g
   WHERE g.tgrelid IN ('public.salesnav_member_owner'::regclass, 'public.salesnav_member_bindings'::regclass) AND NOT g.tgisinternal;
  PERFORM set_config('snown.user_triggers', v_n::text, true);
  SELECT string_agg(pl.polname || ':' || pl.polcmd::text || ':' || pl.polroles::regrole[]::text, ',' ORDER BY pl.polname) INTO v_acl
    FROM pg_policy pl WHERE pl.polrelid IN ('public.salesnav_member_owner'::regclass, 'public.salesnav_member_bindings'::regclass);
  PERFORM set_config('snown.policies', coalesce(v_acl, ''), true);

  -- for the apply record: the function default privileges that apply to a function created here
  SELECT string_agg(coalesce(n.nspname, '(all schemas)') || ':' || d.defaclacl::text, ' ; ') INTO v_defacl
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
   WHERE d.defaclobjtype = 'f' AND d.defaclrole = current_user::regrole AND (d.defaclnamespace = 0 OR n.nspname = 'public');
  RAISE NOTICE 'SNOWN preflight: function default privileges for % (neutralised by the REVOKE ALL below): %', current_user, coalesce(v_defacl, 'none');
END
$preflight$;

-- 1. bindings: + DELETE for service_role (one-row conditional unlink) -----------------------------------------------
GRANT DELETE ON TABLE public.salesnav_member_bindings TO service_role;
COMMENT ON TABLE public.salesnav_member_bindings IS
  'Sales Navigator: which canonical LinkedIn member each user of a company uses per transport (one per user + '
  'transport). Can only name a member the same company owns (FK to salesnav_member_owner). Opaque id only, no name. '
  'Privileges (20270316000090): service_role SELECT, INSERT, DELETE - DELETE only for the one-row conditional unlink '
  '(organization_id, user_id, transport, member_id) by the server-login undo and the Company Admin unlink; no UPDATE.';

-- 2. the release RPC ------------------------------------------------------------------------------------------------
CREATE FUNCTION public.salesnav_release_member_owner(p_member text, p_org uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $fn$
DECLARE
  v_org uuid;
BEGIN
  IF p_member IS NULL OR p_org IS NULL THEN
    RETURN 'absent';
  END IF;
  -- the row lock: waits for an in-flight binding insert (its FK check holds FOR KEY SHARE on this row) and makes a
  -- later binding insert wait for us
  SELECT o.organization_id INTO v_org
    FROM public.salesnav_member_owner o
   WHERE o.member_id = p_member
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'absent';
  END IF;
  IF v_org <> p_org THEN
    RETURN 'other_company';
  END IF;
  IF EXISTS (SELECT 1 FROM public.salesnav_member_bindings b
              WHERE b.member_id = p_member AND b.organization_id = p_org) THEN
    RETURN 'in_use';
  END IF;
  DELETE FROM public.salesnav_member_owner o
   WHERE o.member_id = p_member AND o.organization_id = p_org;
  RETURN 'released';
END
$fn$;

REVOKE ALL ON FUNCTION public.salesnav_release_member_owner(text, uuid)
  FROM PUBLIC, anon, authenticated, authenticator, service_role;
GRANT EXECUTE ON FUNCTION public.salesnav_release_member_owner(text, uuid) TO service_role;

COMMENT ON FUNCTION public.salesnav_release_member_owner(text, uuid) IS
  'Sales Navigator (20270316000090): give a company''s claim on a LinkedIn member back. released | in_use | '
  'other_company | absent. Takes FOR UPDATE on the owner row BEFORE checking the bindings: a binding insert holds '
  'FOR KEY SHARE on that row through its FK check, so an in-flight insert makes the release wait (then in_use), and a '
  'held release makes a later insert wait and fail 23503 - never a silent ON DELETE CASCADE of a new binding. Never '
  'deletes another company''s row. service_role only.';

-- POSTCONDITIONS (each RAISEs, naming the input; both directions) ---------------------------------------------------
DO $verify$
DECLARE
  t text; r text; p text; v_owner text; v_got text; v_extra text; v_missing text; v_privs text[]; v_fn oid; v_n integer;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);
  v_privs := ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
  IF current_setting('server_version_num')::int >= 170000 THEN
    v_privs := array_append(v_privs, 'MAINTAIN');
  END IF;

  -- 1. bindings: service_role EXACTLY SELECT, INSERT, DELETE (no UPDATE / TRUNCATE / grant option), as a set ...
  WITH acl AS (
    SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS grantee, a.privilege_type, a.is_grantable
      FROM pg_class c, aclexplode(c.relacl) a
     WHERE c.oid = 'public.salesnav_member_bindings'::regclass AND a.grantee <> c.relowner
  ), want(grantee, privilege_type, is_grantable) AS (
    VALUES ('service_role', 'SELECT', false), ('service_role', 'INSERT', false), ('service_role', 'DELETE', false)
  )
  SELECT (SELECT string_agg(grantee || ':' || privilege_type || ':' || is_grantable::text, ', ') FROM (SELECT * FROM acl EXCEPT SELECT * FROM want) x),
         (SELECT string_agg(grantee || ':' || privilege_type || ':' || is_grantable::text, ', ') FROM (SELECT * FROM want EXCEPT SELECT * FROM acl) y)
    INTO v_extra, v_missing;
  IF v_extra IS NOT NULL THEN RAISE EXCEPTION 'SNOWN postcondition: unexpected grants on public.salesnav_member_bindings: %', v_extra; END IF;
  IF v_missing IS NOT NULL THEN RAISE EXCEPTION 'SNOWN postcondition: missing grants on public.salesnav_member_bindings: %', v_missing; END IF;
  -- ... and as exact text (owner entry unchanged)
  SELECT o.rolname, c.relacl::text INTO v_owner, v_got
    FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner WHERE c.oid = 'public.salesnav_member_bindings'::regclass;
  IF v_got IS DISTINCT FROM '{' || v_owner || '=arwdDxtm/' || v_owner || ',service_role=ard/' || v_owner || '}' THEN
    RAISE EXCEPTION 'SNOWN postcondition: salesnav_member_bindings relacl is %, expected {%=arwdDxtm/%,service_role=ard/%}', v_got, v_owner, v_owner, v_owner;
  END IF;
  FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'DELETE'] LOOP
    IF NOT has_table_privilege('service_role', 'public.salesnav_member_bindings', p) THEN
      RAISE EXCEPTION 'SNOWN postcondition: service_role lacks % on public.salesnav_member_bindings', p;
    END IF;
  END LOOP;
  FOREACH p IN ARRAY v_privs LOOP
    CONTINUE WHEN p IN ('SELECT', 'INSERT', 'DELETE');
    IF has_table_privilege('service_role', 'public.salesnav_member_bindings', p) THEN
      RAISE EXCEPTION 'SNOWN postcondition: service_role has % on public.salesnav_member_bindings (only SELECT, INSERT, DELETE)', p;
    END IF;
  END LOOP;

  -- 2. owner table: relacl UNCHANGED from the pre-image captured by the preflight (service_role exactly arwd)
  SELECT c.relacl::text INTO v_got FROM pg_class c WHERE c.oid = 'public.salesnav_member_owner'::regclass;
  IF v_got IS DISTINCT FROM current_setting('snown.owner_relacl', true) THEN
    RAISE EXCEPTION 'SNOWN postcondition: salesnav_member_owner relacl changed: % (pre-image %)', v_got, current_setting('snown.owner_relacl', true);
  END IF;

  -- 3. both tables: PUBLIC / anon / authenticated / authenticator hold NOTHING (table or column level); RLS unchanged
  FOREACH t IN ARRAY ARRAY['public.salesnav_member_owner', 'public.salesnav_member_bindings'] LOOP
    FOREACH r IN ARRAY ARRAY['public', 'anon', 'authenticated', 'authenticator'] LOOP
      FOREACH p IN ARRAY v_privs LOOP
        IF has_table_privilege(r, t, p) THEN
          RAISE EXCEPTION 'SNOWN postcondition: % has % on %', r, p, t;
        END IF;
      END LOOP;
      FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
        IF has_any_column_privilege(r, t, p) THEN
          RAISE EXCEPTION 'SNOWN postcondition: % has column-level % on %', r, p, t;
        END IF;
      END LOOP;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = t::regclass AND a.attnum > 0 AND NOT a.attisdropped
                AND a.attacl IS NOT NULL) THEN
      RAISE EXCEPTION 'SNOWN postcondition: % has a column-level grant', t;
    END IF;
    IF NOT (SELECT c.relrowsecurity AND NOT c.relforcerowsecurity FROM pg_class c WHERE c.oid = t::regclass) THEN
      RAISE EXCEPTION 'SNOWN postcondition: % row level security is not (enabled, not forced)', t;
    END IF;
  END LOOP;

  -- 4. no trigger and no policy added or changed
  SELECT count(*) INTO v_n FROM pg_trigger g
   WHERE g.tgrelid IN ('public.salesnav_member_owner'::regclass, 'public.salesnav_member_bindings'::regclass) AND NOT g.tgisinternal;
  IF v_n::text IS DISTINCT FROM current_setting('snown.user_triggers', true) THEN
    RAISE EXCEPTION 'SNOWN postcondition: user triggers on the 073 tables changed: % (before %)', v_n, current_setting('snown.user_triggers', true);
  END IF;
  SELECT coalesce(string_agg(pl.polname || ':' || pl.polcmd::text || ':' || pl.polroles::regrole[]::text, ',' ORDER BY pl.polname), '') INTO v_got
    FROM pg_policy pl WHERE pl.polrelid IN ('public.salesnav_member_owner'::regclass, 'public.salesnav_member_bindings'::regclass);
  IF v_got IS DISTINCT FROM current_setting('snown.policies', true) THEN
    RAISE EXCEPTION 'SNOWN postcondition: policies on the 073 tables changed: % (before %)', v_got, current_setting('snown.policies', true);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_trigger g JOIN pg_proc fp ON fp.oid = g.tgfoid JOIN pg_namespace n ON n.oid = fp.pronamespace
              WHERE n.nspname = 'public' AND fp.proname = 'salesnav_release_member_owner') THEN
    RAISE EXCEPTION 'SNOWN postcondition: salesnav_release_member_owner is used by a trigger';
  END IF;

  -- 5. the table comment carries the privilege line
  IF (SELECT d.description FROM pg_description d
       WHERE d.objoid = 'public.salesnav_member_bindings'::regclass AND d.classoid = 'pg_class'::regclass AND d.objsubid = 0)
     NOT LIKE '%Privileges (20270316000090): service_role SELECT, INSERT, DELETE%' THEN
    RAISE EXCEPTION 'SNOWN postcondition: the salesnav_member_bindings comment does not carry the 20270316000090 privilege line';
  END IF;

  -- 6. the function: exactly one of that name; (text, uuid) -> text; VOLATILE; INVOKER; search_path ''; plpgsql
  IF (SELECT count(*) FROM pg_proc p2 JOIN pg_namespace n ON n.oid = p2.pronamespace
       WHERE n.nspname = 'public' AND p2.proname = 'salesnav_release_member_owner') <> 1 THEN
    RAISE EXCEPTION 'SNOWN postcondition: expected exactly one public.salesnav_release_member_owner';
  END IF;
  v_fn := to_regprocedure('public.salesnav_release_member_owner(text, uuid)');
  IF v_fn IS NULL THEN
    RAISE EXCEPTION 'SNOWN postcondition: public.salesnav_release_member_owner(text, uuid) is missing';
  END IF;
  IF (SELECT p2.prosecdef FROM pg_proc p2 WHERE p2.oid = v_fn) THEN
    RAISE EXCEPTION 'SNOWN postcondition: salesnav_release_member_owner must be SECURITY INVOKER (prosecdef = false)';
  END IF;
  IF (SELECT p2.proconfig FROM pg_proc p2 WHERE p2.oid = v_fn) IS DISTINCT FROM ARRAY['search_path=""'] THEN
    RAISE EXCEPTION 'SNOWN postcondition: salesnav_release_member_owner proconfig is % (expected search_path="")',
      coalesce((SELECT p2.proconfig::text FROM pg_proc p2 WHERE p2.oid = v_fn), 'NULL');
  END IF;
  -- the row lock IS the race fix (N-4): the body must take FOR UPDATE, and the body must be exactly the reviewed one
  -- (md5 of prosrc = the text between the $fn$ markers of this LF file; a CRLF or edited copy fails closed here)
  IF NOT coalesce((SELECT p2.prosrc ~* 'for\s+update' FROM pg_proc p2 WHERE p2.oid = v_fn), false) THEN
    RAISE EXCEPTION 'SNOWN postcondition: salesnav_release_member_owner body has no FOR UPDATE row lock (prosrc !~* for\s+update)';
  END IF;
  IF (SELECT md5(p2.prosrc) FROM pg_proc p2 WHERE p2.oid = v_fn) IS DISTINCT FROM 'f647cfe9d9f91884cdf9e7b28dd5259f' THEN
    RAISE EXCEPTION 'SNOWN postcondition: salesnav_release_member_owner md5(prosrc) is %, expected f647cfe9d9f91884cdf9e7b28dd5259f (the reviewed LF body)',
      (SELECT md5(p2.prosrc) FROM pg_proc p2 WHERE p2.oid = v_fn);
  END IF;
  IF (SELECT p2.prorettype <> 'text'::regtype OR p2.provolatile <> 'v' OR p2.proretset
             OR p2.prolang <> (SELECT l.oid FROM pg_language l WHERE l.lanname = 'plpgsql') FROM pg_proc p2 WHERE p2.oid = v_fn) THEN
    RAISE EXCEPTION 'SNOWN postcondition: salesnav_release_member_owner must be plpgsql, return one text and be VOLATILE';
  END IF;
  WITH acl AS (
    SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS grantee, a.privilege_type, a.is_grantable
      FROM pg_proc p2, aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a
     WHERE p2.oid = v_fn AND a.grantee <> p2.proowner
  ), want(grantee, privilege_type, is_grantable) AS (
    VALUES ('service_role', 'EXECUTE', false)
  )
  SELECT (SELECT string_agg(grantee || ':' || privilege_type || ':' || is_grantable::text, ', ') FROM (SELECT * FROM acl EXCEPT SELECT * FROM want) x),
         (SELECT string_agg(grantee || ':' || privilege_type || ':' || is_grantable::text, ', ') FROM (SELECT * FROM want EXCEPT SELECT * FROM acl) y)
    INTO v_extra, v_missing;
  IF v_extra IS NOT NULL THEN RAISE EXCEPTION 'SNOWN postcondition: unexpected EXECUTE grants on salesnav_release_member_owner: %', v_extra; END IF;
  IF v_missing IS NOT NULL THEN RAISE EXCEPTION 'SNOWN postcondition: missing EXECUTE grants on salesnav_release_member_owner: %', v_missing; END IF;
  SELECT o.rolname INTO v_owner FROM pg_proc p2 JOIN pg_roles o ON o.oid = p2.proowner WHERE p2.oid = v_fn;
  IF NOT coalesce((SELECT p2.proacl::text ~ ('^[{](' || v_owner || '=X/' || v_owner || ',)?service_role=X/' || v_owner
                                             || '(,' || v_owner || '=X/' || v_owner || ')?[}]$')
                     FROM pg_proc p2 WHERE p2.oid = v_fn), false) THEN
    RAISE EXCEPTION 'SNOWN postcondition: salesnav_release_member_owner proacl is %',
      (SELECT coalesce(p2.proacl::text, 'NULL (default: PUBLIC EXECUTE)') FROM pg_proc p2 WHERE p2.oid = v_fn);
  END IF;
  FOREACH r IN ARRAY ARRAY['public', 'anon', 'authenticated', 'authenticator'] LOOP
    IF has_function_privilege(r, v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'SNOWN postcondition: % can EXECUTE salesnav_release_member_owner', r;
    END IF;
  END LOOP;
  IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'SNOWN postcondition: service_role cannot EXECUTE salesnav_release_member_owner';
  END IF;
  IF obj_description(v_fn, 'pg_proc') IS NULL THEN
    RAISE EXCEPTION 'SNOWN postcondition: salesnav_release_member_owner has no comment';
  END IF;
END
$verify$;

COMMIT;
