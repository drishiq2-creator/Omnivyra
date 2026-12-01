/**
 * Runtime Control Tower round 4 (Agent B, 2026-11-29) - the suspended-step compare-and-set on the REAL
 * thread_runtime schema (20260808 thread_runtime_executions / thread_runtime_checkpoints), SEVERAL sessions,
 * autocommit (each statement its own transaction, as through PostgREST), committed rows under a fresh synthetic
 * tenant removed in afterAll. Loopback PostgreSQL only.
 *
 *   1. N sessions race to resume / cancel ONE suspended execution through SupabaseExecutionStore.casExecutionStatus:
 *      exactly one wins. Failing control: the same race through the unconditional updateExecution - every session
 *      "succeeds" (the status predicate is what makes the resume exactly-once).
 *   2. The suspension marker round-trips through thread_runtime_checkpoints.recovery_progress (jsonb) and
 *      readSuspensionMarker reads it through the real stores; claimFromWaiting (the production path, CAS-capable store)
 *      lets exactly one of N concurrent callers out of the suspension, and the marker no longer reads once it is out.
 */
jest.mock('../../db/supabaseClient', () =>
  require('./pgRestTranslator').makeSupabaseModule(() => require('./setup').db, 'bxAw'));

import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { makeSupabaseModule } from './pgRestTranslator';
import { SupabaseExecutionStore } from '../../services/orchestration/persistence/supabaseExecutionStore';
import { SupabaseCheckpointStore } from '../../services/orchestration/persistence/supabaseCheckpointStore';
import { claimFromWaiting, readSuspensionMarker, SUSPENSION_MARKER_KEY } from '../../services/orchestration/recovery/stepSuspension';

const URL = process.env.W6_DB_URL as string;
const ORGS: string[] = [];
const quiet = { emit: () => undefined };

async function sessions(n: number): Promise<Client[]> {
  const cs = Array.from({ length: n }, () => new Client({ connectionString: URL }));
  await Promise.all(cs.map((c) => c.connect()));
  return cs;
}
const end = (cs: Client[]) => Promise.all(cs.map((c) => c.end().catch(() => undefined)));
/** Autocommit over ONE session: savepoint statements are dropped, every statement commits on its own. */
const autocommit = (c: Client) => ({ query: (sql: string, p?: unknown[]) => (/^\s*(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/i.test(sql) ? Promise.resolve({ rows: [] }) : c.query(sql, p as never)) });
const clientOver = (c: Client) => makeSupabaseModule(() => autocommit(c) as never, `bxAw${randomUUID().slice(0, 6)}`).supabase as never;
const storeOver = (c: Client) => {
  const client = clientOver(c);
  return new SupabaseExecutionStore({ client, telemetry: quiet, checkpointStore: new SupabaseCheckpointStore({ client, telemetry: quiet }) });
};

async function suspendedExecution(withMarker = true): Promise<{ org: string; executionId: string }> {
  const org = randomUUID(); ORGS.push(org);
  const executionId = `exec_bxaw_${randomUUID().slice(0, 8)}`;
  const [c] = await sessions(1);
  try {
    await c.query(`INSERT INTO public.thread_runtime_executions
      (execution_id, runtime_session_id, thread_id, company_id, orchestration_phase, execution_status, heartbeat_at)
      VALUES ($1, 'rs-bxaw', 'thread-bxaw', $2, 'persistence', 'waiting', now() - interval '2 hours')`, [executionId, org]);
    if (withMarker) {
      const cp = `cp_bxaw_${randomUUID().slice(0, 8)}`;
      const marker = { v: 1, stepId: 'bx_await', ref: { type: 'salesnav_run', runId: randomUUID() }, lastObserved: 'running',
        suspendedAt: new Date().toISOString(), deadlineAt: new Date(Date.now() + 3_600_000).toISOString() };
      await c.query(`INSERT INTO public.thread_runtime_checkpoints
        (checkpoint_id, execution_id, phase, completed_node_operation_ids, pending_node_operation_ids, recovery_progress)
        VALUES ($1, $2, 'persistence', ARRAY['bx_submit'], ARRAY['bx_await'], $3::jsonb)`, [cp, executionId, JSON.stringify({ [SUSPENSION_MARKER_KEY]: marker })]);
      await c.query('UPDATE public.thread_runtime_executions SET replay_checkpoint_id = $1 WHERE execution_id = $2', [cp, executionId]);
    }
  } finally { await end([c]); }
  return { org, executionId };
}
const statusOf = async (executionId: string) => {
  const [c] = await sessions(1);
  try { return (await c.query('SELECT execution_status, failure_reason FROM public.thread_runtime_executions WHERE execution_id = $1', [executionId])).rows[0]; }
  finally { await end([c]); }
};

afterAll(async () => {
  const [c] = await sessions(1);
  try {
    await c.query('DELETE FROM public.thread_runtime_executions WHERE company_id = ANY($1::uuid[])', [ORGS]);
  } finally { await end([c]); }
});

describe('1. the resume compare-and-set on the real execution row, separate sessions', () => {
  it('8 sessions race resume/cancel on ONE suspended execution: exactly one wins', async () => {
    const { executionId } = await suspendedExecution();
    const cs = await sessions(8);
    try {
      const stores = cs.map(storeOver);
      const r = await Promise.all(stores.map((s, i) => s.casExecutionStatus({
        executionId, from: 'waiting', to: i % 2 ? 'failed' : 'running',
        patch: { heartbeatAt: new Date().toISOString(), ...(i % 2 ? { failureReason: 'terminal:bx_await:cancelled:workflow_cancelled' } : {}) },
      })));
      expect(r.filter((x) => x === 'ok')).toHaveLength(1);
      expect(r.filter((x) => x === 'not_in_expected_state')).toHaveLength(7);
      const winner = r.findIndex((x) => x === 'ok');
      expect((await statusOf(executionId)).execution_status).toBe(winner % 2 ? 'failed' : 'running');
    } finally { await end(cs); }
  });

  it('failing control: the same race through the UNCONDITIONAL updateExecution - every session writes', async () => {
    const { executionId } = await suspendedExecution();
    const cs = await sessions(8);
    try {
      const stores = cs.map(storeOver);
      const r = await Promise.all(stores.map((s) => s.updateExecution(executionId, { executionStatus: 'running' })));
      expect(r.filter((x) => x && x.executionStatus === 'running')).toHaveLength(8);
    } finally { await end(cs); }
  });

  it('a CAS from a state the row is not in matches nothing and changes nothing', async () => {
    const { executionId } = await suspendedExecution();
    const [c] = await sessions(1);
    try {
      expect(await storeOver(c).casExecutionStatus({ executionId, from: 'running', to: 'completed' })).toBe('not_in_expected_state');
      expect((await statusOf(executionId)).execution_status).toBe('waiting');
    } finally { await end([c]); }
  });
});

describe('2. the suspension marker and claimFromWaiting through the real stores', () => {
  it('the marker round-trips through recovery_progress; 6 concurrent claimFromWaiting -> one out; then no marker reads', async () => {
    const { executionId } = await suspendedExecution();
    const cs = await sessions(6);
    try {
      const stores = cs.map(storeOver);
      const exec = await stores[0].getExecution(executionId);
      const sus = await readSuspensionMarker(stores[0], exec!);
      expect(sus).toMatchObject({ marker: { v: 1, stepId: 'bx_await', ref: { type: 'salesnav_run' }, lastObserved: 'running' } });
      const claims = await Promise.all(stores.map((s) => claimFromWaiting(s, executionId, 'running')));
      expect(claims.filter((x) => x === 'claimed')).toHaveLength(1);
      expect(claims.filter((x) => x === 'not_waiting')).toHaveLength(5);
      const after = await stores[1].getExecution(executionId);
      expect(after!.executionStatus).toBe('running');
      expect(await readSuspensionMarker(stores[1], after!)).toBeNull();
    } finally { await end(cs); }
  });

  it('failing control: a waiting execution WITHOUT a marker is not a suspension (reads null)', async () => {
    const { executionId } = await suspendedExecution(false);
    const [c] = await sessions(1);
    try {
      const s = storeOver(c);
      expect(await readSuspensionMarker(s, (await s.getExecution(executionId))!)).toBeNull();
    } finally { await end([c]); }
  });
});
