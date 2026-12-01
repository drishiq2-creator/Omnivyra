/**
 * Review 3 R3-3: the OPERATOR's reconciliation of ONE Sales Navigator page whose outcome is uncertain (the page was
 * reserved when the run's lease lapsed, or when a lease-managed run was paused / closed with it outstanding - it may
 * have been read). Until now salesnav_run_lease_reconcile had no caller, so such a run stayed stranded.
 *
 * Tenant-scoped (organization_id), never reads LinkedIn and never re-reads the page: the operator states what they
 * verified, and the SQL function applies exactly the existing resolutions -
 *   unknown/response_lost  confirmed_not_sent -> reopened at that page PAUSED (paused_engine_unavailable /
 *                          lease_unconfirmed - QA I-1, owner rule D3: never 'running'; nothing reads it until the
 *                          customer resumes it through the Control Tower) | outcome_unknown -> kept_unknown
 *   paused + uncertain     confirmed_not_sent -> cleared (stays paused, resumable) | outcome_unknown -> closed_unknown
 * - and only on the exact run state the operator inspected: a compare-and-set on the run's lease_generation
 * (p_expected_generation) and the exact uncertain page index. The audit is written by the caller BEFORE the write
 * (beforeWrite); if it cannot be written nothing is reconciled (fail closed).
 */
import { SALESNAV_RESUMABLE_STATUSES, type SalesNavCallerContext } from './contract';
import { reconcileRunPage, type PageResolution, type RunLeaseDeps } from './runLease';
import { loadRun, type SalesNavStoreDeps } from './store';

const RESOLUTIONS: ReadonlySet<string> = new Set(['confirmed_not_sent', 'outcome_unknown']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const intOf = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);

export type ReconcilePageResult =
  | { status: 'applied'; outcome: 'reopened' | 'kept_unknown' | 'cleared' | 'closed_unknown'; generation: number | null;
      previous: Record<string, unknown> }
  | { status: 'invalid'; reason: string }
  | { status: 'not_found' }
  | { status: 'unreadable' }
  | { status: 'not_reconcilable'; run_status: string; uncertain_page_index: number | null }
  | { status: 'page_mismatch'; uncertain_page_index: number | null }
  | { status: 'generation_mismatch'; current_generation: number | null }
  | { status: 'member_has_open_run' }
  | { status: 'audit_failed' };

const APPLIED = new Set(['reopened', 'kept_unknown', 'cleared', 'closed_unknown']);

export async function reconcileUncertainRunPage(
  input: {
    organizationId: string; runId: string; pageIndex: unknown; expectedGeneration: unknown; resolution: unknown;
    note: unknown; actorUserId: string;
    /** Runs after every check, immediately BEFORE the write; false (or a throw) aborts with 'audit_failed'. */
    beforeWrite?: (ctx: { previous: Record<string, unknown>; resolution: PageResolution }) => Promise<boolean>;
  },
  deps: { store?: SalesNavStoreDeps; lease?: RunLeaseDeps } = {},
): Promise<ReconcilePageResult> {
  if (!input.organizationId || !input.runId) return { status: 'invalid', reason: 'organization_id and run_id are required' };
  const resolution = String(input.resolution ?? '');
  if (!RESOLUTIONS.has(resolution)) return { status: 'invalid', reason: 'resolution must be confirmed_not_sent | outcome_unknown' };
  const pageIndex = intOf(input.pageIndex);
  if (pageIndex === null) return { status: 'invalid', reason: 'page_index (the uncertain page, an integer >= 0) is required' };
  const expectedGeneration = intOf(input.expectedGeneration);
  if (expectedGeneration === null) return { status: 'invalid', reason: 'expected_generation (the run generation inspected) is required' };
  const note = String(input.note ?? '').trim();
  if (note.length < 10) return { status: 'invalid', reason: 'note (what was checked) is required, min 10 chars' };
  if (!UUID.test(input.actorUserId)) return { status: 'invalid', reason: 'the operator must be a user' };

  const run = await loadRun(input.organizationId, input.runId, deps.store ?? {});
  if (run === 'unreadable') return { status: 'unreadable' };
  if (!run) return { status: 'not_found' };
  const uncertain = run.uncertain_page_index ?? null;
  const reconcilable = uncertain !== null
    && ((run.status === 'unknown' && run.status_code === 'response_lost') || (SALESNAV_RESUMABLE_STATUSES as readonly string[]).includes(run.status));
  if (!reconcilable) return { status: 'not_reconcilable', run_status: run.status, uncertain_page_index: uncertain };
  if (pageIndex !== uncertain) return { status: 'page_mismatch', uncertain_page_index: uncertain };
  const currentGeneration = Number(run.lease_generation);
  if (currentGeneration !== expectedGeneration) return { status: 'generation_mismatch', current_generation: Number.isFinite(currentGeneration) ? currentGeneration : null };

  const previous = {
    status: run.status, status_code: run.status_code, uncertain_page_index: uncertain, lease_generation: currentGeneration,
    next_page_index: run.next_page_index, pages_read: run.pages_read,
  };
  if (input.beforeWrite) {
    let audited = false;
    try { audited = await input.beforeWrite({ previous, resolution: resolution as PageResolution }); } catch { audited = false; }
    if (!audited) return { status: 'audit_failed' };
  }

  const ctx: SalesNavCallerContext = { organizationId: input.organizationId, initiatedBy: input.actorUserId };
  const r = await reconcileRunPage(ctx, run.id, {
    actor: input.actorUserId, pageIndex, resolution: resolution as PageResolution, expectedGeneration,
  }, deps.lease ?? deps.store ?? {});
  if (APPLIED.has(r.outcome)) {
    return { status: 'applied', outcome: r.outcome as 'reopened', generation: r.generation, previous };
  }
  switch (r.outcome) {
    case 'store_unreadable': return { status: 'unreadable' };
    case 'run_not_found': return { status: 'not_found' };
    case 'generation_mismatch': return { status: 'generation_mismatch', current_generation: r.generation };
    case 'page_mismatch': return { status: 'page_mismatch', uncertain_page_index: uncertain };
    case 'member_has_open_run': return { status: 'member_has_open_run' };
    case 'not_reconcilable': return { status: 'not_reconcilable', run_status: run.status, uncertain_page_index: uncertain };
    default: return { status: 'invalid', reason: r.outcome };
  }
}
