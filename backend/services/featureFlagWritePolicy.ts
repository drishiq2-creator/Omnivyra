/**
 * CSV GA G1 (finding 1, BLOCKING) - WHO may write WHICH per-company feature flag through the generic flag route
 * (POST /api/active-leads/feature-flags: upsert / activate / revert).
 *
 * ─── THE GAP ────────────────────────────────────────────────────────────────
 * The route authorised a writer by MANAGE_LISTENING_CAPABILITIES alone, which COMPANY_ADMIN holds, and accepted any
 * flagKey (upsert) or any flag id (activate / revert). `feature_flags` is not a tenant-preference table: the
 * platform's ENTITLEMENT and GOVERNANCE switches live in it - prospect_import and lead_ingestion (the CSV/bulk import
 * gate: a present row is the Super Admin's explicit grant or restriction, prospectImportGate.ts), salesnav_extraction
 * and salesnav_transport_<t> (flipped per company by the owner, salesNav/gate.ts), billing.* (billingFeatureFlags.ts)
 * and enrichment_spend_ceiling (the required spend ceiling, spendCeiling.ts). So a Company Admin could self-grant
 * import, lift its own Super-Admin suspension, turn on Sales Navigator extraction or move its own spend ceiling.
 *
 * ─── THE RULE: AN ALLOW-LIST, NOT A DENY-LIST ───────────────────────────────
 * A Super Admin may write any key. Anyone else (the route still requires MANAGE_LISTENING_CAPABILITIES first) may
 * write ONLY a (key, action) pair listed below. Everything else - including a key no code reads today - is
 * Super-Admin only. A deny-list would have to be remembered every time a new gate starts reading a new key, and a
 * Company Admin could pre-create that key enabled before the gate ships; an allow-list fails closed on both.
 *
 * The list is deliberately small. Every key the code reads was inventoried (2026-12-07, report CSV GA G1); the only
 * tenant-choice key is apollo_field_groups, and its SETTING belongs to its own route
 * (PUT /api/prospect-sources/apollo-field-groups), which validates the groups and requires the tenant's vendor_data
 * acknowledgement - a generic upsert or activate would skip both. So only REVERT (back to the owner's default
 * selection, the conservative direction) is open here.
 */

export type FeatureFlagWriteAction = 'upsert' | 'activate' | 'revert';

export const COMPANY_MANAGEABLE_FLAG_ACTIONS: Readonly<Record<string, ReadonlyArray<FeatureFlagWriteAction>>> = Object.freeze({
  apollo_field_groups: Object.freeze(['revert'] as FeatureFlagWriteAction[]),
});

/**
 * The governance / entitlement keys the code reads (inventory 2026-12-07). Documentation and a test fixture ONLY -
 * the decision above is the allow-list, so a key missing here is still Super-Admin only.
 */
export const GOVERNED_FLAG_KEYS_INVENTORY: ReadonlyArray<string> = Object.freeze([
  'prospect_import',
  'lead_ingestion',
  'salesnav_extraction',
  'salesnav_transport_extension',
  'salesnav_transport_unipile',
  'salesnav_transport_vayne',
  'salesnav_transport_rpa',
  'enrichment_spend_ceiling',
  'billing.orchestrator_enforced',
  'billing.ai_enforced',
  'billing.reservations_required',
  'billing.reconciliation_blocking',
  'billing.dual_approval_required',
  'billing.refine_variant_enabled',
]);

/** True only for an allow-listed (key, action) pair. Own-property lookup: '__proto__' / 'constructor' never match. */
export function companyAdminMayWriteFlag(flagKey: string, action: FeatureFlagWriteAction): boolean {
  if (typeof flagKey !== 'string' || !Object.prototype.hasOwnProperty.call(COMPANY_MANAGEABLE_FLAG_ACTIONS, flagKey)) {
    return false;
  }
  return COMPANY_MANAGEABLE_FLAG_ACTIONS[flagKey].includes(action);
}
