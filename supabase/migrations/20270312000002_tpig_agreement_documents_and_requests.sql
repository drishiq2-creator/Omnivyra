-- 20270312000002 tpig_agreement_documents_and_requests
--
-- TPIG Phase B (owner directive, 2026-11-27). The ACCEPTANCE itself stays in the existing append-only consent ledger
-- (consent_records, 20270312000001). This migration adds only what Phase A proved does not exist:
--
--   1. integration_agreement_documents - the WRITE-ONCE documentary record of an acceptance: the exact accepted text,
--      its sha256, the signer, the legal company name, the authority declaration and the (later) private-storage
--      reference of the rendered PDF. One row per consent_records row. Append-only by trigger: after insert, ONLY
--      the one-way render transition (storage_path / document_sha256 / rendered_at from NULL to a value, once) is
--      allowed; DELETE always raises. Withdrawal never touches this table (it is revoked_at on consent_records).
--   2. integration_agreement_requests - the WORKFLOW row when an employee who may not accept routes a provider
--      agreement to the company's admins (D-2). Mutable status (a workflow, not evidence); one pending per
--      (company, provider).
--   3. public.tpig_record_acceptance(jsonb) - ONE transaction for consent row + document row, with the authority
--      check (active COMPANY_ADMIN / ADMIN of THAT company) repeated inside the database, and idempotency by
--      (organization_id, idempotency_key). service_role only.
--   4. The private storage bucket 'integration-agreements' (no client read/write/list; the app signs short URLs
--      after its own tenant check).
--
-- STORAGE POLICY STEP IS CONDITIONAL (2026-12-05, Production blocker found by the CT's read-only catalog reads):
-- on Production storage.objects is owned by supabase_storage_admin and the apply role (postgres) neither is a member
-- nor has USAGE of it, so CREATE POLICY / DROP POLICY on storage.objects fails ("must be owner") and used to roll the
-- WHOLE migration back. The RESTRICTIVE client-deny policy is defence in depth only: with RLS ON and no permissive
-- client policy, storage.objects already denies anon/authenticated every row. So the policy step runs only when the
-- applying role holds the owner's privileges (pg_has_role(current_user, owner, 'USAGE')) or is a superuser; otherwise
-- it is SKIPPED with a NOTICE, and the postcondition REFUSES the apply unless storage.objects has RLS ON and NO
-- permissive policy for anon / authenticated / PUBLIC (so the new bucket is never left exposed).
--
-- Nothing here reads, changes or deletes an existing row. RLS is enabled with NO policy and anon/authenticated have
-- no privilege: only the service role (the API layer, after its tenant + role checks) reaches these tables.
--
-- ROLLBACK: rollbacks/tpig_agreement_documents_and_requests_rollback.sql - valid ONLY while both tables are empty
-- (it refuses otherwise: documents are evidence).
-- APPLIED STATUS: never applied anywhere. LOCAL / disposable databases only.

BEGIN;
-- K3 (Agent F, 2026-11-29): bound every lock wait and every statement, so an apply never queues behind live
-- traffic for long (ACCESS EXCLUSIVE waiters block every later reader). SET LOCAL ends with this transaction,
-- so re-running the file is unaffected (idempotence unchanged).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

DO $pre$
BEGIN
  IF to_regclass('public.consent_records') IS NULL OR to_regclass('public.companies') IS NULL THEN
    RAISE EXCEPTION 'tpig documents precondition: consent_records and companies must exist';
  END IF;
END
$pre$;

CREATE TABLE IF NOT EXISTS public.integration_agreement_documents (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id        uuid NOT NULL REFERENCES public.companies(id),
  consent_record_id      uuid NOT NULL UNIQUE REFERENCES public.consent_records(id),
  agreement_kind         text NOT NULL CHECK (agreement_kind IN ('general', 'provider')),
  provider_key           text NULL,
  integration_name       text NULL,
  -- The third-party platform's display name AS ACCEPTED (review nit): the document never depends on today's catalogue.
  provider_display_name  text NULL CHECK (provider_display_name IS NULL OR length(provider_display_name) BETWEEN 1 AND 300),
  agreement_id           text NOT NULL CHECK (length(agreement_id) BETWEEN 1 AND 200),
  agreement_version      text NOT NULL CHECK (length(agreement_version) BETWEEN 1 AND 200),
  -- Only an APPROVED agreement can ever be accepted (review SF-2): a draft can never become documentary evidence.
  agreement_status       text NOT NULL CHECK (agreement_status = 'approved'),
  accepted_text          text NOT NULL CHECK (length(accepted_text) > 0),
  text_sha256            text NOT NULL CHECK (text_sha256 ~ '^[0-9a-f]{64}$'),
  accepted_scopes        jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(accepted_scopes) = 'array'),
  declarations           jsonb NULL CHECK (declarations IS NULL OR jsonb_typeof(declarations) = 'object'),
  accepted_by            uuid NOT NULL,
  accepted_by_name       text NOT NULL CHECK (length(accepted_by_name) BETWEEN 1 AND 300),
  accepted_by_role       text NOT NULL CHECK (accepted_by_role IN ('COMPANY_ADMIN')),
  legal_company_name     text NOT NULL CHECK (length(btrim(legal_company_name)) BETWEEN 1 AND 300),
  authority_declaration  text NOT NULL CHECK (length(authority_declaration) > 0),
  accepted_at            timestamptz NOT NULL,
  accepted_timezone      text NOT NULL CHECK (length(accepted_timezone) BETWEEN 1 AND 100),
  idempotency_key        text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 300),
  storage_bucket         text NULL,
  storage_path           text NULL,
  document_sha256        text NULL CHECK (document_sha256 IS NULL OR document_sha256 ~ '^[0-9a-f]{64}$'),
  rendered_at            timestamptz NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT integration_agreement_documents_kind_provider CHECK (
    (agreement_kind = 'general' AND provider_key IS NULL AND declarations IS NOT NULL)
    OR (agreement_kind = 'provider' AND provider_key IS NOT NULL AND length(provider_key) BETWEEN 3 AND 200 AND declarations IS NULL)
  ),
  CONSTRAINT integration_agreement_documents_render_together CHECK (
    (storage_path IS NULL AND document_sha256 IS NULL AND rendered_at IS NULL AND storage_bucket IS NULL)
    OR (storage_path IS NOT NULL AND document_sha256 IS NOT NULL AND rendered_at IS NOT NULL AND storage_bucket IS NOT NULL)
  ),
  CONSTRAINT integration_agreement_documents_idem UNIQUE (organization_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_iad_org_created ON public.integration_agreement_documents (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_iad_org_provider ON public.integration_agreement_documents (organization_id, provider_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_iad_unrendered ON public.integration_agreement_documents (created_at) WHERE storage_path IS NULL;

CREATE OR REPLACE FUNCTION public.integration_agreement_documents_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'integration_agreement_documents is append-only; documents are never deleted';
  END IF;
  -- UPDATE: only the one-way render transition, once, and nothing else.
  IF OLD.storage_path IS NOT NULL THEN
    RAISE EXCEPTION 'integration_agreement_documents is append-only; the rendered document is already recorded';
  END IF;
  IF NEW.storage_path IS NULL
     OR (to_jsonb(NEW) - ARRAY['storage_bucket','storage_path','document_sha256','rendered_at'])
        IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['storage_bucket','storage_path','document_sha256','rendered_at']) THEN
    RAISE EXCEPTION 'integration_agreement_documents is append-only; only the one-way render reference may be set after insert';
  END IF;
  RETURN NEW;
END
$fn$;

DROP TRIGGER IF EXISTS integration_agreement_documents_append_only ON public.integration_agreement_documents;
CREATE TRIGGER integration_agreement_documents_append_only
  BEFORE UPDATE OR DELETE ON public.integration_agreement_documents
  FOR EACH ROW EXECUTE FUNCTION public.integration_agreement_documents_append_only();

-- TRUNCATE bypasses row triggers (review B-2): a statement-level trigger refuses it.
CREATE OR REPLACE FUNCTION public.integration_agreement_documents_no_truncate()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION 'integration_agreement_documents is append-only; TRUNCATE is refused';
END
$fn$;

DROP TRIGGER IF EXISTS integration_agreement_documents_no_truncate ON public.integration_agreement_documents;
CREATE TRIGGER integration_agreement_documents_no_truncate
  BEFORE TRUNCATE ON public.integration_agreement_documents
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_agreement_documents_no_truncate();

REVOKE ALL ON FUNCTION public.integration_agreement_documents_append_only() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.integration_agreement_documents_no_truncate() FROM PUBLIC;

CREATE TABLE IF NOT EXISTS public.integration_agreement_requests (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id    uuid NOT NULL REFERENCES public.companies(id),
  provider_key       text NOT NULL CHECK (length(provider_key) BETWEEN 3 AND 200),
  requested_by       uuid NOT NULL,
  requested_at       timestamptz NOT NULL DEFAULT now(),
  note               text NULL CHECK (note IS NULL OR length(note) <= 1000),
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled')),
  resolved_by        uuid NULL,
  resolved_at        timestamptz NULL,
  consent_record_id  uuid NULL REFERENCES public.consent_records(id),
  CONSTRAINT integration_agreement_requests_resolution CHECK (
    (status = 'pending' AND resolved_by IS NULL AND resolved_at IS NULL AND consent_record_id IS NULL)
    OR (status = 'accepted' AND resolved_by IS NOT NULL AND resolved_at IS NOT NULL AND consent_record_id IS NOT NULL)
    OR (status IN ('declined', 'cancelled') AND resolved_by IS NOT NULL AND resolved_at IS NOT NULL AND consent_record_id IS NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_iar_one_pending ON public.integration_agreement_requests (organization_id, provider_key)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_iar_org_requested ON public.integration_agreement_requests (organization_id, requested_at DESC);

ALTER TABLE public.integration_agreement_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_agreement_requests ENABLE ROW LEVEL SECURITY;
-- Default privileges give service_role ALL on new public tables, so a GRANT alone narrows nothing (review B-2):
-- revoke everything first, then grant exactly what the app needs. No DELETE / TRUNCATE for anyone but the owner.
REVOKE ALL ON public.integration_agreement_documents FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.integration_agreement_requests FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.integration_agreement_documents TO service_role;
GRANT SELECT, INSERT, UPDATE ON public.integration_agreement_requests TO service_role;

-- Replay answer for a repeated idempotency key: the stored acceptance ONLY if it is the same acceptance; else TP409.
CREATE OR REPLACE FUNCTION public.tpig_acceptance_replay(
  e_consent uuid, e_doc uuid, e_user uuid, e_kind text, e_provider text, e_agreement_id text, e_version text,
  p_user uuid, p_kind text, p_provider text, p_agreement_id text, p_version text)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF e_user IS DISTINCT FROM p_user OR e_kind IS DISTINCT FROM p_kind
     OR e_provider IS DISTINCT FROM p_provider OR e_agreement_id IS DISTINCT FROM p_agreement_id
     OR e_version IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'tpig_record_acceptance: idempotency key already used for a different acceptance' USING ERRCODE = 'TP409';
  END IF;
  RETURN jsonb_build_object('replayed', true, 'consent_record_id', e_consent, 'document_id', e_doc,
                            'agreement_id', e_agreement_id, 'agreement_version', e_version);
END
$fn$;
REVOKE ALL ON FUNCTION public.tpig_acceptance_replay(uuid, uuid, uuid, text, text, text, text, uuid, text, text, text, text) FROM PUBLIC;

-- ONE transaction for the acceptance: consent row + document row. The caller (integrationAgreementLedger.ts) has
-- already verified the shown version/hash, the approved status and the admin role; the role is checked AGAIN here so
-- no caller can record an acceptance for a user who is not an active admin of THAT company.
-- Returns {replayed:boolean, consent_record_id, document_id}. A repeated idempotency key returns the FIRST acceptance.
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

REVOKE ALL ON FUNCTION public.tpig_record_acceptance(jsonb) FROM PUBLIC;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.tpig_record_acceptance(jsonb) FROM anon';
    EXECUTE 'REVOKE ALL ON FUNCTION public.tpig_acceptance_replay(uuid, uuid, uuid, text, text, text, text, uuid, text, text, text, text) FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.tpig_record_acceptance(jsonb) FROM authenticated';
    EXECUTE 'REVOKE ALL ON FUNCTION public.tpig_acceptance_replay(uuid, uuid, uuid, text, text, text, text, uuid, text, text, text, text) FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.tpig_record_acceptance(jsonb) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.tpig_acceptance_replay(uuid, uuid, uuid, text, text, text, text, uuid, text, text, text, text) TO service_role';
  END IF;
END
$grants$;

-- Private bucket for rendered agreement PDFs (pattern: 20270111000004 media_h3). No client access at all: the app
-- uploads with the service role (upsert:false, content-hash path) and signs a short URL only after its tenant check.
DO $bucket$
DECLARE
  v_owner oid;
  v_can_policy boolean;
BEGIN
  IF to_regclass('storage.buckets') IS NULL OR to_regclass('storage.objects') IS NULL THEN
    RAISE NOTICE 'tpig: storage schema not present; bucket not created';
    RETURN;
  END IF;
  INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  VALUES ('integration-agreements', 'integration-agreements', false, 10485760, ARRAY['application/pdf'])
  ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = EXCLUDED.file_size_limit,
                                 allowed_mime_types = EXCLUDED.allowed_mime_types;
  -- Policy DDL on storage.objects needs the OWNER's privileges (both CREATE and DROP POLICY, even IF EXISTS).
  SELECT c.relowner INTO v_owner FROM pg_class c WHERE c.oid = to_regclass('storage.objects');
  v_can_policy := pg_has_role(current_user, v_owner, 'USAGE') OR EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = current_user AND r.rolsuper);
  IF v_can_policy THEN
    EXECUTE 'DROP POLICY IF EXISTS tpig_agreements_deny_client_all ON storage.objects';
    EXECUTE $p$
      CREATE POLICY tpig_agreements_deny_client_all ON storage.objects
        AS RESTRICTIVE FOR ALL TO anon, authenticated
        USING (bucket_id <> 'integration-agreements')
        WITH CHECK (bucket_id <> 'integration-agreements')
    $p$;
  ELSE
    RAISE NOTICE 'tpig: % does not hold the privileges of storage.objects owner %; the restrictive client-deny policy on storage.objects is SKIPPED (defence in depth only - RLS default-deny is verified by the postcondition)',
      current_user, v_owner::regrole;
  END IF;
END
$bucket$;

DO $post$
BEGIN
  IF (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.integration_agreement_documents'::regclass) IS NOT TRUE
     OR (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.integration_agreement_requests'::regclass) IS NOT TRUE THEN
    RAISE EXCEPTION 'tpig documents postcondition: RLS is not enabled';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.integration_agreement_documents'::regclass
                  AND tgname = 'integration_agreement_documents_append_only' AND tgenabled IN ('O', 'A')) THEN
    RAISE EXCEPTION 'tpig documents postcondition: the append-only trigger is missing or disabled';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
     AND (has_table_privilege('authenticated', 'public.integration_agreement_documents', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_table_privilege('authenticated', 'public.integration_agreement_requests', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_function_privilege('authenticated', 'public.tpig_record_acceptance(jsonb)', 'EXECUTE')
          OR has_function_privilege('authenticated', 'public.tpig_acceptance_replay(uuid, uuid, uuid, text, text, text, text, uuid, text, text, text, text)', 'EXECUTE')) THEN
    RAISE EXCEPTION 'tpig documents postcondition: authenticated can reach a TPIG object';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')
     AND (has_table_privilege('anon', 'public.integration_agreement_documents', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_table_privilege('anon', 'public.integration_agreement_requests', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_function_privilege('anon', 'public.tpig_record_acceptance(jsonb)', 'EXECUTE')
          OR has_function_privilege('anon', 'public.tpig_acceptance_replay(uuid, uuid, uuid, text, text, text, text, uuid, text, text, text, text)', 'EXECUTE')) THEN
    RAISE EXCEPTION 'tpig documents postcondition: anon can reach a TPIG object';
  END IF;
  -- Both ways (review B-2): service_role can do exactly what the app needs, and can NEVER delete or truncate evidence.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role')
     AND (has_table_privilege('service_role', 'public.integration_agreement_documents', 'DELETE,TRUNCATE')
          OR has_table_privilege('service_role', 'public.integration_agreement_requests', 'DELETE,TRUNCATE')
          OR NOT has_table_privilege('service_role', 'public.integration_agreement_documents', 'SELECT')
          OR NOT has_table_privilege('service_role', 'public.integration_agreement_documents', 'INSERT')) THEN
    RAISE EXCEPTION 'tpig documents postcondition: service_role privileges are not exactly SELECT/INSERT/UPDATE';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.integration_agreement_documents'::regclass
                  AND tgname = 'integration_agreement_documents_no_truncate' AND tgenabled IN ('O', 'A')) THEN
    RAISE EXCEPTION 'tpig documents postcondition: the TRUNCATE trigger is missing or disabled';
  END IF;
  -- The private bucket is never left exposed to clients (G D3-1). The client-exposure predicate below is IDENTICAL to
  -- condition c4 of the package capture (CAPTURE-PREIMAGE-READONLY.sql), apart from current_user vs 'postgres'.
  -- NO STORAGE SCHEMA (the CI replay baseline, a plain local database): there is no bucket and nothing to expose, so
  -- the storage checks are skipped - exactly as the bucket/policy step above skips (origin/main behaviour). Every
  -- storage relation is named ONLY through to_regclass(): a literal 'storage.objects'::regclass is resolved when the
  -- statement is planned, whatever guard surrounds it, and fails where the schema is absent (PR #498 CI replay).
  IF to_regclass('storage.objects') IS NULL OR to_regclass('storage.buckets') IS NULL THEN
    RAISE NOTICE 'tpig documents postcondition: storage schema not present - the client-exposure checks are skipped (no bucket exists)';
  END IF;
  -- (b) A client role with BYPASSRLS ignores every policy, restrictive or not: refuse ALWAYS.
  IF to_regclass('storage.objects') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_roles cr WHERE cr.rolname IN ('anon', 'authenticated') AND cr.rolbypassrls) THEN
    RAISE EXCEPTION 'tpig documents postcondition: anon or authenticated has BYPASSRLS - storage.objects RLS cannot protect the new bucket; refusing';
  END IF;
  -- Without the restrictive deny policy (skipped above when the apply role cannot create it), storage.objects must
  -- default-deny clients: RLS ON and NO permissive policy that applies to PUBLIC, or to ANY role that anon or
  -- authenticated is a member of (directly or through inheritance - (a)); any such policy could match the new bucket.
  IF to_regclass('storage.objects') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = to_regclass('storage.objects')
                      AND p.polname = 'tpig_agreements_deny_client_all' AND NOT p.polpermissive) THEN
    IF (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = to_regclass('storage.objects')) IS NOT TRUE THEN
      RAISE EXCEPTION 'tpig documents postcondition: the deny policy was skipped and storage.objects RLS is OFF - the bucket would be readable by clients; refusing';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = to_regclass('storage.objects') AND p.polpermissive
                AND (0::oid = ANY (p.polroles)
                     OR EXISTS (SELECT 1 FROM pg_roles ro WHERE ro.oid = ANY (p.polroles)
                                 AND (pg_has_role('anon', ro.oid, 'MEMBER') OR pg_has_role('authenticated', ro.oid, 'MEMBER'))))) THEN
      RAISE EXCEPTION 'tpig documents postcondition: the deny policy was skipped and storage.objects has a PERMISSIVE policy for PUBLIC or for a role anon/authenticated inherits, which could match the new bucket; refusing (reconcile by hand)';
    END IF;
  END IF;
END
$post$;

COMMIT;
