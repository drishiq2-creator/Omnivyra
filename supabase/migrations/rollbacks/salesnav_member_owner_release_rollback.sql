-- Rollback for 20270316000090_salesnav_member_owner_release.sql (local; never applied).
-- Drops public.salesnav_release_member_owner(text, uuid), REVOKEs DELETE on salesnav_member_bindings from service_role,
-- and restores 073's table comment. Fail-closed for the product: with no RPC the owner claim is never released, and
-- without DELETE the unlink / server-login undo fails with 42501 (no binding is removed).
-- BUILT FROM THE PRODUCTION PRE-IMAGE (CT catalog read 2026-12-08), restored EXACTLY and checked below:
--   salesnav_member_bindings relacl {postgres=arwdDxtm/postgres,service_role=ar/postgres}
--   salesnav_member_owner    relacl {postgres=arwdDxtm/postgres,service_role=arwd/postgres}   (090 never changes it)
-- That pre-image is ALSO what 073 declares (GRANT SELECT, INSERT ON bindings; SELECT, INSERT, UPDATE, DELETE ON owner
-- after REVOKE ALL). If a later catalog read of production shows a different pre-image, rebuild the
-- PRE-IMAGE CHECK lines below from that read before running this file.
-- WHAT IT DOES NOT UNDO: binding rows deleted through the DELETE grant, and owner rows deleted by 'released' calls
-- (and, if 080 is applied, the usage grants that cascaded with them). Those are ordinary data changes.
-- ORDER: deploy code that no longer calls the RPC / deletes bindings FIRST.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DO $$
DECLARE v_owner text; v_acl text;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);
  IF to_regclass('public.salesnav_member_bindings') IS NULL OR to_regclass('public.salesnav_member_owner') IS NULL THEN
    RAISE EXCEPTION 'SNOWN rollback: 073 tables missing';
  END IF;
  SELECT o.rolname, c.relacl::text INTO v_owner, v_acl
    FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner WHERE c.oid = 'public.salesnav_member_bindings'::regclass;
  IF to_regprocedure('public.salesnav_release_member_owner(text, uuid)') IS NULL
     OR v_acl IS DISTINCT FROM '{' || v_owner || '=arwdDxtm/' || v_owner || ',service_role=ard/' || v_owner || '}' THEN
    RAISE EXCEPTION 'SNOWN rollback: 090 is not (fully) applied - nothing to roll back (function %, bindings relacl %)',
      CASE WHEN to_regprocedure('public.salesnav_release_member_owner(text, uuid)') IS NULL THEN 'absent' ELSE 'present' END, v_acl;
  END IF;
  SELECT c.relacl::text INTO v_acl FROM pg_class c WHERE c.oid = 'public.salesnav_member_owner'::regclass;
  PERFORM set_config('snown.owner_relacl', v_acl, true);
END $$;

DROP FUNCTION public.salesnav_release_member_owner(text, uuid);
REVOKE DELETE ON TABLE public.salesnav_member_bindings FROM service_role;
COMMENT ON TABLE public.salesnav_member_bindings IS
  'Sales Navigator: which canonical LinkedIn member each user of a company uses per transport (one per user + '
  'transport). Can only name a member the same company owns (FK to salesnav_member_owner). Opaque id only, no name.';

DO $$
DECLARE v_owner text; v_acl text; r text; p text;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);
  IF EXISTS (SELECT 1 FROM pg_proc p2 JOIN pg_namespace n ON n.oid = p2.pronamespace
              WHERE n.nspname = 'public' AND p2.proname = 'salesnav_release_member_owner') THEN
    RAISE EXCEPTION 'SNOWN rollback postcondition: a function public.salesnav_release_member_owner still exists';
  END IF;
  -- PRE-IMAGE CHECK (CT catalog read 2026-12-08 = 073 declared grants): bindings service_role=ar, owner service_role=arwd
  SELECT o.rolname, c.relacl::text INTO v_owner, v_acl
    FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner WHERE c.oid = 'public.salesnav_member_bindings'::regclass;
  IF v_acl IS DISTINCT FROM '{' || v_owner || '=arwdDxtm/' || v_owner || ',service_role=ar/' || v_owner || '}' THEN
    RAISE EXCEPTION 'SNOWN rollback postcondition: salesnav_member_bindings relacl is %, expected the pre-image {%=arwdDxtm/%,service_role=ar/%}', v_acl, v_owner, v_owner, v_owner;
  END IF;
  SELECT o.rolname, c.relacl::text INTO v_owner, v_acl
    FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner WHERE c.oid = 'public.salesnav_member_owner'::regclass;
  IF v_acl IS DISTINCT FROM current_setting('snown.owner_relacl', true)
     OR v_acl IS DISTINCT FROM '{' || v_owner || '=arwdDxtm/' || v_owner || ',service_role=arwd/' || v_owner || '}' THEN
    RAISE EXCEPTION 'SNOWN rollback postcondition: salesnav_member_owner relacl is %, expected the pre-image {%=arwdDxtm/%,service_role=arwd/%}', v_acl, v_owner, v_owner, v_owner;
  END IF;
  -- END PRE-IMAGE CHECK
  IF has_table_privilege('service_role', 'public.salesnav_member_bindings', 'DELETE')
     OR has_table_privilege('service_role', 'public.salesnav_member_bindings', 'UPDATE')
     OR NOT has_table_privilege('service_role', 'public.salesnav_member_bindings', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.salesnav_member_bindings', 'INSERT') THEN
    RAISE EXCEPTION 'SNOWN rollback postcondition: service_role on salesnav_member_bindings is not exactly SELECT, INSERT';
  END IF;
  FOREACH r IN ARRAY ARRAY['public', 'anon', 'authenticated', 'authenticator'] LOOP
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.salesnav_member_bindings', p) OR has_table_privilege(r, 'public.salesnav_member_owner', p) THEN
        RAISE EXCEPTION 'SNOWN rollback postcondition: % has % on a 073 table', r, p;
      END IF;
    END LOOP;
  END LOOP;
  IF (SELECT d.description FROM pg_description d
       WHERE d.objoid = 'public.salesnav_member_bindings'::regclass AND d.classoid = 'pg_class'::regclass AND d.objsubid = 0)
     IS DISTINCT FROM 'Sales Navigator: which canonical LinkedIn member each user of a company uses per transport (one per user + '
                      'transport). Can only name a member the same company owns (FK to salesnav_member_owner). Opaque id only, no name.' THEN
    RAISE EXCEPTION 'SNOWN rollback postcondition: the salesnav_member_bindings comment is not 073''s text';
  END IF;
END $$;
COMMIT;
