-- Rollback for 20270315000030_extension_sessions_product.sql (NOT APPLIED ANYWHERE).
-- Removes ONLY what that migration added. The product recorded on heartbeat rows is lost (it is re-derived from the
-- signed session token on the next heartbeat if the migration is applied again). Rows themselves are kept.
-- Run only with the code that reads extension_sessions.product rolled back or tolerant (it is: the heartbeat and the
-- presence read fall back to the pre-column write/select when the column is absent).
BEGIN;
DROP INDEX IF EXISTS public.idx_extension_sessions_org_product_last_seen;
ALTER TABLE public.extension_sessions DROP CONSTRAINT IF EXISTS extension_sessions_product_check;
ALTER TABLE public.extension_sessions DROP COLUMN IF EXISTS product;
DO $verify$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'extension_sessions' AND column_name = 'product') THEN
    RAISE EXCEPTION 'ESP rollback: extension_sessions.product still present';
  END IF;
END
$verify$;
COMMIT;
