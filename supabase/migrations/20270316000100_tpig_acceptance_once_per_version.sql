-- ============================================================================
-- 20270316000100  tpig_acceptance_once_per_version  (TPIG / SN B1; LOCAL ONLY. Version reserved by the coordinator
--                 2026-12-08; pushing and applying need SEPARATE owner approval)
--
-- The app refuses a second acceptance of the SAME agreement version and text under a NEW idempotency key
-- (acceptanceService: already_accepted_current_version). Two concurrent requests both pass that read and both
-- insert. This migration makes the database the backstop, and aligns the one database copy of the
-- "current acceptance" rule (salesnav_allowance_limits) with the app. Four changes, nothing else:
--
--   1. uq_consent_tpig_live_version: a partial UNIQUE index on public.consent_records
--        (organization_id, platform, capability, consent_version, (metadata->>'text_sha256'))
--        WHERE capability IN ('tpig_general_agreement', 'tpig_provider_agreement') AND revoked_at IS NULL
--      One LIVE (not withdrawn) TPIG acceptance per company, ledger platform ('tpig' | 'tpig:<provider>'), capability,
--      agreement version and text hash. A text change under the same version is a different key (a legitimate
--      re-accept: governanceService 'text_changed'); a withdrawal (revoked_at) frees the key.
--   2. consent_records_tpig_text_hash_chk: every TPIG row carries metadata.text_sha256 as a JSON string of exactly
--      64 LOWER-CASE hex characters (the same rule as integration_agreement_documents.text_sha256 in 002; the app
--      writes Node's createHash('sha256').digest('hex'), always lower case). Without it a TPIG row with no hash would
--      have a NULL key and escape the index (NULLs never collide). jsonb_typeof(...) = 'string' keeps the expression
--      from ever being NULL (a JSON null value would make "length(...) = 64" NULL, and a NULL CHECK passes).
--      Added NOT VALID, then VALIDATEd in this transaction (the 001 / 075 pattern; consent_records is a small ledger).
--   3. public.tpig_record_acceptance(jsonb): CREATE OR REPLACE with the 002 text BYTE-IDENTICAL except the end of the
--      EXCEPTION WHEN unique_violation branch. The idempotency-key replay check stays FIRST and unchanged (a concurrent
--      request with the SAME key still replays the stored acceptance). Then, if the violated constraint is
--      uq_consent_tpig_live_version, RAISE 'tpig_record_acceptance: already_accepted_current_version' with SQLSTATE
--      TP410; any other unique violation re-raises as before. CREATE OR REPLACE keeps the owner and the ACL (proacl);
--      the SET search_path clause is the same, so proconfig is unchanged; no REVOKE / GRANT is re-issued. The
--      postconditions prove proacl, proconfig, prosecdef and the signature unchanged, and that the new prosrc equals
--      the captured pre-image with exactly that one snippet replaced (md5 pinned).
--   4. public.salesnav_allowance_limits(uuid, text) (20270316000060, APPLIED): CREATE OR REPLACE with the SAME signature,
--      OUT params, SET search_path, STABLE, INVOKER - the 060 body byte-identical except ONE rule, in its two places:
--      a Company Admin attestation no longer lapses because its stamped TPIG acceptance is not the NEWEST row; it counts
--      while that record (c.id = e.tpig_consent_record_id) is LIVE, APPROVED and at e.agreement_version (owner option
--      (a), 2026-12-08; matches the app's option (i): any live row at the current version + text is current). The
--      database cannot see the catalogue's current text: that is checked by the Node seat-evidence adapter
--      (seatEvidence.ts, via governanceService.findCurrentAcceptance) inside the account gate, which runs before every
--      reservation (salesnav_allowance_reserve) and every import (loop.ts; population pinned by
--      salesNavAllowanceCallerPopulation.test.ts). Pre-image guard: prosrc md5 5fcc843c4802147d8d39d30417c020f1 / length
--      7475, pg_get_functiondef md5 4b5d96fc..., proacl / proconfig / prosecdef / provolatile / owner as in production.
--      Postconditions: new prosrc = the pre-image with exactly the two replacements (md5 cd88bb2c...), everything else
--      unchanged. The rollback restores 060's text byte-exact (md5 5fcc843c...).
--
-- PRODUCTION PRE-IMAGE (prod capture Q63 after the 0312-2 apply, 2026-12-05, record prod-apply/000003-20261205-231009):
--   tpig_record_acceptance(jsonb)  body_md5 621a2a954ae229f0314e6e79c776adde (md5 of prosrc without CR = the 002 file)
--                                  acl {postgres=X/postgres,service_role=X/postgres}  secdef false
--   consent_records triggers: consent_records_append_only (bc2ceeda...), consent_records_no_delete (39cb28e1...)
--   Q100a (pre-apply gate, 2026-12-08): 0 live TPIG rows, 0 without a hash, 0 duplicate groups.
--
-- LOCKING: ACCESS EXCLUSIVE on consent_records FIRST (the strongest lock this file needs; the house rule after
-- G finding 1-3: never upgrade a weaker lock later), BEFORE the duplicate / hash counts, so no acceptance can commit
-- between the count and the index build. lock_timeout 5s, statement_timeout 60s. Plain CREATE INDEX inside the
-- transaction (no CONCURRENTLY: it cannot run in a transaction block, and the table is small).
--
-- Re-apply: REFUSED by the preflight (the index or the CHECK already existing means 100 is (partly) applied).
-- Rollback: rollbacks/tpig_acceptance_once_per_version_rollback.sql (drops both, restores the 002 function text).
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $exists$
BEGIN
  IF to_regclass('public.consent_records') IS NULL THEN
    RAISE EXCEPTION 'TPIG100 preflight: public.consent_records does not exist';
  END IF;
END
$exists$;

LOCK TABLE public.consent_records IN ACCESS EXCLUSIVE MODE;

CREATE TEMP TABLE _tpig100_trigger_preimage ON COMMIT DROP AS
  SELECT t.tgrelid AS relid, t.tgname::text AS tgname, t.tgenabled::text AS tgenabled, t.tgtype::int AS tgtype,
         p.oid AS fn, md5(replace(p.prosrc, E'\r', '')) AS body_md5
    FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
   WHERE NOT t.tgisinternal
     AND t.tgrelid IN (to_regclass('public.consent_records'), to_regclass('public.integration_agreement_documents'));

-- PREFLIGHT ---------------------------------------------------------------------------------------------------------
DO $preflight$
DECLARE
  v text[]; v_valid boolean; v_n integer; v_fn oid; v_src text; v_txt text;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);   -- deparsed texts qualify what is not on the path

  -- 001: the 11-value capability CHECK, validated, and both append-only triggers
  SELECT array_agg(m[1] ORDER BY m[1]), bool_and(c.convalidated) INTO v, v_valid
    FROM pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([a-z_]+)''', 'g') AS m
   WHERE c.conrelid = 'public.consent_records'::regclass AND c.conname = 'consent_records_capability_check';
  IF v IS DISTINCT FROM ARRAY['ingest_comments','ingest_communities','ingest_dms','ingest_mentions','listen',
                              'monitor_competitors','publish','salesnav_linkedin_restriction_ack',
                              'tenant_data_controller_ack','tpig_general_agreement','tpig_provider_agreement']::text[]
     OR v_valid IS NOT TRUE THEN
    RAISE EXCEPTION 'TPIG100 preflight: consent_records_capability_check is % (validated %), expected EXACTLY the 11 values of 20270312000001, validated', v, v_valid;
  END IF;
  SELECT pg_get_constraintdef(c.oid) INTO v_txt FROM pg_constraint c
   WHERE c.conrelid = 'public.consent_records'::regclass AND c.conname = 'consent_records_capability_check';
  PERFORM set_config('tpig100.capcheck_def', v_txt, true);
  SELECT count(*) INTO v_n FROM _tpig100_trigger_preimage
   WHERE relid = 'public.consent_records'::regclass AND tgname IN ('consent_records_append_only', 'consent_records_no_delete') AND tgenabled IN ('O', 'A');
  IF v_n <> 2 THEN
    RAISE EXCEPTION 'TPIG100 preflight: expected both enabled append-only triggers (consent_records_append_only, consent_records_no_delete) on public.consent_records, found %', v_n;
  END IF;
  IF (SELECT string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod), ',' ORDER BY a.attname)
        FROM pg_attribute a WHERE a.attrelid = 'public.consent_records'::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND a.attname IN ('organization_id', 'platform', 'capability', 'consent_version', 'metadata', 'revoked_at'))
     IS DISTINCT FROM 'capability:text,consent_version:text,metadata:jsonb,organization_id:uuid,platform:text,revoked_at:timestamp with time zone' THEN
    RAISE EXCEPTION 'TPIG100 preflight: public.consent_records key columns are not (organization_id uuid, platform text, capability text, consent_version text, metadata jsonb, revoked_at timestamptz)';
  END IF;

  -- 002: the documents table with its idempotency key, the replay helper and THE recorder at its production pre-image
  IF to_regclass('public.integration_agreement_documents') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.integration_agreement_documents'::regclass
                     AND c.conname = 'integration_agreement_documents_idem' AND c.contype = 'u'
                     AND pg_get_constraintdef(c.oid) = 'UNIQUE (organization_id, idempotency_key)') THEN
    RAISE EXCEPTION 'TPIG100 preflight: 20270312000002 public.integration_agreement_documents with UNIQUE integration_agreement_documents_idem (organization_id, idempotency_key) is missing';
  END IF;
  IF to_regprocedure('public.tpig_acceptance_replay(uuid, uuid, uuid, text, text, text, text, uuid, text, text, text, text)') IS NULL THEN
    RAISE EXCEPTION 'TPIG100 preflight: 20270312000002 public.tpig_acceptance_replay(...) is missing';
  END IF;
  SELECT md5(replace(p.prosrc, E'\r', '')) INTO v_txt FROM pg_proc p
   WHERE p.oid = to_regprocedure('public.tpig_acceptance_replay(uuid, uuid, uuid, text, text, text, text, uuid, text, text, text, text)');
  PERFORM set_config('tpig100.replay_md5', v_txt, true);
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'tpig_record_acceptance') <> 1 THEN
    RAISE EXCEPTION 'TPIG100 preflight: expected exactly one public.tpig_record_acceptance';
  END IF;
  v_fn := to_regprocedure('public.tpig_record_acceptance(jsonb)');
  IF v_fn IS NULL THEN
    RAISE EXCEPTION 'TPIG100 preflight: 20270312000002 public.tpig_record_acceptance(jsonb) is missing';
  END IF;
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_fn;
  IF md5(v_src) = '35e9839e6f76508c832a1be1fe85dea6' THEN
    RAISE EXCEPTION 'TPIG100 preflight: public.tpig_record_acceptance(jsonb) already carries the 20270316000100 body - 100 looks (partly) applied - refusing to re-apply';
  END IF;
  IF md5(replace(v_src, E'\r', '')) IS DISTINCT FROM '621a2a954ae229f0314e6e79c776adde' THEN
    RAISE EXCEPTION 'TPIG100 preflight: public.tpig_record_acceptance(jsonb) body md5 (CR stripped) is %, expected the 20270312000002 / production pre-image 621a2a954ae229f0314e6e79c776adde (drift, or 100 already applied)', md5(replace(v_src, E'\r', ''));
  END IF;
END
$preflight$;

-- PRE-IMAGE capture (the postconditions compare against it) + not-yet-applied + data checks -----------------------
DO $capture$
DECLARE
  v_fn oid := to_regprocedure('public.tpig_record_acceptance(jsonb)');
  v_n integer;
  v_dup integer;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);
  PERFORM set_config('tpig100.fn_acl', (SELECT coalesce(p.proacl::text, 'NULL') FROM pg_proc p WHERE p.oid = v_fn), true);
  PERFORM set_config('tpig100.fn_config', (SELECT coalesce(p.proconfig::text, 'NULL') FROM pg_proc p WHERE p.oid = v_fn), true);
  PERFORM set_config('tpig100.fn_secdef', (SELECT p.prosecdef::text FROM pg_proc p WHERE p.oid = v_fn), true);
  PERFORM set_config('tpig100.fn_sig', (SELECT p.proargtypes::regtype[]::text || ':' || p.prorettype::regtype::text || ':'
                                               || p.proretset::text || ':' || p.provolatile::text || ':' || l.lanname::text
                                               || ':' || p.proowner::regrole::text
                                          FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = v_fn), true);
  PERFORM set_config('tpig100.fn_src', (SELECT p.prosrc FROM pg_proc p WHERE p.oid = v_fn), true);
  PERFORM set_config('tpig100.indexes', (SELECT coalesce(string_agg(i.indexrelid::regclass::text, ',' ORDER BY i.indexrelid::regclass::text), '')
                                           FROM pg_index i WHERE i.indrelid = 'public.consent_records'::regclass), true);

  -- not applied yet (a re-apply is refused, never repeated)
  IF to_regclass('public.uq_consent_tpig_live_version') IS NOT NULL THEN
    RAISE EXCEPTION 'TPIG100 preflight: a relation public.uq_consent_tpig_live_version already exists - 20270316000100 looks (partly) applied - refusing to re-apply';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid = 'public.consent_records'::regclass
              AND c.conname = 'consent_records_tpig_text_hash_chk') THEN
    RAISE EXCEPTION 'TPIG100 preflight: constraint consent_records_tpig_text_hash_chk already exists on public.consent_records - 20270316000100 looks (partly) applied - refusing to re-apply';
  END IF;

  -- data (under the ACCESS EXCLUSIVE lock taken above): no live duplicate on the new key ...
  SELECT count(*) INTO v_dup FROM (
    SELECT 1 FROM public.consent_records c
     WHERE c.capability IN ('tpig_general_agreement', 'tpig_provider_agreement') AND c.revoked_at IS NULL
     GROUP BY c.organization_id, c.platform, c.capability, c.consent_version, (c.metadata->>'text_sha256')
    HAVING count(*) > 1) g;
  IF v_dup > 0 THEN
    RAISE EXCEPTION 'TPIG100 preflight: % group(s) of LIVE TPIG acceptances (public.consent_records, revoked_at IS NULL) share (organization_id, platform, capability, consent_version, metadata->>text_sha256) - the unique index cannot be built; reconcile first (withdraw the extra rows), never delete', v_dup;
  END IF;
  -- ... and every TPIG row, WITHDRAWN ROWS INCLUDED, carries a 64-lower-hex text_sha256 string (the CHECK below)
  SELECT count(*) INTO v_n FROM public.consent_records c
   WHERE c.capability IN ('tpig_general_agreement', 'tpig_provider_agreement')
     AND NOT (c.metadata ? 'text_sha256' AND jsonb_typeof(c.metadata->'text_sha256') = 'string'
              AND (c.metadata->>'text_sha256') ~ '^[0-9a-f]{64}$');
  IF v_n > 0 THEN
    RAISE EXCEPTION 'TPIG100 preflight: % TPIG row(s) in public.consent_records (withdrawn rows included) lack metadata.text_sha256 as a 64-lower-hex string - the CHECK consent_records_tpig_text_hash_chk would not validate; stop and reconcile', v_n;
  END IF;
END
$capture$;

-- PREFLIGHT: public.salesnav_allowance_limits(uuid, text) at its PRODUCTION pre-image (060, catalog read 2026-12-08) --
DO $limits_pre$
DECLARE
  v_fn oid := to_regprocedure('public.salesnav_allowance_limits(uuid, text)');
  v_src text;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);
  IF v_fn IS NULL THEN
    RAISE EXCEPTION 'TPIG100 preflight: public.salesnav_allowance_limits(uuid, text) (20270316000050/060) is missing';
  END IF;
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'salesnav_allowance_limits') <> 1 THEN
    RAISE EXCEPTION 'TPIG100 preflight: expected exactly one public.salesnav_allowance_limits';
  END IF;
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_fn;
  IF md5(v_src) = 'cd88bb2cd8ef6a952f2438b4141800a5' THEN
    RAISE EXCEPTION 'TPIG100 preflight: public.salesnav_allowance_limits already carries the 20270316000100 body - 100 looks (partly) applied - refusing to re-apply';
  END IF;
  -- CONTRACT pre-image guard: exactly the applied 060 body
  IF md5(v_src) IS DISTINCT FROM '5fcc843c4802147d8d39d30417c020f1' OR length(v_src) <> 7475 THEN
    RAISE EXCEPTION 'TPIG100 preflight: public.salesnav_allowance_limits body is md5 % / length %, expected the 060 production pre-image 5fcc843c4802147d8d39d30417c020f1 / 7475 (drift: stop and reconcile)', md5(v_src), length(v_src);
  END IF;
  IF (SELECT md5(pg_get_functiondef(p.oid)) FROM pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM '4b5d96fcd9e228f4ce488c8f10fbd788' THEN
    RAISE EXCEPTION 'TPIG100 preflight: pg_get_functiondef(salesnav_allowance_limits) md5 is %, expected 4b5d96fcd9e228f4ce488c8f10fbd788',
      (SELECT md5(pg_get_functiondef(p.oid)) FROM pg_proc p WHERE p.oid = v_fn);
  END IF;
  IF (SELECT coalesce(p.proacl::text, 'NULL') || ' ' || coalesce(p.proconfig::text, 'NULL') || ' ' || p.prosecdef::text || ' '
             || p.provolatile::text || ' ' || p.proowner::regrole::text FROM pg_proc p WHERE p.oid = v_fn)
     IS DISTINCT FROM '{postgres=X/postgres,service_role=X/postgres} {"search_path=pg_catalog, public, pg_temp"} false s postgres' THEN
    RAISE EXCEPTION 'TPIG100 preflight: salesnav_allowance_limits proacl / proconfig / prosecdef / provolatile / owner are %, expected the production pre-image',
      (SELECT coalesce(p.proacl::text, 'NULL') || ' ' || coalesce(p.proconfig::text, 'NULL') || ' ' || p.prosecdef::text || ' '
              || p.provolatile::text || ' ' || p.proowner::regrole::text FROM pg_proc p WHERE p.oid = v_fn);
  END IF;
  PERFORM set_config('tpig100.limits_src', v_src, true);
  PERFORM set_config('tpig100.limits_sig', (SELECT pg_get_function_identity_arguments(p.oid) || ' -> ' || pg_get_function_result(p.oid)
                                              FROM pg_proc p WHERE p.oid = v_fn), true);
  PERFORM set_config('tpig100.limits_meta', (SELECT coalesce(p.proacl::text, 'NULL') || ' ' || coalesce(p.proconfig::text, 'NULL') || ' '
                                                    || p.prosecdef::text || ' ' || p.provolatile::text || ' ' || p.proowner::regrole::text
                                               FROM pg_proc p WHERE p.oid = v_fn), true);
END
$limits_pre$;

-- 1. the CHECK first (ACCESS EXCLUSIVE is already held), NOT VALID then VALIDATE (the 001 pattern) ----------------
ALTER TABLE public.consent_records ADD CONSTRAINT consent_records_tpig_text_hash_chk
  CHECK (capability NOT IN ('tpig_general_agreement', 'tpig_provider_agreement')
         OR (metadata ? 'text_sha256' AND jsonb_typeof(metadata->'text_sha256') = 'string'
             AND (metadata->>'text_sha256') ~ '^[0-9a-f]{64}$')) NOT VALID;
ALTER TABLE public.consent_records VALIDATE CONSTRAINT consent_records_tpig_text_hash_chk;

-- 2. one LIVE acceptance per (company, ledger platform, capability, version, text hash) ----------------------------
CREATE UNIQUE INDEX IF NOT EXISTS uq_consent_tpig_live_version
  ON public.consent_records (organization_id, platform, capability, consent_version, (metadata->>'text_sha256'))
  WHERE capability IN ('tpig_general_agreement', 'tpig_provider_agreement') AND revoked_at IS NULL;

-- 3. the recorder: 002 text byte-identical except the end of the unique_violation branch ---------------------------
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
    -- 20270316000100: a LIVE acceptance of this version and text already exists under ANOTHER key (the same key
    -- replayed just above): the once-per-version index refused the second one. TP410, never a bare 23505.
    DECLARE
      v_constraint text;
    BEGIN
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint = 'uq_consent_tpig_live_version' THEN
        RAISE EXCEPTION 'tpig_record_acceptance: already_accepted_current_version' USING ERRCODE = 'TP410';
      END IF;
    END;
    RAISE;
END
$fn$;

-- 4. salesnav_allowance_limits: the 060 body with ONLY the "newest row" condition dropped (owner option (a)) ---
CREATE OR REPLACE FUNCTION public.salesnav_allowance_limits(p_organization_id uuid, p_member_id text)
RETURNS TABLE (
  eligibility          text,     -- 'verified' | 'expired' | 'unverified' (no record, or revoked) | 'lapsed' [060]
  member_allowance     integer,  -- 0..200
  company_allowance    integer,  -- the aggregate, capped by the entitlement
  entitlement_daily    integer,  -- NULL = not entitled (no row, or revoked)
  refusal              text      -- NULL, or why member_allowance is 0: not_owner | company_not_entitled | company_suspended | account_suspended | not_eligible | eligibility_expired | attestation_agreement_lapsed [060]
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_sn_default integer; v_sn_max integer;
  v_company record; v_acct record; v_elig record; v_owned boolean; v_entitled boolean;
  v_attest_ok boolean;                                                                                    -- [060]
  v_sum bigint; v_member integer; v_company_allow integer; v_refusal text := NULL; v_cat text;
BEGIN
  IF p_organization_id IS NULL OR p_member_id IS NULL OR p_member_id !~ '^ACoAA[A-Za-z0-9_-]{10,80}$' THEN
    RAISE EXCEPTION 'salesnav_allowance_limits: invalid arguments' USING ERRCODE = '22023';
  END IF;
  -- G-SNDA-D1 D-2: LOCK ORDER - the company USAGE table first, exactly as the rollback locks (usage, reservations,
  -- eligibility, account, company, policy, audit). A reader that took the policy / company / eligibility tables first
  -- and then waited on one the rollback already held deadlocked against an acknowledged rollback (G's probe).
  PERFORM 1 FROM public.salesnav_company_allowance_usage q WHERE q.organization_id = p_organization_id LIMIT 1;
  -- the policy in force for eligible Sales Navigator accounts. Owner 2026-12-04: NO row -> 200 contacts per account per
  -- day (default 200, max 200); an explicit row keeps its own values (bounded 0 <= default <= max <= 200 by CHECK).
  SELECT p.default_daily, p.max_daily INTO v_sn_default, v_sn_max
    FROM public.salesnav_allowance_policy p
   WHERE p.provider = 'linkedin' AND p.product = 'sales_navigator' AND p.eligibility_category = 'sales_navigator'
     AND p.effective_from <= now()
   ORDER BY p.effective_from DESC LIMIT 1;
  v_sn_default := coalesce(v_sn_default, 200);
  v_sn_max := least(coalesce(v_sn_max, 200), 200);

  SELECT c.entitlement_daily, c.suspended, c.revoked_at INTO v_company
    FROM public.salesnav_company_allowance c
   WHERE c.organization_id = p_organization_id AND c.provider = 'linkedin' AND c.product = 'sales_navigator';

  -- the aggregate: every account the company OWNS (073) with VALID seat evidence (unrevoked, unexpired), not
  -- suspended, at its effective allocation (no allocation row = the policy default)
  SELECT coalesce(sum(least(coalesce(a.daily_allocation, v_sn_default), v_sn_max, 200)), 0) INTO v_sum
    FROM public.salesnav_account_eligibility e
    JOIN public.salesnav_member_owner o ON o.member_id = e.member_id AND o.organization_id = e.organization_id
    LEFT JOIN public.salesnav_account_allowance a
      ON a.organization_id = e.organization_id AND a.member_id = e.member_id AND a.provider = e.provider AND a.product = e.product
   WHERE e.organization_id = p_organization_id AND e.provider = 'linkedin' AND e.product = 'sales_navigator'
     AND (e.mechanism = 'super_admin_seat_evidence'
          -- [060; rule changed by 20270316000100, owner option (a)] a Company Admin attestation counts while its TPIG
          -- acceptance is LIVE (not withdrawn), APPROVED and at the attested version - newest row or not. Whether that
          -- text is still the CURRENT one is checked by the Node seat-evidence adapter before any reservation
          OR (e.mechanism = 'company_admin_seat_attestation' AND EXISTS (SELECT 1 FROM public.consent_records c
              WHERE c.id = e.tpig_consent_record_id AND c.organization_id = e.organization_id
                AND c.capability = 'tpig_provider_agreement' AND c.platform = 'tpig:salesnav:linkedin_sales_navigator'
                AND c.revoked_at IS NULL AND c.consent_version = e.agreement_version
                AND c.metadata ->> 'agreement_status' = 'approved')))
     AND e.revoked_at IS NULL AND e.expires_at > now()
     AND NOT coalesce(a.suspended, false);
  -- owner 2026-12-04: no entitlement row, or a revoked one -> NOT entitled -> 0 (fail closed; was: uncapped aggregate)
  v_entitled := v_company.entitlement_daily IS NOT NULL AND v_company.revoked_at IS NULL;
  v_company_allow := CASE WHEN NOT v_entitled THEN 0
                          WHEN coalesce(v_company.suspended, false) THEN 0
                          ELSE least(v_sum, v_company.entitlement_daily)::integer END;

  SELECT EXISTS (SELECT 1 FROM public.salesnav_member_owner o
                  WHERE o.member_id = p_member_id AND o.organization_id = p_organization_id) INTO v_owned;
  SELECT a.daily_allocation, a.suspended INTO v_acct
    FROM public.salesnav_account_allowance a
   WHERE a.organization_id = p_organization_id AND a.member_id = p_member_id
     AND a.provider = 'linkedin' AND a.product = 'sales_navigator';
  -- G-3: eligible ONLY with a seat-evidence record that is unrevoked and unexpired NOW. A missing record, a NULL or
  -- other mechanism, a revoke or expires_at <= now() is INELIGIBLE (0).
  SELECT e.mechanism, e.expires_at, e.revoked_at INTO v_elig
    FROM public.salesnav_account_eligibility e
   WHERE e.organization_id = p_organization_id AND e.member_id = p_member_id
     AND e.provider = 'linkedin' AND e.product = 'sales_navigator';
  -- [060] the attestation's TPIG acceptance, for a company_admin_seat_attestation record only
  SELECT EXISTS (SELECT 1 FROM public.consent_records c
              WHERE c.id = e.tpig_consent_record_id AND c.organization_id = e.organization_id
                AND c.capability = 'tpig_provider_agreement' AND c.platform = 'tpig:salesnav:linkedin_sales_navigator'
                AND c.revoked_at IS NULL AND c.consent_version = e.agreement_version
                AND c.metadata ->> 'agreement_status' = 'approved') INTO v_attest_ok
    FROM public.salesnav_account_eligibility e
   WHERE e.organization_id = p_organization_id AND e.member_id = p_member_id
     AND e.provider = 'linkedin' AND e.product = 'sales_navigator' AND e.mechanism = 'company_admin_seat_attestation';
  v_cat := CASE WHEN v_elig.mechanism IS DISTINCT FROM 'super_admin_seat_evidence'
                     AND v_elig.mechanism IS DISTINCT FROM 'company_admin_seat_attestation' THEN 'unverified'      -- [060] two mechanisms
                WHEN v_elig.revoked_at IS NOT NULL THEN 'unverified'
                WHEN v_elig.expires_at IS NULL OR v_elig.expires_at <= now() THEN 'expired'
                WHEN v_elig.mechanism = 'company_admin_seat_attestation' AND v_attest_ok IS NOT TRUE THEN 'lapsed'   -- [060]
                ELSE 'verified' END;

  IF NOT v_owned THEN v_refusal := 'not_owner';
  ELSIF NOT v_entitled THEN v_refusal := 'company_not_entitled';
  ELSIF coalesce(v_company.suspended, false) THEN v_refusal := 'company_suspended';
  ELSIF coalesce(v_acct.suspended, false) THEN v_refusal := 'account_suspended';
  ELSIF v_cat = 'expired' THEN v_refusal := 'eligibility_expired';
  ELSIF v_cat = 'lapsed' THEN v_refusal := 'attestation_agreement_lapsed';                               -- [060]
  ELSIF v_cat <> 'verified' THEN v_refusal := 'not_eligible';
  END IF;
  v_member := CASE WHEN v_refusal IS NOT NULL THEN 0
                   ELSE least(coalesce(v_acct.daily_allocation, v_sn_default), v_sn_max, 200) END;

  RETURN QUERY SELECT v_cat, v_member, v_company_allow, CASE WHEN v_entitled THEN v_company.entitlement_daily END, v_refusal;
END
$fn$;

-- POSTCONDITIONS (each RAISEs, naming the input; both directions) ---------------------------------------------------
DO $post$
DECLARE
  v_fn oid; v_idx oid; v_old text; v_new text; v_want text; v_got text; v_drift text; v_n integer;
  c_old_tail constant text := $old$    END IF;
    RAISE;
END$old$;
  c_new_tail constant text := $new$    END IF;
    -- 20270316000100: a LIVE acceptance of this version and text already exists under ANOTHER key (the same key
    -- replayed just above): the once-per-version index refused the second one. TP410, never a bare 23505.
    DECLARE
      v_constraint text;
    BEGIN
      GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
      IF v_constraint = 'uq_consent_tpig_live_version' THEN
        RAISE EXCEPTION 'tpig_record_acceptance: already_accepted_current_version' USING ERRCODE = 'TP410';
      END IF;
    END;
    RAISE;
END$new$;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);

  -- 1. the index: exactly this definition, unique, valid, ready; the only index added to consent_records
  v_idx := to_regclass('public.uq_consent_tpig_live_version');
  IF v_idx IS NULL THEN
    RAISE EXCEPTION 'TPIG100 postcondition: index public.uq_consent_tpig_live_version is missing';
  END IF;
  SELECT replace(pg_get_indexdef(i.indexrelid), ' ON public.consent_records ', ' ON consent_records ') INTO v_got
    FROM pg_index i WHERE i.indexrelid = v_idx AND i.indrelid = 'public.consent_records'::regclass
     AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive;
  IF v_got IS NULL THEN
    RAISE EXCEPTION 'TPIG100 postcondition: uq_consent_tpig_live_version is not a unique, valid, ready index on public.consent_records';
  END IF;
  IF md5(v_got) IS DISTINCT FROM '01b6336bf0e93e56ac6ffc0967e56a9a' THEN
    RAISE EXCEPTION 'TPIG100 postcondition: uq_consent_tpig_live_version definition is % (md5 %), expected md5 01b6336bf0e93e56ac6ffc0967e56a9a', v_got, md5(v_got);
  END IF;
  SELECT coalesce(string_agg(i.indexrelid::regclass::text, ',' ORDER BY i.indexrelid::regclass::text), '') INTO v_got
    FROM pg_index i WHERE i.indrelid = 'public.consent_records'::regclass AND i.indexrelid <> v_idx;
  IF v_got IS DISTINCT FROM current_setting('tpig100.indexes', true) THEN
    RAISE EXCEPTION 'TPIG100 postcondition: the other indexes of public.consent_records changed: % (before %)', v_got, current_setting('tpig100.indexes', true);
  END IF;

  -- 2. the CHECK: present, validated, exactly this expression; the capability CHECK unchanged
  SELECT pg_get_constraintdef(c.oid) INTO v_got FROM pg_constraint c
   WHERE c.conrelid = 'public.consent_records'::regclass AND c.conname = 'consent_records_tpig_text_hash_chk'
     AND c.contype = 'c' AND c.convalidated;
  IF v_got IS NULL THEN
    RAISE EXCEPTION 'TPIG100 postcondition: CHECK consent_records_tpig_text_hash_chk is missing or not validated';
  END IF;
  IF md5(v_got) IS DISTINCT FROM '722fd23b727761c00acfe832632bdff4' THEN
    RAISE EXCEPTION 'TPIG100 postcondition: consent_records_tpig_text_hash_chk is % (md5 %), expected md5 722fd23b727761c00acfe832632bdff4', v_got, md5(v_got);
  END IF;
  IF (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c WHERE c.conrelid = 'public.consent_records'::regclass
       AND c.conname = 'consent_records_capability_check' AND c.convalidated) IS DISTINCT FROM current_setting('tpig100.capcheck_def', true) THEN
    RAISE EXCEPTION 'TPIG100 postcondition: consent_records_capability_check changed or is no longer validated';
  END IF;

  -- 3. the recorder: one function; prosrc = the pre-image with EXACTLY the one tail replaced; ACL / config / definer /
  --    signature / owner unchanged; the replay helper untouched
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'tpig_record_acceptance') <> 1 THEN
    RAISE EXCEPTION 'TPIG100 postcondition: expected exactly one public.tpig_record_acceptance';
  END IF;
  v_fn := to_regprocedure('public.tpig_record_acceptance(jsonb)');
  v_old := current_setting('tpig100.fn_src', true);
  SELECT p.prosrc INTO v_new FROM pg_proc p WHERE p.oid = v_fn;
  v_n := (length(v_old) - length(replace(v_old, c_old_tail, ''))) / length(c_old_tail);
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'TPIG100 postcondition: the pre-image tail (END IF; RAISE; END) occurs % times in the 002 body, expected 1', v_n;
  END IF;
  v_want := replace(v_old, c_old_tail, c_new_tail);
  IF v_new IS DISTINCT FROM v_want THEN
    RAISE EXCEPTION 'TPIG100 postcondition: tpig_record_acceptance body is not the pre-image with only the unique_violation tail replaced (md5 % vs expected %)', md5(v_new), md5(v_want);
  END IF;
  IF md5(v_new) IS DISTINCT FROM '35e9839e6f76508c832a1be1fe85dea6' THEN
    RAISE EXCEPTION 'TPIG100 postcondition: tpig_record_acceptance md5(prosrc) is %, expected the reviewed 35e9839e6f76508c832a1be1fe85dea6', md5(v_new);
  END IF;
  IF md5(v_old) IS NOT DISTINCT FROM md5(v_new) THEN
    RAISE EXCEPTION 'TPIG100 postcondition: tpig_record_acceptance body did not change';
  END IF;
  IF (SELECT coalesce(p.proacl::text, 'NULL') FROM pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM current_setting('tpig100.fn_acl', true) THEN
    RAISE EXCEPTION 'TPIG100 postcondition: tpig_record_acceptance proacl changed: % (pre-image %)',
      (SELECT coalesce(p.proacl::text, 'NULL') FROM pg_proc p WHERE p.oid = v_fn), current_setting('tpig100.fn_acl', true);
  END IF;
  IF (SELECT coalesce(p.proconfig::text, 'NULL') FROM pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM current_setting('tpig100.fn_config', true) THEN
    RAISE EXCEPTION 'TPIG100 postcondition: tpig_record_acceptance proconfig changed: % (pre-image %)',
      (SELECT coalesce(p.proconfig::text, 'NULL') FROM pg_proc p WHERE p.oid = v_fn), current_setting('tpig100.fn_config', true);
  END IF;
  IF (SELECT p.prosecdef::text FROM pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM current_setting('tpig100.fn_secdef', true) THEN
    RAISE EXCEPTION 'TPIG100 postcondition: tpig_record_acceptance prosecdef changed (pre-image %)', current_setting('tpig100.fn_secdef', true);
  END IF;
  IF (SELECT p.proargtypes::regtype[]::text || ':' || p.prorettype::regtype::text || ':' || p.proretset::text || ':'
             || p.provolatile::text || ':' || l.lanname::text || ':' || p.proowner::regrole::text
        FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = v_fn) IS DISTINCT FROM current_setting('tpig100.fn_sig', true) THEN
    RAISE EXCEPTION 'TPIG100 postcondition: tpig_record_acceptance signature / volatility / language / owner changed (pre-image %)', current_setting('tpig100.fn_sig', true);
  END IF;
  IF (SELECT md5(replace(p.prosrc, E'\r', '')) FROM pg_proc p
       WHERE p.oid = to_regprocedure('public.tpig_acceptance_replay(uuid, uuid, uuid, text, text, text, text, uuid, text, text, text, text)'))
     IS DISTINCT FROM current_setting('tpig100.replay_md5', true) THEN
    RAISE EXCEPTION 'TPIG100 postcondition: tpig_acceptance_replay changed';
  END IF;

  -- 4. no trigger added, removed or changed on consent_records / integration_agreement_documents
  SELECT string_agg(coalesce(a.relid::regclass::text || '.' || a.tgname, b.relid::regclass::text || '.' || b.tgname), ', ') INTO v_drift
    FROM _tpig100_trigger_preimage a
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
    RAISE EXCEPTION 'TPIG100 postcondition: trigger(s) added, removed or changed during this migration: %', v_drift;
  END IF;

  RAISE NOTICE 'TPIG100: uq_consent_tpig_live_version + consent_records_tpig_text_hash_chk (validated) in place; tpig_record_acceptance raises TP410 on that index; proacl / proconfig / prosecdef / signature unchanged; triggers unchanged.';
END
$post$;

-- POSTCONDITIONS: salesnav_allowance_limits = the pre-image with exactly the two option-(a) replacements ------------
DO $limits_post$
DECLARE
  v_fn oid := to_regprocedure('public.salesnav_allowance_limits(uuid, text)');
  v_old text; v_new text; v_want text; v_na integer; v_nb integer;
  c_old_a constant text := $old_a$          -- [060] a Company Admin attestation counts only while its TPIG acceptance is the company's ACTIVE, NEWEST
          -- acceptance of an APPROVED Sales Navigator agreement at the attested version (withdrawn / superseded -> lapsed)
          OR (e.mechanism = 'company_admin_seat_attestation' AND EXISTS (SELECT 1 FROM public.consent_records c
              WHERE c.id = e.tpig_consent_record_id AND c.organization_id = e.organization_id
                AND c.capability = 'tpig_provider_agreement' AND c.platform = 'tpig:salesnav:linkedin_sales_navigator'
                AND c.revoked_at IS NULL AND c.consent_version = e.agreement_version
                AND c.metadata ->> 'agreement_status' = 'approved'
                AND NOT EXISTS (SELECT 1 FROM public.consent_records n
                                 WHERE n.organization_id = c.organization_id AND n.capability = c.capability
                                   AND n.platform = c.platform AND n.granted_at > c.granted_at))))$old_a$;
  c_new_a constant text := $new_a$          -- [060; rule changed by 20270316000100, owner option (a)] a Company Admin attestation counts while its TPIG
          -- acceptance is LIVE (not withdrawn), APPROVED and at the attested version - newest row or not. Whether that
          -- text is still the CURRENT one is checked by the Node seat-evidence adapter before any reservation
          OR (e.mechanism = 'company_admin_seat_attestation' AND EXISTS (SELECT 1 FROM public.consent_records c
              WHERE c.id = e.tpig_consent_record_id AND c.organization_id = e.organization_id
                AND c.capability = 'tpig_provider_agreement' AND c.platform = 'tpig:salesnav:linkedin_sales_navigator'
                AND c.revoked_at IS NULL AND c.consent_version = e.agreement_version
                AND c.metadata ->> 'agreement_status' = 'approved')))$new_a$;
  c_old_b constant text := $old_b$                AND c.metadata ->> 'agreement_status' = 'approved'
                AND NOT EXISTS (SELECT 1 FROM public.consent_records n
                                 WHERE n.organization_id = c.organization_id AND n.capability = c.capability
                                   AND n.platform = c.platform AND n.granted_at > c.granted_at)) INTO v_attest_ok$old_b$;
  c_new_b constant text := $new_b$                AND c.metadata ->> 'agreement_status' = 'approved') INTO v_attest_ok$new_b$;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);
  IF v_fn IS NULL OR (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                       WHERE n.nspname = 'public' AND p.proname = 'salesnav_allowance_limits') <> 1 THEN
    RAISE EXCEPTION 'TPIG100 postcondition: expected exactly one public.salesnav_allowance_limits(uuid, text)';
  END IF;
  v_old := current_setting('tpig100.limits_src', true);
  SELECT p.prosrc INTO v_new FROM pg_proc p WHERE p.oid = v_fn;
  v_na := (length(v_old) - length(replace(v_old, c_old_a, ''))) / length(c_old_a);
  v_nb := (length(v_old) - length(replace(v_old, c_old_b, ''))) / length(c_old_b);
  IF v_na <> 1 OR v_nb <> 1 THEN
    RAISE EXCEPTION 'TPIG100 postcondition: the two salesnav_allowance_limits snippets occur %/% times in the 060 body, expected 1/1', v_na, v_nb;
  END IF;
  v_want := replace(replace(v_old, c_old_a, c_new_a), c_old_b, c_new_b);
  IF v_new IS DISTINCT FROM v_want THEN
    RAISE EXCEPTION 'TPIG100 postcondition: salesnav_allowance_limits body is not the 060 pre-image with only the two option-(a) replacements (md5 % vs expected %)', md5(v_new), md5(v_want);
  END IF;
  IF md5(v_new) IS DISTINCT FROM 'cd88bb2cd8ef6a952f2438b4141800a5' THEN
    RAISE EXCEPTION 'TPIG100 postcondition: salesnav_allowance_limits md5(prosrc) is %, expected the reviewed cd88bb2cd8ef6a952f2438b4141800a5', md5(v_new);
  END IF;
  IF position('n.granted_at > c.granted_at' IN v_new) > 0 THEN
    RAISE EXCEPTION 'TPIG100 postcondition: salesnav_allowance_limits still carries the "newest row" condition';
  END IF;
  IF (SELECT pg_get_function_identity_arguments(p.oid) || ' -> ' || pg_get_function_result(p.oid) FROM pg_proc p WHERE p.oid = v_fn)
     IS DISTINCT FROM current_setting('tpig100.limits_sig', true) THEN
    RAISE EXCEPTION 'TPIG100 postcondition: salesnav_allowance_limits signature / OUT params changed (pre-image %)', current_setting('tpig100.limits_sig', true);
  END IF;
  IF (SELECT coalesce(p.proacl::text, 'NULL') || ' ' || coalesce(p.proconfig::text, 'NULL') || ' ' || p.prosecdef::text || ' '
             || p.provolatile::text || ' ' || p.proowner::regrole::text FROM pg_proc p WHERE p.oid = v_fn)
     IS DISTINCT FROM current_setting('tpig100.limits_meta', true) THEN
    RAISE EXCEPTION 'TPIG100 postcondition: salesnav_allowance_limits proacl / proconfig / prosecdef / provolatile / owner changed (pre-image %)',
      current_setting('tpig100.limits_meta', true);
  END IF;
  RAISE NOTICE 'TPIG100: salesnav_allowance_limits = the 060 body with only the "newest row" condition dropped (option (a)); signature, proacl, proconfig, prosecdef, provolatile, owner unchanged.';
END
$limits_post$;

COMMIT;
