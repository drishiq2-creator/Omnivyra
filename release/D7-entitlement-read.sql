-- D-7 entitlement read (READ-ONLY). Written 2026-12-03 for the D-7 transition (release/D7-TRANSITION.md).
-- Purpose: before /api/lead-ingestion/manual and /crm start requiring the prospect_import flag, list every
-- company that holds a lead_ingestion or prospect_import feature_flags row, with both rows and its recorded
-- manual / crm / csv ingestion (public.source_records, provider = the adapter source constant).
-- Tables and columns: feature_flags (20260522_phase8_scaling_semantic_enterprise.sql), companies
-- (20260319_core_bootstrap_dependencies.sql), source_records (20261002000000_li2_source_records.sql).
-- Rules (prod-readonly-query-v5.js): one WITH statement, no statement terminator, no quoted identifiers,
-- functions only from ALLOWED_FUNCTIONS (count, max). No person data is selected: counts and timestamps only.
-- Evaluation note: the gate calls evaluateFeatureFlag with cohortKey null, so a row is effectively ON only when
-- enabled = true AND rollout_cohort IS NULL AND (rollout_percent IS NULL OR rollout_percent = 100).
WITH flagged AS (
  SELECT DISTINCT ff.organization_id
  FROM feature_flags ff
  WHERE ff.flag_key IN ('lead_ingestion', 'prospect_import')
),
li_flag AS (
  SELECT ff.organization_id, ff.id AS li_flag_id, ff.enabled AS li_enabled, ff.rollout_cohort AS li_rollout_cohort,
         ff.rollout_percent AS li_rollout_percent, ff.activated_at AS li_activated_at, ff.reverted_at AS li_reverted_at,
         ff.created_at AS li_created_at, ff.updated_at AS li_updated_at
  FROM feature_flags ff
  WHERE ff.flag_key = 'lead_ingestion'
),
pimp_flag AS (
  SELECT ff.organization_id, ff.id AS pimp_flag_id, ff.enabled AS pimp_enabled, ff.rollout_cohort AS pimp_rollout_cohort,
         ff.rollout_percent AS pimp_rollout_percent, ff.activated_at AS pimp_activated_at, ff.reverted_at AS pimp_reverted_at,
         ff.created_at AS pimp_created_at, ff.updated_at AS pimp_updated_at
  FROM feature_flags ff
  WHERE ff.flag_key = 'prospect_import'
),
src_use AS (
  SELECT sr.organization_id,
         count(*) FILTER (WHERE sr.provider = 'manual') AS manual_source_records,
         max(sr.ingested_at) FILTER (WHERE sr.provider = 'manual') AS manual_last_ingested_at,
         max(sr.last_seen_at) FILTER (WHERE sr.provider = 'manual') AS manual_last_seen_at,
         count(*) FILTER (WHERE sr.provider = 'crm') AS crm_source_records,
         max(sr.ingested_at) FILTER (WHERE sr.provider = 'crm') AS crm_last_ingested_at,
         max(sr.last_seen_at) FILTER (WHERE sr.provider = 'crm') AS crm_last_seen_at,
         count(*) FILTER (WHERE sr.provider = 'csv') AS csv_source_records,
         max(sr.last_seen_at) FILTER (WHERE sr.provider = 'csv') AS csv_last_seen_at
  FROM source_records sr
  WHERE sr.organization_id IN (SELECT f.organization_id FROM flagged f)
    AND sr.provider IN ('manual', 'crm', 'csv')
  GROUP BY sr.organization_id
)
SELECT f.organization_id AS company_id,
       c.name AS company_name,
       li.li_flag_id, li.li_enabled, li.li_rollout_cohort, li.li_rollout_percent,
       li.li_activated_at, li.li_reverted_at, li.li_created_at, li.li_updated_at,
       pf.pimp_flag_id, pf.pimp_enabled, pf.pimp_rollout_cohort, pf.pimp_rollout_percent,
       pf.pimp_activated_at, pf.pimp_reverted_at, pf.pimp_created_at, pf.pimp_updated_at,
       su.manual_source_records, su.manual_last_ingested_at, su.manual_last_seen_at,
       su.crm_source_records, su.crm_last_ingested_at, su.crm_last_seen_at,
       su.csv_source_records, su.csv_last_seen_at
FROM flagged f
LEFT JOIN companies c ON c.id = f.organization_id
LEFT JOIN li_flag li ON li.organization_id = f.organization_id
LEFT JOIN pimp_flag pf ON pf.organization_id = f.organization_id
LEFT JOIN src_use su ON su.organization_id = f.organization_id
ORDER BY f.organization_id
