-- ============================================================================
-- extension_sessions.product: which extension PACKAGE a heartbeat comes from
-- (version 20270315000030)
-- prepared 2026-11-28 (Runtime Control Tower, Agent E) · NOT APPLIED ANYWHERE
-- ============================================================================
--
-- WHY. The Control Tower chooses the Chrome extension for a Sales Navigator run
-- only when a LIVE session of the 'salesnav' package exists for a user bound to
-- the run's LinkedIn member (salesNavEngineSelection.extensionSessionsPresence).
-- The heartbeat registry (extension_sessions.last_seen, written by
-- pages/api/extension/commands.ts and now by the Sales Navigator routes) did not
-- record WHICH package the session was redeemed for, so no session could ever
-- be proven 'salesnav' and the extension was never chosen. The product is
-- already bound into the SIGNED session token (extensionSessionService.ts,
-- ExtensionSessionPayload.product); this column records it on the EXISTING
-- heartbeat row. No new table, no new registry.
--
-- WHAT CHANGES
--   1. ADD COLUMN IF NOT EXISTS product text (nullable). NULL = a legacy session
--      (combined build / pre-split) - exactly today's rows, none is rewritten.
--   2. CHECK extension_sessions_product_check: NULL or one of the server's
--      EXTENSION_PRODUCTS ('salesnav', 'linkedin_engagement'). A value the
--      server cannot have issued is refused at the database.
--   3. Index (org_id, product, last_seen DESC) for the presence read
--      (org-scoped, product-scoped, most recent first).
--   4. Grants: NONE added. The new column inherits the table's privileges;
--      20270111000002 removed every client privilege on extension_sessions and
--      service_role (BYPASSRLS) is the only writer. RLS and its policies are
--      untouched. The postcondition proves the column widens nothing.
--   5. Postconditions (count-only messages).
--
-- DEPLOY ORDER. The code tolerates the column being absent: the heartbeat
-- falls back to today's write and the presence read to today's select (product
-- unknown -> never 'salesnav'), so code may ship before this is applied.
-- Rollback: rollbacks/extension_sessions_product_rollback.sql.
-- ============================================================================

BEGIN;
-- K3 (Agent F, 2026-11-29): bound every lock wait and every statement, so an apply never queues behind live
-- traffic for long (ACCESS EXCLUSIVE waiters block every later reader). SET LOCAL ends with this transaction,
-- so re-running the file is unaffected (idempotence unchanged).
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

DO $preflight$
BEGIN
  IF to_regclass('public.extension_sessions') IS NULL THEN
    RAISE EXCEPTION 'ESP preflight: public.extension_sessions is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'extension_sessions' AND column_name = 'last_seen') THEN
    RAISE EXCEPTION 'ESP preflight: extension_sessions.last_seen (the heartbeat) is missing - refusing to build on an unknown shape';
  END IF;
END
$preflight$;

ALTER TABLE public.extension_sessions ADD COLUMN IF NOT EXISTS product text;

ALTER TABLE public.extension_sessions DROP CONSTRAINT IF EXISTS extension_sessions_product_check;
ALTER TABLE public.extension_sessions ADD CONSTRAINT extension_sessions_product_check
  CHECK (product IS NULL OR product = ANY (ARRAY['salesnav'::text, 'linkedin_engagement'::text]));

CREATE INDEX IF NOT EXISTS idx_extension_sessions_org_product_last_seen
  ON public.extension_sessions USING btree (org_id, product, last_seen DESC);

COMMENT ON COLUMN public.extension_sessions.product IS
  'The extension package the heartbeating session was redeemed for (from the signed session token). NULL = legacy session. Written by the heartbeat (backend/services/extensionHeartbeat.ts); read by the Control Tower presence port.';

DO $verify$
DECLARE
  v_type text;
  v_def text;
  v_n int;
  r text;
  p text;
BEGIN
  SELECT data_type INTO v_type FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'extension_sessions' AND column_name = 'product';
  IF v_type IS DISTINCT FROM 'text' THEN
    RAISE EXCEPTION 'ESP postcondition: extension_sessions.product must be text, found %', coalesce(v_type, '<missing>');
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'extension_sessions' AND column_name = 'product' AND is_nullable <> 'YES') THEN
    RAISE EXCEPTION 'ESP postcondition: extension_sessions.product must be nullable (NULL = legacy session)';
  END IF;

  SELECT pg_get_constraintdef(oid) INTO v_def FROM pg_constraint
   WHERE conrelid = 'public.extension_sessions'::regclass AND conname = 'extension_sessions_product_check';
  IF v_def IS NULL OR v_def NOT LIKE '%salesnav%' OR v_def NOT LIKE '%linkedin_engagement%' THEN
    RAISE EXCEPTION 'ESP postcondition: extension_sessions_product_check is missing or does not name both products';
  END IF;

  SELECT count(*) INTO v_n FROM pg_indexes
   WHERE schemaname = 'public' AND tablename = 'extension_sessions' AND indexname = 'idx_extension_sessions_org_product_last_seen';
  IF v_n <> 1 THEN RAISE EXCEPTION 'ESP postcondition: idx_extension_sessions_org_product_last_seen is missing'; END IF;

  -- RLS stays on (the table's own state; this migration never touches it)
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.extension_sessions'::regclass) THEN
    RAISE EXCEPTION 'ESP postcondition: RLS must stay enabled on extension_sessions';
  END IF;

  -- the column widens NOTHING: a client role holds a privilege on product only if it holds it on the table
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN CONTINUE; END IF;
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
      IF has_column_privilege(r, 'public.extension_sessions', 'product', p)
         AND NOT has_table_privilege(r, 'public.extension_sessions', p) THEN
        RAISE EXCEPTION 'ESP postcondition: % holds % on extension_sessions.product but not on the table', r, p;
      END IF;
    END LOOP;
  END LOOP;

  -- the writer can write it (service_role is the heartbeat writer)
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
      IF NOT has_column_privilege('service_role', 'public.extension_sessions', 'product', p) THEN
        RAISE EXCEPTION 'ESP postcondition: service_role must hold % on extension_sessions.product', p;
      END IF;
    END LOOP;
  END IF;

  SELECT count(*) INTO v_n FROM public.extension_sessions WHERE product IS NOT NULL;
  RAISE NOTICE 'ESP: extension_sessions.product verified (text, nullable, CHECK both products, index, RLS on, no client widening); rows with a product: %', v_n;
END
$verify$;

COMMIT;
