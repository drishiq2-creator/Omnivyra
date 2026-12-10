-- ROLLBACK for 20270316000100_tpig_acceptance_once_per_version.sql
--
-- Drops uq_consent_tpig_live_version and consent_records_tpig_text_hash_chk, and restores
-- public.tpig_record_acceptance(jsonb) to the 20270312000002 text BYTE-EXACT (the CREATE OR REPLACE below is lines
-- 196-288 of 20270312000002_tpig_agreement_documents_and_requests.sql, copied verbatim). CREATE OR REPLACE keeps the
-- owner and proacl; the SET search_path clause is 002's, so proconfig is 002's. Postconditions: md5(prosrc) equals
-- the 002 / production pre-image 621a2a954ae229f0314e6e79c776adde, and proacl / proconfig / prosecdef / signature /
-- owner equal what they were before this rollback (= the pre-image 100 itself preserved).
--
-- Fail-open for the product only in the sense the app had before 100: the app's own once-per-version read stays, but
-- two CONCURRENT accepts of the same version can again both record. No row is changed or deleted (the ledger is
-- append-only); nothing written while 100 was applied is lost.
-- Refuses unless 100 is FULLY applied (index with its reviewed definition + the CHECK + the 100 function body).
-- ORDER: deploy code that no longer depends on TP410 first, or keep it (the app treats TP410 like its own refusal and
-- never sees it without 100).
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $exists$
BEGIN
  IF to_regclass('public.consent_records') IS NULL THEN
    RAISE EXCEPTION 'TPIG100 rollback: public.consent_records does not exist';
  END IF;
END
$exists$;

-- The strongest lock this file needs (DROP INDEX / DROP CONSTRAINT: ACCESS EXCLUSIVE), FIRST (house rule, G 1-3).
LOCK TABLE public.consent_records IN ACCESS EXCLUSIVE MODE;

CREATE TEMP TABLE _tpig100rb_trigger_preimage ON COMMIT DROP AS
  SELECT t.tgrelid AS relid, t.tgname::text AS tgname, t.tgenabled::text AS tgenabled, t.tgtype::int AS tgtype,
         p.oid AS fn, md5(replace(p.prosrc, E'\r', '')) AS body_md5
    FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
   WHERE NOT t.tgisinternal
     AND t.tgrelid IN (to_regclass('public.consent_records'), to_regclass('public.integration_agreement_documents'));

DO $pre$
DECLARE
  v_fn oid := to_regprocedure('public.tpig_record_acceptance(jsonb)');
  v_idx text; v_chk text; v_src text;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);
  SELECT replace(pg_get_indexdef(i.indexrelid), ' ON public.consent_records ', ' ON consent_records ') INTO v_idx
    FROM pg_index i WHERE i.indexrelid = to_regclass('public.uq_consent_tpig_live_version')
     AND i.indrelid = 'public.consent_records'::regclass;
  SELECT pg_get_constraintdef(c.oid) INTO v_chk FROM pg_constraint c
   WHERE c.conrelid = 'public.consent_records'::regclass AND c.conname = 'consent_records_tpig_text_hash_chk';
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_fn;
  IF md5(v_idx) IS DISTINCT FROM '01b6336bf0e93e56ac6ffc0967e56a9a' OR md5(v_chk) IS DISTINCT FROM '722fd23b727761c00acfe832632bdff4'
     OR md5(v_src) IS DISTINCT FROM '35e9839e6f76508c832a1be1fe85dea6' THEN
    RAISE EXCEPTION 'TPIG100 rollback: 100 is not (fully) applied - nothing to roll back (index %, check %, function body md5 %)',
      CASE WHEN v_idx IS NULL THEN 'absent' WHEN md5(v_idx) = '01b6336bf0e93e56ac6ffc0967e56a9a' THEN 'as reviewed' ELSE 'DIFFERENT' END,
      CASE WHEN v_chk IS NULL THEN 'absent' WHEN md5(v_chk) = '722fd23b727761c00acfe832632bdff4' THEN 'as reviewed' ELSE 'DIFFERENT' END,
      coalesce(md5(v_src), 'absent');
  END IF;
  PERFORM set_config('tpig100rb.fn_acl', (SELECT coalesce(p.proacl::text, 'NULL') FROM pg_proc p WHERE p.oid = v_fn), true);
  PERFORM set_config('tpig100rb.fn_config', (SELECT coalesce(p.proconfig::text, 'NULL') FROM pg_proc p WHERE p.oid = v_fn), true);
  PERFORM set_config('tpig100rb.fn_secdef', (SELECT p.prosecdef::text FROM pg_proc p WHERE p.oid = v_fn), true);
  PERFORM set_config('tpig100rb.fn_sig', (SELECT p.proargtypes::regtype[]::text || ':' || p.prorettype::regtype::text || ':'
                                                 || p.proretset::text || ':' || p.provolatile::text || ':' || l.lanname::text
                                                 || ':' || p.proowner::regrole::text
                                            FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = v_fn), true);
  PERFORM set_config('tpig100rb.capcheck_def', (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c
                                                 WHERE c.conrelid = 'public.consent_records'::regclass
                                                   AND c.conname = 'consent_records_capability_check'), true);
  PERFORM set_config('tpig100rb.indexes', (SELECT coalesce(string_agg(i.indexrelid::regclass::text, ',' ORDER BY i.indexrelid::regclass::text), '')
                                             FROM pg_index i WHERE i.indrelid = 'public.consent_records'::regclass
                                              AND i.indexrelid <> to_regclass('public.uq_consent_tpig_live_version')), true);
END
$pre$;

-- PREFLIGHT (G-100 rel NB-2; symmetric with the migration's own $limits_pre$): the APPLIED allowance gate
-- (20270316000060) is at its production pre-image on EVERY facet BEFORE anything is dropped; on any drift the rollback
-- is refused here (the postcondition below re-checks the same facets after the DROPs).
DO $limits_pre$
DECLARE v_got text;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'salesnav_allowance_limits') <> 1 THEN
    RAISE EXCEPTION 'TPIG100 rollback preflight: expected exactly one public.salesnav_allowance_limits (20270316000060)';
  END IF;
  SELECT md5(p.prosrc) || ' ' || length(p.prosrc)::text || ' ' || md5(pg_get_functiondef(p.oid)) || ' '
         || coalesce(p.proacl::text, 'NULL') || ' ' || coalesce(p.proconfig::text, 'NULL') || ' ' || p.prosecdef::text
         || ' ' || p.provolatile::text || ' ' || p.proowner::regrole::text
    INTO v_got FROM pg_proc p WHERE p.oid = to_regprocedure('public.salesnav_allowance_limits(uuid, text)');
  IF v_got IS DISTINCT FROM '5fcc843c4802147d8d39d30417c020f1 7475 4b5d96fcd9e228f4ce488c8f10fbd788 {postgres=X/postgres,service_role=X/postgres} {"search_path=pg_catalog, public, pg_temp"} false s postgres' THEN
    RAISE EXCEPTION 'TPIG100 rollback preflight: public.salesnav_allowance_limits(uuid, text) is not the applied 060 function (facets: %; expected body md5 5fcc843c / 7475, functiondef md5 4b5d96fc, proacl {postgres=X/postgres,service_role=X/postgres}, proconfig {"search_path=pg_catalog, public, pg_temp"}, INVOKER, STABLE, owner postgres) - drift: stop and reconcile; nothing was dropped',
      coalesce(v_got, 'absent');
  END IF;
END
$limits_pre$;

DROP INDEX public.uq_consent_tpig_live_version;
ALTER TABLE public.consent_records DROP CONSTRAINT consent_records_tpig_text_hash_chk;

-- 20270312000002 lines 196-288, VERBATIM:
CREATE OR REPLACE FUNCTION public.tpig_record_acceptance(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_org uuid := (p->>'organization_id')::uuid;
  v_user uuid := (p->>'accepted_by')::uuid;
  v_kind text := p->>'agreement_kind';
  v_provider text := p->>'provider_key';
  v_idem text := p->>'idempotency_key';
  v_scopes jsonb := CASE WHEN jsonb_typeof(p->'accepted_scopes') = 'array' THEN p->'accepted_scopes' ELSE '[]'::jsonb END;
  v_existing record;
  v_consent uuid;
  v_doc uuid;
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR v_idem IS NULL OR v_kind IS NULL OR v_kind NOT IN ('general', 'provider') THEN
    RAISE EXCEPTION 'tpig_record_acceptance: organization_id, accepted_by, idempotency_key and agreement_kind are required'
      USING ERRCODE = '22023';
  END IF;
  -- The caller's payload is not trusted for the evidence's shape (review SF-2): only an APPROVED agreement, and the
  -- ledger platform must be exactly the one the kind/provider implies.
  IF p->>'agreement_status' IS DISTINCT FROM 'approved' THEN
    RAISE EXCEPTION 'tpig_record_acceptance: only an approved agreement can be accepted' USING ERRCODE = '22023';
  END IF;
  IF (v_kind = 'general' AND (p->>'platform' IS DISTINCT FROM 'tpig' OR v_provider IS NOT NULL))
     OR (v_kind = 'provider' AND (v_provider IS NULL OR p->>'platform' IS DISTINCT FROM 'tpig:' || v_provider)) THEN
    RAISE EXCEPTION 'tpig_record_acceptance: platform does not match the agreement kind/provider' USING ERRCODE = '22023';
  END IF;

  -- Idempotent replay: the SAME acceptance only (review SF-1). A reused key for a different user, agreement, version
  -- or provider is a conflict (TP409), never "here is some other acceptance".
  SELECT d.consent_record_id, d.id, d.accepted_by, d.agreement_kind, d.provider_key, d.agreement_id, d.agreement_version
    INTO v_existing
    FROM public.integration_agreement_documents d
   WHERE d.organization_id = v_org AND d.idempotency_key = v_idem;
  IF FOUND THEN
    RETURN public.tpig_acceptance_replay(v_existing.consent_record_id, v_existing.id, v_existing.accepted_by, v_existing.agreement_kind,
      v_existing.provider_key, v_existing.agreement_id, v_existing.agreement_version, v_user, v_kind, v_provider,
      p->>'agreement_id', p->>'agreement_version');
  END IF;

  -- Authority, re-checked in the database with the SAME normalisation as the app's normalizeRole (review SF-6):
  -- trim, upper-case, whitespace runs -> '_'; ADMIN / COMPANYADMIN / COMPANY_ADMIN are a Company Admin.
  IF NOT EXISTS (
    SELECT 1 FROM public.user_company_roles r
     WHERE r.user_id = v_user AND r.company_id = v_org AND r.status = 'active'
       -- re-review N-7: trim ALL leading/trailing whitespace (as JS trim), not only spaces.
       AND regexp_replace(upper(regexp_replace(r.role, '^[[:space:]]+|[[:space:]]+$', '', 'g')), '[[:space:]]+', '_', 'g')
           IN ('COMPANY_ADMIN', 'COMPANYADMIN', 'ADMIN')
  ) THEN
    RAISE EXCEPTION 'tpig_record_acceptance: the accepting user is not an active Company Admin of this company'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.consent_records (organization_id, platform, capability, consent_version, granted_by, granted_at,
                                      scope_snapshot, source, metadata)
  VALUES (v_org, p->>'platform',
          CASE v_kind WHEN 'general' THEN 'tpig_general_agreement' ELSE 'tpig_provider_agreement' END,
          p->>'agreement_version', v_user, (p->>'accepted_at')::timestamptz,
          v_scopes, 'ui', CASE WHEN jsonb_typeof(p->'consent_metadata') = 'object' THEN p->'consent_metadata' ELSE '{}'::jsonb END)
  RETURNING id INTO v_consent;

  INSERT INTO public.integration_agreement_documents (
    organization_id, consent_record_id, agreement_kind, provider_key, integration_name, provider_display_name, agreement_id,
    agreement_version, agreement_status, accepted_text, text_sha256, accepted_scopes, declarations, accepted_by, accepted_by_name,
    accepted_by_role, legal_company_name, authority_declaration, accepted_at, accepted_timezone, idempotency_key)
  VALUES (
    v_org, v_consent, v_kind, v_provider, p->>'integration_name', p->>'provider_display_name', p->>'agreement_id',
    p->>'agreement_version', 'approved', p->>'accepted_text', p->>'text_sha256', v_scopes,
    -- A JSON null (the app sends declarations:null for a provider) is SQL NULL here, never the jsonb 'null' scalar.
    CASE WHEN jsonb_typeof(p->'declarations') = 'object' THEN p->'declarations' END,
    v_user, p->>'accepted_by_name', 'COMPANY_ADMIN', p->>'legal_company_name',
    p->>'authority_declaration', (p->>'accepted_at')::timestamptz, p->>'accepted_timezone', v_idem)
  RETURNING id INTO v_doc;

  RETURN jsonb_build_object('replayed', false, 'consent_record_id', v_consent, 'document_id', v_doc,
                            'agreement_id', p->>'agreement_id', 'agreement_version', p->>'agreement_version');
EXCEPTION
  WHEN unique_violation THEN
    -- A concurrent request with the same idempotency key committed first: the same rule as a replay.
    SELECT d.consent_record_id, d.id, d.accepted_by, d.agreement_kind, d.provider_key, d.agreement_id, d.agreement_version
      INTO v_existing
      FROM public.integration_agreement_documents d
     WHERE d.organization_id = v_org AND d.idempotency_key = v_idem;
    IF FOUND THEN
      RETURN public.tpig_acceptance_replay(v_existing.consent_record_id, v_existing.id, v_existing.accepted_by, v_existing.agreement_kind,
      v_existing.provider_key, v_existing.agreement_id, v_existing.agreement_version, v_user, v_kind, v_provider,
      p->>'agreement_id', p->>'agreement_version');
    END IF;
    RAISE;
END
$fn$;

DO $post$
DECLARE
  v_fn oid := to_regprocedure('public.tpig_record_acceptance(jsonb)');
  v_got text; v_drift text;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);
  IF to_regclass('public.uq_consent_tpig_live_version') IS NOT NULL THEN
    RAISE EXCEPTION 'TPIG100 rollback postcondition: public.uq_consent_tpig_live_version still exists';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.consent_records'::regclass
              AND c.conname = 'consent_records_tpig_text_hash_chk') THEN
    RAISE EXCEPTION 'TPIG100 rollback postcondition: consent_records_tpig_text_hash_chk still exists';
  END IF;
  SELECT coalesce(string_agg(i.indexrelid::regclass::text, ',' ORDER BY i.indexrelid::regclass::text), '') INTO v_got
    FROM pg_index i WHERE i.indrelid = 'public.consent_records'::regclass;
  IF v_got IS DISTINCT FROM current_setting('tpig100rb.indexes', true) THEN
    RAISE EXCEPTION 'TPIG100 rollback postcondition: the other indexes of public.consent_records changed: % (before %)', v_got, current_setting('tpig100rb.indexes', true);
  END IF;
  IF (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c WHERE c.conrelid = 'public.consent_records'::regclass
       AND c.conname = 'consent_records_capability_check' AND c.convalidated) IS DISTINCT FROM current_setting('tpig100rb.capcheck_def', true) THEN
    RAISE EXCEPTION 'TPIG100 rollback postcondition: consent_records_capability_check changed or is no longer validated';
  END IF;
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'tpig_record_acceptance') <> 1 THEN
    RAISE EXCEPTION 'TPIG100 rollback postcondition: expected exactly one public.tpig_record_acceptance';
  END IF;
  -- BYTE-EXACT: md5 of the raw prosrc (no CR stripping) = the 002 / production pre-image
  IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM '621a2a954ae229f0314e6e79c776adde' THEN
    RAISE EXCEPTION 'TPIG100 rollback postcondition: tpig_record_acceptance md5(prosrc) is %, expected the 002 pre-image 621a2a954ae229f0314e6e79c776adde',
      (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = v_fn);
  END IF;
  IF (SELECT coalesce(p.proacl::text, 'NULL') FROM pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM current_setting('tpig100rb.fn_acl', true)
     OR (SELECT coalesce(p.proconfig::text, 'NULL') FROM pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM current_setting('tpig100rb.fn_config', true)
     OR (SELECT p.prosecdef::text FROM pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM current_setting('tpig100rb.fn_secdef', true) THEN
    RAISE EXCEPTION 'TPIG100 rollback postcondition: tpig_record_acceptance proacl / proconfig / prosecdef changed (pre: % / % / %)',
      current_setting('tpig100rb.fn_acl', true), current_setting('tpig100rb.fn_config', true), current_setting('tpig100rb.fn_secdef', true);
  END IF;
  IF (SELECT coalesce(p.proconfig::text, 'NULL') FROM pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM '{"search_path=pg_catalog, public"}'
     OR (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = v_fn) THEN
    RAISE EXCEPTION 'TPIG100 rollback postcondition: tpig_record_acceptance proconfig / prosecdef are not 002''s (search_path=pg_catalog, public; INVOKER)';
  END IF;
  IF (SELECT p.proargtypes::regtype[]::text || ':' || p.prorettype::regtype::text || ':' || p.proretset::text || ':'
             || p.provolatile::text || ':' || l.lanname::text || ':' || p.proowner::regrole::text
        FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = v_fn) IS DISTINCT FROM current_setting('tpig100rb.fn_sig', true) THEN
    RAISE EXCEPTION 'TPIG100 rollback postcondition: tpig_record_acceptance signature / volatility / language / owner changed';
  END IF;
  SELECT string_agg(coalesce(a.relid::regclass::text || '.' || a.tgname, b.relid::regclass::text || '.' || b.tgname), ', ') INTO v_drift
    FROM _tpig100rb_trigger_preimage a
    FULL JOIN (
      SELECT t.tgrelid AS relid, t.tgname::text AS tgname, t.tgenabled::text AS tgenabled, t.tgtype::int AS tgtype,
             p.oid AS fn, md5(replace(p.prosrc, E'\r', '')) AS body_md5
        FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE NOT t.tgisinternal
         AND t.tgrelid IN ('public.consent_records'::regclass, 'public.integration_agreement_documents'::regclass)
    ) b ON a.relid = b.relid AND a.tgname = b.tgname
   WHERE a.tgname IS NULL OR b.tgname IS NULL OR a.tgenabled <> b.tgenabled OR a.tgtype <> b.tgtype
      OR a.fn <> b.fn OR a.body_md5 <> b.body_md5;
  IF v_drift IS NOT NULL THEN
    RAISE EXCEPTION 'TPIG100 rollback postcondition: trigger(s) changed: %', v_drift;
  END IF;
  -- 100 never touches the APPLIED allowance gate (20270316000060): EVERY facet is still the production pre-image
  -- (G NB-B1) - body md5 + length, pg_get_functiondef md5, proacl, proconfig, prosecdef, provolatile, owner
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'salesnav_allowance_limits') <> 1
     OR (SELECT md5(p.prosrc) || ' ' || length(p.prosrc)::text || ' ' || md5(pg_get_functiondef(p.oid)) || ' '
                || coalesce(p.proacl::text, 'NULL') || ' ' || coalesce(p.proconfig::text, 'NULL') || ' ' || p.prosecdef::text
                || ' ' || p.provolatile::text || ' ' || p.proowner::regrole::text
           FROM pg_proc p WHERE p.oid = to_regprocedure('public.salesnav_allowance_limits(uuid, text)'))
        IS DISTINCT FROM '5fcc843c4802147d8d39d30417c020f1 7475 4b5d96fcd9e228f4ce488c8f10fbd788 {postgres=X/postgres,service_role=X/postgres} {"search_path=pg_catalog, public, pg_temp"} false s postgres' THEN
    RAISE EXCEPTION 'TPIG100 rollback postcondition: public.salesnav_allowance_limits(uuid, text) is missing or not the applied 060 function (facets: %)',
      coalesce((SELECT md5(p.prosrc) || ' ' || length(p.prosrc)::text || ' ' || md5(pg_get_functiondef(p.oid)) || ' '
                       || coalesce(p.proacl::text, 'NULL') || ' ' || coalesce(p.proconfig::text, 'NULL') || ' ' || p.prosecdef::text
                       || ' ' || p.provolatile::text || ' ' || p.proowner::regrole::text
                  FROM pg_proc p WHERE p.oid = to_regprocedure('public.salesnav_allowance_limits(uuid, text)')), 'absent');
  END IF;
  RAISE NOTICE 'TPIG100 rollback: index and CHECK dropped; tpig_record_acceptance restored byte-exact to 20270312000002 (md5 621a2a954ae229f0314e6e79c776adde); proacl / proconfig / prosecdef unchanged.';
END
$post$;

COMMIT;
