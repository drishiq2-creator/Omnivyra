/**
 * P2c3 (G N-d / N-g): "nothing is recorded" proven at the TABLE, not by a spy on a function the route no longer calls.
 *
 * Use in a suite:
 *   jest.mock('../../db/writeOwner', () =>
 *     require('../helpers/consentTableProbe').probeWriteOwner(jest.requireActual('../../db/writeOwner')));
 *   import { consentTableWrites, resetConsentTableProbe } from '../helpers/consentTableProbe';
 *
 * Every ownedDbTable('consent_records') call is RECORDED with its operation (insert / update / upsert / delete / select)
 * and answered by an inert stub (the throwaway "write succeeded" shape) - it never reaches a database. Every other table
 * is delegated to the real ownedDbTable unchanged, so the suite's other paths behave exactly as before.
 * A suite asserting "no write" must also run the CONTROL (assertProbeSeesWrites) so the probe is proven to see one.
 */
export interface ConsentTableCall { readonly op: string; readonly row?: unknown }
const calls: ConsentTableCall[] = [];

export const consentTableWrites = (): ConsentTableCall[] => calls.filter((c) => c.op !== 'select');
export const resetConsentTableProbe = (): void => { calls.length = 0; };

function stubBuilder(): unknown {
  const answer = { data: { id: 'probe-consent-row' }, error: null, status: 201 };
  const b: Record<string, unknown> = {};
  for (const op of ['insert', 'update', 'upsert', 'delete', 'select']) {
    b[op] = (row?: unknown) => { calls.push({ op, row }); return b; };
  }
  for (const k of ['eq', 'neq', 'is', 'in', 'order', 'limit', 'match', 'filter', 'gte', 'lte', 'gt', 'lt', 'maybeSingle', 'single']) {
    b[k] = () => b;
  }
  b.then = (resolve: (v: unknown) => unknown) => resolve(answer);
  return b;
}

export function probeWriteOwner(actual: Record<string, unknown>): Record<string, unknown> {
  const real = actual.ownedDbTable as (t: string) => unknown;
  return {
    ...actual,
    ownedDbTable: (t: string) => (t === 'consent_records' ? stubBuilder() : real(t)),
  };
}
