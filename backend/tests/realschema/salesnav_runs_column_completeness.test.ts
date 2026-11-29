/**
 * Completeness of the salesnav_extraction_runs column classification (Agent F round 4b, Agent E finding E-4).
 *
 * salesnav_lease_review2 (S4-8) and salesnav_lease_review3 (R3-6) assert privileges on two NAMED sets: the 34 columns
 * 20270315000020 manages (073's 33 + page_submit_claimed_at, service_role INSERT/UPDATE) and the 11 lease columns
 * (no service_role UPDATE). Since B80-4 they no longer look at "every other column", so a column added later by any
 * migration would silently fall outside both checks. This suite reads EVERY column from the catalog and fails when a
 * column is in none of the known sets:
 *   - MANAGED (020's explicit grant list),
 *   - LEASE (020's lease / reconciliation columns, written only by the SECURITY DEFINER functions),
 *   - SUBMISSION (20270315000080's five columns, INSERT-only for service_role), present only when 080 is applied.
 * A new column must be added to one of these sets here, together with the privilege assertion its migration needs.
 *
 * Failing control (recorded in docs/automation-control-plane/MIGRATION-FINAL-REVIEW.md section 9): a column planted
 * in the local replay (ALTER TABLE ... ADD COLUMN f3_planted_extra) makes the catalog test go red, naming it.
 */
import { db } from './setup';

export const MANAGED = [
  'id', 'organization_id', 'transport', 'member_id', 'url_kind', 'canonical_url', 'status', 'status_code',
  'next_page_index', 'vendor_cursor', 'active_route', 'pending_page_index', 'pending_granted', 'list_total',
  'total_unreliable', 'last_has_next_page', 'pages_read', 'leads_read', 'accepted', 'rejected', 'created_count',
  'updated_count', 'held_for_review', 'skipped_duplicates', 'dropped', 'quota_refused', 'seen_lead_keys',
  'retry_after_at', 'initiated_by', 'created_at', 'updated_at', 'last_activity_at', 'closed_at', 'page_submit_claimed_at',
] as const;
export const LEASE = [
  'lease_owner', 'lease_generation', 'lease_expires_at', 'uncertain_page_index', 'engine_selection_reason',
  'engine_selection_detail', 'engine_selected_at', 'reconciled_by', 'reconciled_at', 'reconcile_resolution',
  'reconciled_page_index',
] as const;
export const SUBMISSION = [
  'submission_key', 'submission_source', 'execution_mode', 'workflow_execution_id', 'workflow_step_id',
] as const;

/** The columns in none of the known sets (pure; the in-file control exercises it). */
export function unaccounted(columns: readonly string[]): string[] {
  const known = new Set<string>([...MANAGED, ...LEASE, ...SUBMISSION]);
  return columns.filter((c) => !known.has(c)).sort();
}

async function catalogColumns(): Promise<string[]> {
  const { rows } = await db.query(`
    SELECT a.attname FROM pg_attribute a
     WHERE a.attrelid = 'public.salesnav_extraction_runs'::regclass AND a.attnum > 0 AND NOT a.attisdropped`);
  return rows.map((r: { attname: string }) => r.attname);
}

describe('E-4: every salesnav_extraction_runs column is classified', () => {
  it('control: the classifier names a column outside every set (and only that one)', () => {
    expect(unaccounted([...MANAGED, ...LEASE, 'f3_planted_extra'])).toEqual(['f3_planted_extra']);
    expect(unaccounted([...MANAGED, ...LEASE, ...SUBMISSION])).toEqual([]);
  });

  it('the sets are disjoint and have the reviewed sizes (34 managed, 11 lease, 5 submission)', () => {
    const all = [...MANAGED, ...LEASE, ...SUBMISSION];
    expect(new Set(all).size).toBe(all.length);
    expect([MANAGED.length, LEASE.length, SUBMISSION.length]).toEqual([34, 11, 5]);
  });

  it('the catalog holds no column outside MANAGED / LEASE / SUBMISSION', async () => {
    const cols = await catalogColumns();
    // non-vacuous: the table is the 020 shape (every managed and lease column is present)
    expect(cols.filter((c) => (MANAGED as readonly string[]).includes(c))).toHaveLength(34);
    expect(cols.filter((c) => (LEASE as readonly string[]).includes(c))).toHaveLength(11);
    expect(unaccounted(cols)).toEqual([]);
  });

  it('SUBMISSION columns, when present (080 applied), are INSERT-only for service_role', async () => {
    const cols = await catalogColumns();
    const present = (SUBMISSION as readonly string[]).filter((c) => cols.includes(c));
    expect([0, 5]).toContain(present.length); // all or nothing: 080 adds them in one transaction
    for (const c of present) {
      const { rows } = await db.query(
        `SELECT has_column_privilege('service_role', 'public.salesnav_extraction_runs', $1, 'INSERT') i,
                has_column_privilege('service_role', 'public.salesnav_extraction_runs', $1, 'UPDATE') u`, [c]);
      expect({ c, ...rows[0] }).toEqual({ c, i: true, u: false });
    }
  });
});
