#!/usr/bin/env bash
# SN-SYNTHETIC-ACCEPTANCE runner (round 32). SYNTHETIC ONLY: no LinkedIn, no network, no production, no .env read.
#
#   1. builds a THROWAWAY local PostgreSQL 17 cluster (loopback only) and applies the Sales Navigator migrations of THIS
#      worktree (073, 074, 20270315000010 / 020 / 060 / 080, 20270316000050, 20270316000060) on a minimal Supabase-shaped
#      bootstrap (roles, auth.role(), a companies table, a consent_records STAND-IN for 060) into a TEMPLATE database;
#   2. runs backend/tests/acceptance/salesNavSyntheticAcceptance*.test.ts against a fresh copy of it;
#   3. runs the mutation checks (each against its own fresh copy) unless SN_ACCEPT_SKIP_MUTANTS=1;
#   4. writes the report (SN_ACCEPT_REPORT) and stops the cluster.
#
# Outputs (CT gap B-2, 2026-12-05): by default every run writes a NEW directory C:/tmp/sn-accept-out-<UTC stamp> with
# the report inside it, so a re-run never overwrites the signed-off round32 report or its source data
# (C:/tmp/sn-accept-out). SN_ACCEPT_OUT / SN_ACCEPT_REPORT still choose another place explicitly.
#
# Usage: scripts/salesnav/run-synthetic-acceptance.sh
# Env:   SN_ACCEPT_PG_BIN (default "/c/Program Files/PostgreSQL/17/bin"), SN_ACCEPT_PG_PORT (55497),
#        SN_ACCEPT_PG_DIR (C:/tmp/sn-accept-pg), SN_ACCEPT_OUT (C:/tmp/sn-accept-out-<UTC stamp>),
#        SN_ACCEPT_REPORT ($SN_ACCEPT_OUT/SN-SYNTHETIC-ACCEPTANCE-REPORT.md), SN_ACCEPT_SKIP_MUTANTS=1,
#        SN_ACCEPT_KEEP=1 (leave the cluster running for inspection),
#        SN_ACCEPT_PRINT_CONFIG=1 (print the resolved OUT / REPORT after the safety refusals, then exit).
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PGBIN="${SN_ACCEPT_PG_BIN:-/c/Program Files/PostgreSQL/17/bin}"
PORT="${SN_ACCEPT_PG_PORT:-55497}"
DATA="${SN_ACCEPT_PG_DIR:-C:/tmp/sn-accept-pg}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="${SN_ACCEPT_OUT:-C:/tmp/sn-accept-out-$STAMP-$$$RANDOM}"
REPORT="${SN_ACCEPT_REPORT:-$OUT/SN-SYNTHETIC-ACCEPTANCE-REPORT.md}"
export PATH="$PGBIN:$PATH"
fail() { echo "FAIL: $*" >&2; exit 1; }

# never near a real database: refuse when any connection variable is set in this shell
# G F11: also the two current Supabase key names - all four real Supabase values are refused (placeholders exported below)
for v in DATABASE_URL SUPABASE_DB_URL SUPABASE_URL PGHOST PGPASSWORD W6_DB_URL NEXT_PUBLIC_SUPABASE_URL SUPABASE_SERVICE_ROLE_KEY SUPABASE_SECRET_KEY NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY; do
  [ -n "${!v:-}" ] && fail "refusing to run with $v set in the environment"
done
case "$DATA" in *sn-accept-pg*) ;; *) fail "SN_ACCEPT_PG_DIR must name a throwaway sn-accept-pg directory";; esac
# G finding 4: $OUT is rm -rf'd below - never the signed-off round32 source folder, never a folder that already exists
OUT_NORM="$(printf '%s' "$OUT" | tr 'A-Z\\' 'a-z/' | sed 's:/*$::')"
case "$OUT_NORM" in c:/tmp/sn-accept-out|/c/tmp/sn-accept-out) fail "SN_ACCEPT_OUT names the signed-off round32 source folder ($OUT); choose a new one";; esac
[ -e "$OUT" ] && fail "SN_ACCEPT_OUT already exists ($OUT); refusing to delete it - choose a new folder"
if [ "${SN_ACCEPT_PRINT_CONFIG:-}" = "1" ]; then echo "config OUT=$OUT"; echo "config REPORT=$REPORT"; exit 0; fi
command -v initdb >/dev/null || fail "PostgreSQL 17 binaries not found in $PGBIN"
[ -e "$ROOT/node_modules" ] || fail "node_modules missing in $ROOT (link it; never npm install here)"

BASE="postgresql://postgres@127.0.0.1:$PORT"
P="psql -h 127.0.0.1 -p $PORT -U postgres -X -q -v ON_ERROR_STOP=1"
TEMPLATE=sn_accept_template
MAIN=sn_accept_main

echo "== 1. throwaway PostgreSQL 17 cluster ($DATA, 127.0.0.1:$PORT)"
pg_ctl -D "$DATA" -m immediate stop >/dev/null 2>&1
rm -rf "$DATA" "$OUT"
mkdir -p "$OUT"
initdb -D "$DATA" -U postgres -A trust -E UTF8 >/dev/null 2>&1 || fail "initdb"
pg_ctl -D "$DATA" -o "-p $PORT -c listen_addresses=127.0.0.1 -c max_connections=60" -l "$DATA.log" -w start >/dev/null || fail "pg_ctl start"
stop_cluster() { [ -n "${SN_ACCEPT_KEEP:-}" ] && { echo "(SN_ACCEPT_KEEP: cluster left running on $PORT)"; return; }; pg_ctl -D "$DATA" -m fast stop >/dev/null 2>&1; }
trap stop_cluster EXIT

$P -d postgres -c "CREATE DATABASE $TEMPLATE" || fail "create template"
$P -d $TEMPLATE <<'SQL' || fail "bootstrap"
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE authenticator NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
CREATE SCHEMA auth; GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $f$ SELECT 'service_role'::text $f$;
-- the tenant table the Sales Navigator migrations reference (synthetic rows only, inserted by the suites)
CREATE TABLE public.companies (id uuid PRIMARY KEY, name text);
-- 2026-12-11 (YT-01 triage of the 6615a7a34 / fe3acbff5 runs): the submission path now reads the company as
-- service_role (SELECT id FROM companies ...). Supabase's default privileges give service_role that read; this
-- stand-in had no grant, so every submission answered 503 STORE_UNREADABLE ("permission denied for table companies").
GRANT SELECT ON public.companies TO service_role;
-- 20270315000010 (the RPA session store, read by engine selection / session availability) needs the phase-7 table
-- and the audit table. STAND-INS with the real columns: rpa_sessions = 20260527_phase7_rpa_operations (its own
-- community_ai_actions ALTER is out of scope); audit_events = 20260679 (website_id kept, its FK to websites dropped).
CREATE TABLE public.rpa_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL, platform text NOT NULL,
  storage_state jsonb NOT NULL, account_tier text, last_login_at timestamptz, expires_at timestamptz,
  last_verified_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX uq_rpa_sessions_org_platform ON public.rpa_sessions (organization_id, platform);
ALTER TABLE public.rpa_sessions ENABLE ROW LEVEL SECURITY;
CREATE POLICY "service_role_all" ON public.rpa_sessions FOR ALL USING (auth.role() = 'service_role');
GRANT SELECT, INSERT, UPDATE, DELETE ON public.rpa_sessions TO service_role;
CREATE TABLE public.audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NULL REFERENCES public.companies(id) ON DELETE SET NULL, website_id uuid NULL,
  actor_user_id uuid NULL, actor_type text NOT NULL DEFAULT 'system', action text NOT NULL, resource_type text NOT NULL,
  resource_id text NULL, severity text NOT NULL DEFAULT 'info', metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip_hash text NULL, user_agent text NULL, created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT audit_events_actor_type_check CHECK (actor_type IN ('user','system','plugin','worker')),
  CONSTRAINT audit_events_severity_check CHECK (severity IN ('info','warning','critical')));
GRANT SELECT, INSERT ON public.audit_events TO service_role;
-- 20270316000060 reads the TPIG ledger: a STAND-IN with the real consent_records columns (20260514_phase0...; the FKs
-- to users dropped) and the TPIG capability values (20270312000001). No rows: the suites insert synthetic ones.
CREATE TABLE public.consent_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  integration_id uuid NULL, platform text NOT NULL, capability text NOT NULL, consent_version text NOT NULL,
  granted_by uuid NULL, granted_at timestamptz NOT NULL, revoked_at timestamptz NULL, revoked_by uuid NULL,
  scope_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb, metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  source text NOT NULL DEFAULT 'ui', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT consent_records_capability_check CHECK (capability IN ('publish','listen','monitor_competitors','ingest_dms','ingest_comments',
    'ingest_mentions','ingest_communities','tpig_general_agreement','tpig_provider_agreement')));
GRANT SELECT ON public.consent_records TO service_role;
SQL
MIGS="20270217000073 20270217000074 20270315000010 20270315000020 20270315000060 20270315000080 20270316000050 20270316000060"
for m in $MIGS; do
  f=$(ls "$ROOT"/supabase/migrations/${m}_*.sql 2>/dev/null | head -1)
  [ -n "$f" ] || fail "migration $m not found"
  $P -d $TEMPLATE -f "$f" >"$OUT/migration-$m.log" 2>&1 || { cat "$OUT/migration-$m.log" >&2; fail "apply $m"; }
  echo "   applied $(basename "$f")"
done
$P -d postgres -c "CREATE DATABASE $MAIN TEMPLATE $TEMPLATE" || fail "create main"

echo "== 2. acceptance suites"
export ENCRYPTION_KEY="$(printf 'a%.0s' {1..64})" REDIS_URL=redis://127.0.0.1:6379 OPENAI_API_KEY=sk-placeholder CI=true
# YT-01 2026-12-12: config/env.schema.ts requires these four (accept.ts -> tpigWiring -> agreementNotificationService ->
# getCanonicalAppUrl -> config). UNROUTABLE public placeholders (the values jest-ci-env.sh / CI use), never a real project;
# the refusal guard above still runs first, so a real value in the shell is refused before this line.
export SUPABASE_URL=https://placeholder.supabase.co SUPABASE_SECRET_KEY=ci-hermetic-placeholder-secret \
  NEXT_PUBLIC_SUPABASE_URL=https://placeholder.supabase.co NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=ci-hermetic-placeholder-publishable
export SN_ACCEPT_REQUIRED=1 SN_ACCEPT_OUT="$OUT" SN_ACCEPT_PG_URL="$BASE/$MAIN"
cd "$ROOT"
npx jest backend/tests/acceptance --runInBand --json --outputFile="$OUT/jest-results.json" >"$OUT/jest.log" 2>&1
JEST_RC=$?
grep -E "^(Tests|Test Suites):" "$OUT/jest.log"

MUT_RC=0
if [ -z "${SN_ACCEPT_SKIP_MUTANTS:-}" ]; then
  echo "== 3. mutation checks (each on a fresh database copy; production files restored byte-for-byte)"
  SN_ACCEPT_PG_BASE_URL="$BASE" SN_ACCEPT_TEMPLATE_DB=$TEMPLATE SN_ACCEPT_PSQL=psql SN_ACCEPT_PG_URL= \
    node scripts/salesnav/synthetic-acceptance-mutants.js "$OUT"
  MUT_RC=$?
  git -C "$ROOT" diff --quiet -- backend/services || { echo "PRODUCTION FILES CHANGED AFTER THE MUTANTS" >&2; git -C "$ROOT" diff --stat -- backend/services >&2; MUT_RC=3; }
fi

echo "== 4. report"
git -C "$ROOT" rev-parse HEAD >"$OUT/head.txt"
git -C "$ROOT" diff --name-only fa17abbaae61a6e917af1105c18ab0f347bb6f8a -- backend/services backend/apiHandlers pages lib components hooks >"$OUT/production-diff.txt"
git -C "$ROOT" status --porcelain -- backend/services backend/apiHandlers pages lib components hooks >>"$OUT/production-diff.txt"
node scripts/salesnav/render-synthetic-acceptance-report.js "$OUT" "$REPORT" || fail "report"
echo "report: $REPORT"
[ $JEST_RC -eq 0 ] && [ $MUT_RC -eq 0 ] && echo "RESULT: PASS" || echo "RESULT: FAIL (jest $JEST_RC, mutants $MUT_RC)"
[ $JEST_RC -eq 0 ] && [ $MUT_RC -eq 0 ]
