-- ROLLBACK for 20270315000001_reap_leases_never_fail_claimed.sql
-- Re-creates the 20260713_fix_reap_lease_returning.sql body verbatim (the repo
-- pre-image; confirm against the owner-approved prod read before use).
-- CREATE OR REPLACE without SET clears the pinned search_path (pre-image had none).
-- WARNING: restores R2 (claimed browser dispatches relabelled failed).
--
-- F-R2 (Agent F, 2026-11-29): one transaction, bounded locks, and a POSTCONDITION that proves the restored function
-- IS the pre-image - not just "a function of that name": the body md5 (CR-normalised) equals the 20260713 body as
-- replayed on local PG17 (bf2a0d9d9adcc1ec53a8b6404e14192d, C:/omnivyra-archive/tools/agentF/f-migration-proof.py
-- s0_reference_values); SECURITY DEFINER; no pinned config (the pre-image had none); returns jsonb; EXECUTE for
-- service_role and NOT for anon / authenticated / PUBLIC (CREATE OR REPLACE keeps the forward file's narrowed ACL;
-- a rollback never re-widens a privilege). D4 Q1 must show Production's body md5 equals the same value before this
-- file is relied on; if not, re-derive the body from Production and update the expected md5 here.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE OR REPLACE FUNCTION reap_community_ai_action_leases()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_reaped_pending      integer := 0;
  v_reaped_dispatched   integer := 0;
  v_reaped_executing    integer := 0;
  v_lease_cleared       integer := 0;
BEGIN
  -- Browser-dispatch rows whose lease expired before an ack.
  WITH reaped AS (
    UPDATE community_ai_actions
    SET    status                    = 'failed',
           execution_result           = jsonb_build_object(
             'source',       'lease_reaper',
             'error_code',   'DISPATCH_LEASE_EXPIRED',
             'error_message','No extension ack before dispatch_lease_expires_at.'
           ),
           execution_correlation_id  = COALESCE(execution_correlation_id, gen_random_uuid()),
           dispatch_lease_id          = NULL,
           dispatch_lease_expires_at  = NULL,
           dispatch_lease_holder_id   = NULL,
           dispatch_acknowledged_at   = NULL,
           updated_at                 = NOW()
    WHERE  status                    = 'pending'
      AND  execution_mode            = 'browser'
      AND  dispatch_lease_expires_at IS NOT NULL
      AND  dispatch_lease_expires_at < NOW()
    RETURNING id, organization_id, platform, action_type, execution_correlation_id, execution_mode
  )
  INSERT INTO community_ai_execution_metric_events (
    organization_id, action_id, correlation_id, event_type, platform, action_type, execution_mode, metadata
  )
  SELECT organization_id, id, execution_correlation_id, 'lease_expired', platform, action_type, execution_mode,
         jsonb_build_object('phase', 'pending')
  FROM   reaped;
  GET DIAGNOSTICS v_reaped_pending = ROW_COUNT;

  -- dispatched / acknowledged rows whose lease expired in-flight.
  WITH reaped AS (
    UPDATE community_ai_actions
    SET    status                    = 'failed',
           execution_result           = jsonb_build_object(
             'source',       'lease_reaper',
             'error_code',   'DISPATCH_LEASE_EXPIRED_IN_FLIGHT',
             'error_message','Lease expired while command was in-flight on extension.'
           ),
           execution_correlation_id  = COALESCE(execution_correlation_id, gen_random_uuid()),
           dispatch_lease_id          = NULL,
           dispatch_lease_expires_at  = NULL,
           dispatch_lease_holder_id   = NULL,
           dispatch_acknowledged_at   = NULL,
           updated_at                 = NOW()
    WHERE  status IN ('dispatched', 'acknowledged')
      AND  dispatch_lease_expires_at IS NOT NULL
      AND  dispatch_lease_expires_at < NOW()
    RETURNING id, organization_id, platform, action_type, execution_correlation_id, execution_mode, status AS prior_status
  )
  INSERT INTO community_ai_execution_metric_events (
    organization_id, action_id, correlation_id, event_type, platform, action_type, execution_mode, metadata
  )
  SELECT organization_id, id, execution_correlation_id, 'lease_expired', platform, action_type, execution_mode,
         jsonb_build_object('phase', 'in_flight', 'prior_status', prior_status)
  FROM   reaped;
  GET DIAGNOSTICS v_reaped_dispatched = ROW_COUNT;

  -- executing rows older than the per-mode timeout.
  WITH reaped AS (
    UPDATE community_ai_actions
    SET    status                   = 'failed',
           execution_result         = jsonb_build_object(
             'source',       'lease_reaper',
             'error_code',   'EXECUTING_TIMEOUT',
             'error_message','Row stuck in executing past per-mode timeout.',
             'execution_mode', COALESCE(execution_mode, 'unknown')
           ),
           execution_correlation_id = COALESCE(execution_correlation_id, gen_random_uuid()),
           updated_at               = NOW()
    WHERE  status = 'executing'
      AND  (
            (execution_mode = 'api'     AND updated_at < NOW() - INTERVAL '30 seconds')
         OR (execution_mode = 'browser' AND updated_at < NOW() - INTERVAL '90 seconds')
         OR (execution_mode = 'rpa'     AND updated_at < NOW() - INTERVAL '5 minutes')
         OR (execution_mode NOT IN ('api','browser','rpa') AND updated_at < NOW() - INTERVAL '2 minutes')
         OR (execution_mode IS NULL AND updated_at < NOW() - INTERVAL '2 minutes')
      )
    RETURNING id, organization_id, platform, action_type, execution_correlation_id, execution_mode
  )
  INSERT INTO community_ai_execution_metric_events (
    organization_id, action_id, correlation_id, event_type, platform, action_type, execution_mode, metadata
  )
  SELECT organization_id, id, execution_correlation_id, 'lease_expired', platform, action_type, execution_mode,
         jsonb_build_object('phase', 'executing_timeout')
  FROM   reaped;
  GET DIAGNOSTICS v_reaped_executing = ROW_COUNT;

  WITH cleared AS (
    UPDATE community_ai_actions
    SET    dispatch_lease_id         = NULL,
           dispatch_lease_expires_at = NULL,
           dispatch_lease_holder_id  = NULL,
           dispatch_acknowledged_at  = NULL
    WHERE  status IN ('executed', 'sent_unverified', 'failed', 'skipped', 'blocked')
      AND  (dispatch_lease_id IS NOT NULL
         OR dispatch_lease_expires_at IS NOT NULL
         OR dispatch_lease_holder_id IS NOT NULL
         OR dispatch_acknowledged_at IS NOT NULL)
    RETURNING 1
  )
  SELECT COUNT(*) INTO v_lease_cleared FROM cleared;

  RETURN jsonb_build_object(
    'reaped_pending',    v_reaped_pending,
    'reaped_dispatched', v_reaped_dispatched,
    'reaped_executing',  v_reaped_executing,
    'lease_cleared',     v_lease_cleared,
    'reaped_at',         NOW()
  );
END;
$$;

GRANT EXECUTE ON FUNCTION reap_community_ai_action_leases TO service_role;

DO $post$
DECLARE
  fn regprocedure := to_regprocedure('public.reap_community_ai_action_leases()');
  r record;
BEGIN
  IF fn IS NULL THEN RAISE EXCEPTION 'reaper rollback postcondition: public.reap_community_ai_action_leases() is missing'; END IF;
  SELECT md5(replace(p.prosrc, E'\r', '')) AS body_md5, p.prosecdef, p.proconfig, p.prorettype::regtype::text AS ret, p.proacl
    INTO r FROM pg_proc p WHERE p.oid = fn;
  IF r.body_md5 <> 'bf2a0d9d9adcc1ec53a8b6404e14192d' THEN
    RAISE EXCEPTION 'reaper rollback postcondition: body md5 % is not the 20260713 pre-image', r.body_md5;
  END IF;
  IF NOT r.prosecdef THEN RAISE EXCEPTION 'reaper rollback postcondition: not SECURITY DEFINER'; END IF;
  IF r.proconfig IS NOT NULL THEN RAISE EXCEPTION 'reaper rollback postcondition: proconfig % (pre-image had none)', r.proconfig; END IF;
  IF r.ret <> 'jsonb' THEN RAISE EXCEPTION 'reaper rollback postcondition: returns % (want jsonb)', r.ret; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') AND NOT has_function_privilege('service_role', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'reaper rollback postcondition: service_role cannot EXECUTE';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND has_function_privilege('anon', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'reaper rollback postcondition: anon can EXECUTE';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') AND has_function_privilege('authenticated', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'reaper rollback postcondition: authenticated can EXECUTE';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a WHERE p.oid = fn AND a.grantee = 0) THEN
    RAISE EXCEPTION 'reaper rollback postcondition: PUBLIC holds EXECUTE';
  END IF;
END
$post$;

COMMIT;
