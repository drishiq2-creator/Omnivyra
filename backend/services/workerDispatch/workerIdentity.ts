/**
 * WORKER-DISPATCH 2.2: the worker PROCESS identity a Sales Navigator drive claims under.
 *
 *   workerId   the Railway replica id, else the hostname - sanitised to [A-Za-z0-9_-]{1,60} (runLease.workerLeaseOwner)
 *   bootNonce  random per PROCESS: a restarted worker is a different holder and can never share its pre-crash self's
 *              generation
 *   owner      wkr:<workerId>.<bootNonce>; driveRunUnderLease appends a per-drive instance (review 2 S4-5)
 *
 * Null when no valid owner can be formed: the dispatcher then does not start (it never claims under a guessed id).
 */
import { randomBytes } from 'crypto';
import { hostname } from 'os';
import { workerLeaseOwner } from '../salesNav/runLease';

export function sanitiseWorkerId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return s.length >= 1 ? s : null;
}

export function resolveWorkerId(env: Record<string, string | undefined> = process.env, host: () => string = hostname): string | null {
  const fromEnv = sanitiseWorkerId(env.RAILWAY_REPLICA_ID);
  if (fromEnv) return fromEnv;
  try { return sanitiseWorkerId(host()); } catch { return null; }
}

export const newBootNonce = (): string => randomBytes(8).toString('hex');

export interface WorkerIdentity { readonly workerId: string; readonly bootNonce: string; readonly owner: string }

export function workerIdentity(input: { workerId?: string | null; bootNonce?: string } = {}): WorkerIdentity | null {
  const workerId = input.workerId === undefined ? resolveWorkerId() : sanitiseWorkerId(input.workerId);
  if (!workerId) return null;
  const bootNonce = input.bootNonce ?? newBootNonce();
  const owner = workerLeaseOwner(workerId, bootNonce);
  return owner ? { workerId, bootNonce, owner } : null;
}
