-- ============================================================================
-- 20270316000030  extension_session_revocations  (EXTENSION-SESSION-REVOCATION-DESIGN.md; owner priority 1,
--                 2026-12-02: LOCAL implementation; registering, pushing and applying need SEPARATE owner approval)
--
-- Server-side revocation of the (stateless, signed) extension session tokens. Revocation is a WATERMARK:
-- "tokens issued before revoked_before are refused", per company, optionally narrowed to one user and/or one product
-- (NULL = every user / every product). requireExtensionAuth reads the strongest applicable watermark after the
-- signature check and before the membership check (backend/services/extensionSessionRevocation.ts).
--
--  - one row per (organization, user|ALL, product|ALL) (unique index over coalesced keys);
--  - revoke_extension_sessions(): ONE atomic upsert, FORWARD-ONLY (GREATEST - a later call never moves a watermark
--    back), records who / why, and in the same statement expires the matching extension_sessions heartbeat rows so
--    presence can no longer pick a revoked extension as a live engine (the 10-minute presence window);
--  - service_role only, RLS on, no DELETE (the history of revocations is kept).
-- Additive only: no existing table, column, constraint or grant is changed (extension_sessions rows are UPDATED by
-- the function, their schema is untouched).
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
BEGIN
  IF to_regclass('public.extension_session_revocations') IS NOT NULL
     OR to_regprocedure('public.revoke_extension_sessions(uuid, uuid, text, uuid, text)') IS NOT NULL THEN
    RAISE EXCEPTION 'ESR preflight: extension_session_revocations objects already exist - refusing to re-apply';
  END IF;
  IF to_regclass('public.extension_sessions') IS NULL THEN
    RAISE EXCEPTION 'ESR preflight: public.extension_sessions missing';
  END IF;
  -- G-3: the heartbeat expiry needs extension_sessions.product (20270315000030); without it every revoke would fail
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.extension_sessions'::regclass AND attname = 'product' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'ESR preflight: extension_sessions.product missing - apply 20270315000030 first';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.extension_session_revocations (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid        NOT NULL,
  user_id          uuid        NULL,          -- NULL = every user of the company
  product          text        NULL           -- NULL = every product
    CONSTRAINT esr_product_chk CHECK (product IS NULL OR product IN ('salesnav', 'linkedin_engagement')),
  revoked_before   timestamptz NOT NULL,
  revoked_by       uuid        NOT NULL,
  reason           text        NOT NULL CONSTRAINT esr_reason_chk CHECK (length(btrim(reason)) BETWEEN 1 AND 200),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS esr_one_per_scope
  ON public.extension_session_revocations (organization_id, coalesce(user_id, '00000000-0000-0000-0000-000000000000'::uuid), coalesce(product, '*'));
ALTER TABLE public.extension_session_revocations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.extension_session_revocations FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.extension_session_revocations TO service_role;

CREATE FUNCTION public.revoke_extension_sessions(
  p_organization_id uuid, p_user_id uuid, p_product text, p_revoked_by uuid, p_reason text
) RETURNS timestamptz
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $fn$
DECLARE v_at timestamptz := clock_timestamp(); v_out timestamptz;
BEGIN
  IF p_organization_id IS NULL OR p_revoked_by IS NULL THEN
    RAISE EXCEPTION 'ESR: organization and revoking user are required' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.extension_session_revocations (organization_id, user_id, product, revoked_before, revoked_by, reason)
  VALUES (p_organization_id, p_user_id, p_product, v_at, p_revoked_by, p_reason)
  ON CONFLICT (organization_id, coalesce(user_id, '00000000-0000-0000-0000-000000000000'::uuid), coalesce(product, '*'))
  DO UPDATE SET revoked_before = GREATEST(public.extension_session_revocations.revoked_before, EXCLUDED.revoked_before),
                revoked_by = EXCLUDED.revoked_by, reason = EXCLUDED.reason, updated_at = v_at
  RETURNING revoked_before INTO v_out;

  -- presence: a revoked extension is no longer a live engine (its heartbeat row expires now)
  -- G-2: a product-specific revoke also expires LEGACY product-less heartbeats (they can act as either product).
  -- G-4: valid_expiry requires expires_at > created_at; a row whose created_at is ahead of this clock gets the
  -- smallest valid expiry instead of aborting the whole revocation.
  UPDATE public.extension_sessions s
     SET expires_at = GREATEST(LEAST(coalesce(s.expires_at, v_at), v_at), coalesce(s.created_at, v_at) + interval '1 millisecond')
   WHERE s.org_id = p_organization_id
     AND (p_user_id IS NULL OR s.user_id = p_user_id)
     AND (p_product IS NULL OR s.product IS NULL OR s.product = p_product)
     AND s.expires_at > v_at;
  RETURN v_out;
END;
$fn$;
REVOKE ALL ON FUNCTION public.revoke_extension_sessions(uuid, uuid, text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.revoke_extension_sessions(uuid, uuid, text, uuid, text) TO service_role;

-- postconditions (both directions)
DO $$
DECLARE r text; p text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.extension_session_revocations', p) THEN
        RAISE EXCEPTION 'ESR postcondition: % has % on revocations', r, p;
      END IF;
    END LOOP;
    IF has_function_privilege(r, 'public.revoke_extension_sessions(uuid, uuid, text, uuid, text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'ESR postcondition: % can revoke', r;
    END IF;
  END LOOP;
  FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
    IF NOT has_table_privilege('service_role', 'public.extension_session_revocations', p) THEN
      RAISE EXCEPTION 'ESR postcondition: service_role lacks %', p;
    END IF;
  END LOOP;
  IF has_table_privilege('service_role', 'public.extension_session_revocations', 'DELETE') THEN
    RAISE EXCEPTION 'ESR postcondition: service_role can delete revocations (history must be kept)';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.revoke_extension_sessions(uuid, uuid, text, uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'ESR postcondition: service_role cannot revoke';
  END IF;
END $$;

COMMIT;
