-- Rollback for 20270316000120_merge_engagement_message.sql (local; never applied).
-- Drops ONLY the function. No row is changed: every message it merged stays as merged.
-- CALLER WARNING: engagementNormalizationService.insertMessage / mergeMessage call this function. Once it is dropped
-- every ingestion write returns null (counted as an error, nothing stored) until the caller is rolled back too. Roll
-- the code back FIRST, then run this.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF to_regprocedure('public.merge_engagement_message(jsonb)') IS NULL THEN
    RAISE EXCEPTION 'MEM rollback: function absent - nothing to roll back';
  END IF;
END $$;
DROP FUNCTION public.merge_engagement_message(jsonb);
DO $$
BEGIN
  IF to_regprocedure('public.merge_engagement_message(jsonb)') IS NOT NULL THEN
    RAISE EXCEPTION 'MEM rollback postcondition failed';
  END IF;
END $$;
COMMIT;
