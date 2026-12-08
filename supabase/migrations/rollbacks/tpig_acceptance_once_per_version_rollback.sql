-- ROLLBACK for 20270316000100_tpig_acceptance_once_per_version.sql
--
-- Drops uq_consent_tpig_live_version and consent_records_tpig_text_hash_chk, and restores
-- public.tpig_record_acceptance(jsonb) to the 20270312000002 text BYTE-EXACT (the CREATE OR REPLACE below is lines
-- 196-288 of 20270312000002_tpig_agreement_documents_and_requests.sql, copied verbatim). CREATE OR REPLACE keeps the
-- owner and proacl; the SET search_path clause is 002's, so proconfig is 002's. Postconditions: md5(prosrc) equals
-- the 002 / production pre-image 621a2a954ae229f0314e6e79c776adde, and proacl / proconfig / prosecdef / signature /
-- owner equal what they were before this rollback (= the pre-image 100 itself preserved).
-- It also restores public.salesnav_allowance_limits(uuid, text) to the 20270316000060 text BYTE-EXACT (060 lines
-- 203-314 verbatim, below): postcondition md5(prosrc) 5fcc843c4802147d8d39d30417c020f1 / length 7475 and
-- pg_get_functiondef md5 4b5d96fcd9e228f4ce488c8f10fbd788, with signature / proacl / proconfig / prosecdef /
-- provolatile / owner unchanged. The attestation then lapses again when its acceptance is not the newest row.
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

DO $limits_rb_pre$
DECLARE v_fn oid := to_regprocedure('public.salesnav_allowance_limits(uuid, text)');
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);
  IF (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM 'cd88bb2cd8ef6a952f2438b4141800a5' THEN
    RAISE EXCEPTION 'TPIG100 rollback: salesnav_allowance_limits is not the 100 body (md5 %) - 100 is not (fully) applied - nothing to roll back',
      coalesce((SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = v_fn), 'absent');
  END IF;
  PERFORM set_config('tpig100rb.limits_meta', (SELECT coalesce(p.proacl::text, 'NULL') || ' ' || coalesce(p.proconfig::text, 'NULL') || ' '
                                                      || p.prosecdef::text || ' ' || p.provolatile::text || ' ' || p.proowner::regrole::text
                                                 FROM pg_proc p WHERE p.oid = v_fn), true);
  PERFORM set_config('tpig100rb.limits_sig', (SELECT pg_get_function_identity_arguments(p.oid) || ' -> ' || pg_get_function_result(p.oid)
                                                FROM pg_proc p WHERE p.oid = v_fn), true);
END
$limits_rb_pre$;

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
  RAISE NOTICE 'TPIG100 rollback: index and CHECK dropped; tpig_record_acceptance restored byte-exact to 20270312000002 (md5 621a2a954ae229f0314e6e79c776adde); proacl / proconfig / prosecdef unchanged.';
END
$post$;

-- salesnav_allowance_limits: 20270316000060 lines 203-314, VERBATIM (the production pre-image)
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
          -- [060] a Company Admin attestation counts only while its TPIG acceptance is the company's ACTIVE, NEWEST
          -- acceptance of an APPROVED Sales Navigator agreement at the attested version (withdrawn / superseded -> lapsed)
          OR (e.mechanism = 'company_admin_seat_attestation' AND EXISTS (SELECT 1 FROM public.consent_records c
              WHERE c.id = e.tpig_consent_record_id AND c.organization_id = e.organization_id
                AND c.capability = 'tpig_provider_agreement' AND c.platform = 'tpig:salesnav:linkedin_sales_navigator'
                AND c.revoked_at IS NULL AND c.consent_version = e.agreement_version
                AND c.metadata ->> 'agreement_status' = 'approved'
                AND NOT EXISTS (SELECT 1 FROM public.consent_records n
                                 WHERE n.organization_id = c.organization_id AND n.capability = c.capability
                                   AND n.platform = c.platform AND n.granted_at > c.granted_at))))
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
                AND c.metadata ->> 'agreement_status' = 'approved'
                AND NOT EXISTS (SELECT 1 FROM public.consent_records n
                                 WHERE n.organization_id = c.organization_id AND n.capability = c.capability
                                   AND n.platform = c.platform AND n.granted_at > c.granted_at)) INTO v_attest_ok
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

DO $limits_rb_post$
DECLARE v_fn oid := to_regprocedure('public.salesnav_allowance_limits(uuid, text)');
BEGIN
  PERFORM set_config('search_path', 'pg_catalog', true);
  IF (SELECT md5(p.prosrc) || ' ' || length(p.prosrc)::text FROM pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM '5fcc843c4802147d8d39d30417c020f1 7475' THEN
    RAISE EXCEPTION 'TPIG100 rollback postcondition: salesnav_allowance_limits md5 / length is %, expected the 060 pre-image 5fcc843c4802147d8d39d30417c020f1 7475',
      (SELECT md5(p.prosrc) || ' ' || length(p.prosrc)::text FROM pg_proc p WHERE p.oid = v_fn);
  END IF;
  IF (SELECT md5(pg_get_functiondef(p.oid)) FROM pg_proc p WHERE p.oid = v_fn) IS DISTINCT FROM '4b5d96fcd9e228f4ce488c8f10fbd788' THEN
    RAISE EXCEPTION 'TPIG100 rollback postcondition: pg_get_functiondef(salesnav_allowance_limits) md5 is not the 060 pre-image 4b5d96fcd9e228f4ce488c8f10fbd788';
  END IF;
  IF (SELECT coalesce(p.proacl::text, 'NULL') || ' ' || coalesce(p.proconfig::text, 'NULL') || ' ' || p.prosecdef::text || ' '
             || p.provolatile::text || ' ' || p.proowner::regrole::text FROM pg_proc p WHERE p.oid = v_fn)
     IS DISTINCT FROM current_setting('tpig100rb.limits_meta', true)
     OR (SELECT pg_get_function_identity_arguments(p.oid) || ' -> ' || pg_get_function_result(p.oid) FROM pg_proc p WHERE p.oid = v_fn)
     IS DISTINCT FROM current_setting('tpig100rb.limits_sig', true) THEN
    RAISE EXCEPTION 'TPIG100 rollback postcondition: salesnav_allowance_limits signature / proacl / proconfig / prosecdef / provolatile / owner changed';
  END IF;
  RAISE NOTICE 'TPIG100 rollback: salesnav_allowance_limits restored byte-exact to 060 (md5 5fcc843c4802147d8d39d30417c020f1).';
END
$limits_rb_post$;

COMMIT;
