-- ============================================================================
-- reap_community_ai_action_leases(): never label a claimed dispatch 'failed'
-- (version 20270315000001)
-- prepared 2026-11-28 (owner 11-28 Workstream 5, R2) · NOT APPLIED ANYWHERE
-- ============================================================================
--
-- WHY (R2). The current definition (20260713_fix_reap_lease_returning.sql) sets
-- status = 'failed' on every status='pending' AND execution_mode='browser' row
-- whose dispatch lease expired. Every such row was CLAIMED: /api/extension/commands
-- sets the lease on hand-out, and dispatch_acknowledged_at is not even checked.
-- The extension may have sent the message and lost its result. 'failed' asserts
-- nothing was sent, and it releases the bulk in-flight guard
-- (bulkEngagementService: status='pending' + browser for the same target), so the
-- next bulk reply to that person dispatches a SECOND message.
--
-- The repo already defines the correct state for such a row
-- (engagementDispatchRecoveryService.listClaimedUnknownDispatches): it stays
-- status='pending' with its lease set, "claimed / delivery unknown", for an
-- operator decision. It is never re-offered (the hand-out offers only
-- dispatch_lease_id IS NULL), never re-claimed by the scheduler or the manual
-- route (same predicate), and it keeps the bulk guard closed.
--
-- WHAT CHANGES
--   * The 'pending'+'browser' expired-lease block no longer writes for an
--     EXTENSION claim. It only COUNTS those rows (claimed_unknown, a gauge: the
--     rows open right now, re-counted every call; never summed across calls).
--   * Review F-3(c): a 'pending'+'browser' row whose EXPIRED lease is held by a
--     SERVER claimant ('community_ai_scheduler' / 'community_ai_manual_execute')
--     and was never acknowledged is provably unsent and is RELEASED
--     (server_lease_released). Proof: the hand-out offers only rows with
--     dispatch_lease_id IS NULL, so no extension ever received it while the
--     server lease was set; a server claimant never sends on a browser row
--     (prepareBrowserDispatch has no side effect; an API attempt reaches
--     'browser' only through a fallback, which runs only after a definite
--     provider refusal; an API attempt that died mid-call leaves the row
--     execution_mode 'api', not 'browser'). Such a row is left behind only when
--     the claimant died between persisting the dispatch and releasing its own
--     lease; releasing it lets the intended dispatch reach the extension once.
--   * The 'dispatched'/'acknowledged' and 'executing' blocks are removed. The
--     production status CHECK (community_ai_actions_status_check: pending,
--     approved, executed, failed, skipped) makes those statuses impossible, so
--     they never matched; they also encoded the same "expired = failed" rule.
--   * reaped_pending / reaped_dispatched / reaped_executing stay in the result
--     (always 0) so the cron caller (backend/scheduler/cron.ts) is unchanged.
--   * The terminal-row lease cleanup is unchanged.
--   * SET search_path = public, pg_temp (SECURITY DEFINER hardening; it had none).
--
-- STATUS VOCABULARY: unchanged. No new status, no new table, no data rewrite.
-- Rows the OLD reaper already mislabelled 'failed' (execution_result.source =
-- 'lease_reaper') are NOT rewritten here; backend classifyPersistedCertainty()
-- reads them as outcome_unknown, and its callers act on that: the RPA retry gate
-- (rpaWorkerService.checkRpaRetryAuthorised: refused, terminal), the bulk
-- prior-send guard (bulkEngagementService.sendReply: no re-send to that target)
-- the actions list (pages/api/community-ai/actions.ts: outcome_unknown flag) and the
-- operator resolution (engagementDispatchRecoveryService.resolveOutcomeUnknownAction,
-- POST /api/super-admin/community-ai/resolve-outcome).
-- The prod count is a separate, owner-approved read (D4 query plan).
--
-- ACL. CREATE OR REPLACE keeps the existing ACL. The REVOKE/GRANT below restate
-- the 20261026000000 contract (no EXECUTE for PUBLIC/anon/authenticated;
-- service_role only) and the DO block proves it both ways.
--
-- ROLLBACK: rollbacks/reap_leases_never_fail_claimed_rollback.sql re-creates the
-- 20260713 body verbatim (that body is the production pre-image, unless the owner
-- -approved prod read in the D4 plan shows otherwise).
-- ============================================================================

CREATE OR REPLACE FUNCTION public.reap_community_ai_action_leases()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_claimed_unknown      integer := 0;
  v_lease_cleared        integer := 0;
  v_server_lease_released integer := 0;
BEGIN
  -- Review F-3(c): an expired, unacknowledged SERVER lease on a pending browser
  -- row was never handed to an extension: provably unsent. Release it.
  WITH released AS (
    UPDATE community_ai_actions
    SET    dispatch_lease_id         = NULL,
           dispatch_lease_expires_at = NULL,
           dispatch_lease_holder_id  = NULL,
           dispatch_acknowledged_at  = NULL,
           updated_at                = NOW()
    WHERE  status                    = 'pending'
      AND  execution_mode            = 'browser'
      AND  dispatch_lease_id         IS NOT NULL
      AND  dispatch_lease_holder_id  IN ('community_ai_scheduler', 'community_ai_manual_execute')
      AND  dispatch_acknowledged_at  IS NULL
      AND  dispatch_lease_expires_at IS NOT NULL
      AND  dispatch_lease_expires_at < NOW()
    RETURNING 1
  )
  SELECT COUNT(*) INTO v_server_lease_released FROM released;

  -- Claimed browser dispatches whose lease expired unreported: delivery unknown.
  -- Report only (a gauge). The row keeps status 'pending' and its lease (never re-offered).
  SELECT COUNT(*) INTO v_claimed_unknown
  FROM   community_ai_actions
  WHERE  status                    = 'pending'
    AND  execution_mode            = 'browser'
    AND  dispatch_lease_id         IS NOT NULL
    AND  dispatch_lease_expires_at IS NOT NULL
    AND  dispatch_lease_expires_at < NOW();

  -- Terminal rows still carrying lease metadata: clear it (unchanged).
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
    'reaped_pending',    0,
    'reaped_dispatched', 0,
    'reaped_executing',  0,
    'claimed_unknown',   v_claimed_unknown,
    'server_lease_released', v_server_lease_released,
    'lease_cleared',     v_lease_cleared,
    'reaped_at',         NOW()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reap_community_ai_action_leases() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reap_community_ai_action_leases() TO service_role;

-- Postconditions (both ways).
DO $$
DECLARE
  fn oid := 'public.reap_community_ai_action_leases()'::regprocedure;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') AND has_function_privilege('anon', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'postcondition: anon can execute reap_community_ai_action_leases()';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') AND has_function_privilege('authenticated', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'postcondition: authenticated can execute reap_community_ai_action_leases()';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') AND NOT has_function_privilege('service_role', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'postcondition: service_role cannot execute reap_community_ai_action_leases()';
  END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = fn) THEN
    RAISE EXCEPTION 'postcondition: reap_community_ai_action_leases() is not SECURITY DEFINER';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = fn AND proconfig @> ARRAY['search_path=public, pg_temp']) THEN
    RAISE EXCEPTION 'postcondition: reap_community_ai_action_leases() search_path not pinned';
  END IF;
END $$;
