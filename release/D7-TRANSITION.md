# D-7 transition: `prospect_import` gate on /manual and /crm

Branch `feat/pi-d7-g2-20261203`, local only. This note covers the D-7 change. G-2 needs no transition step, because it adds no migration and no flag.

## What changes at deploy
- `/api/lead-ingestion/manual` and `/api/lead-ingestion/crm` now call `resolveProspectImportGate`, the same helper `/csv` uses.
- A company can use them only when ALL of these hold:
  - `ENABLE_LEAD_INGESTION` is on;
  - its `lead_ingestion` flag is on;
  - `PI_LDB_SCHEMA_READY` is exactly `true`;
  - its own `prospect_import` flag is on.
- A closed gate returns 404 `PROSPECT_IMPORT_DISABLED`, the same body as `/csv`.
- **Note:** the helper also needs `PI_LDB_SCHEMA_READY=true` (gate G-6). Until it is set, manual and CRM ingestion close for every company, even one with a `prospect_import` row.
- Production today: `lead_ingestion` is ON for 2 companies and there are 0 `prospect_import` rows. **So without the steps below, manual and CRM ingestion stop for both companies at deploy.**
- Nothing is granted automatically. No migration writes a flag row.

## Steps (in order)
1. **Run the read.**
   - File: `release/D7-entitlement-read.sql`.
   - It needs a per-query owner approval, and is run by the operator with `C:/omnivyra-archive/tools/prod-readonly-query-v5.js`.
   - It is one WITH statement, already validated offline by that module's `validateSql` (nothing was sent).
   - For every company with a `lead_ingestion` or `prospect_import` row, it returns:
     - the company id and name;
     - both flag rows (enabled, cohort, percent, activated / reverted times);
     - counts and last times of `source_records` with provider `manual`, `crm` or `csv`.
   - Counts only, no person data.
2. **The owner verifies each company's entitlement.**
   - Is this company entitled to bulk import at all? The `prospect_import` decision is "bulk import of any kind".
   - Does any live user or script rely on `/manual` or `/crm`? Look at the `manual_*` and `crm_*` counts and last times.
   - Check `PI_LDB_SCHEMA_READY` in the Vercel Production environment (G-6). Read the name and value only; nothing else in the env file.
3. **The owner adds `prospect_import` rows only for verified companies, before the deploy**, using the existing admin mechanism:
   - Endpoint: `POST /api/active-leads/feature-flags`, signed in as a member of THAT company whose role has the `MANAGE_LISTENING_CAPABILITIES` capability (`pages/api/active-leads/feature-flags.ts` → `featureFlagService`).
   - a. Body `{ companyId, action: 'upsert', flagKey: 'prospect_import', enabled: false, rationale: 'D-7 verified <date>' }`. Note the returned `flag.id`.
   - b. Body `{ companyId, action: 'activate', flagId: <id> }`. This sets `enabled`, `activated_by` and `activated_at` (the audit trail).
   - c. Leave `rolloutCohort` and `rolloutPercent` unset. The gate evaluates with no cohort key, so a cohort or a percent under 100 reads as OFF.
   - d. Check it: `{ companyId, action: 'evaluate', flagKey: 'prospect_import' }` must answer `enabled: true`.
   - **Side effect:** `prospect_import` also opens the CSV API and the import wizard's server routes for that company. The wizard page itself stays hidden while `NEXT_PUBLIC_PROSPECT_IMPORT_ENABLED` is off.
4. **Re-run the read.** Every verified company should now show `pimp_enabled = true` with no cohort or percent. Unverified companies show no row.
5. **Deploy** through the approved path: merge to main (this also deploys the Railway worker), then the Vercel web deploy.
6. **After the deploy:**
   - a verified company's `/manual` or `/crm` call returns 200;
   - an unverified company returns 404 `PROSPECT_IMPORT_DISABLED`.

## Rollback
- **Per company (no deploy):** revert the flag. Body `{ companyId, action: 'revert', flagId }` sets `enabled=false`, `reverted_by` and `reverted_at`. That company's `/manual`, `/crm` and `/csv` close again.
- **Whole change:** revert the D-7 commit on main and redeploy.
  - `/manual` and `/crm` go back to needing only `lead_ingestion`.
  - Any `prospect_import` rows you added stay, and are harmless: they then gate only `/csv` and the wizard.
- **Never** roll back by deleting `feature_flags` rows. A revert keeps the audit trail.
