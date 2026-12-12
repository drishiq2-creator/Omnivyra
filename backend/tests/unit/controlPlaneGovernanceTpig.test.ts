/**
 * Workstream D - the TPIG governance step of the Control Plane (automationControlPlane/governanceTpig.ts).
 *
 * Matrix: provider legal gate (REAL salesNavRouteGate, env injected) x TPIG mode/decision x governance unreadable.
 * The ONLY open combinations are: legal cleared AND TPIG produced an allowed decision for salesnav (observe/enforce).
 * Every closed case has a control in the same describe that differs in exactly one input and is open.
 * Synthetic only; no env is mutated (TPIG mode and the legal switch are injected).
 */
import { tpigSalesNavGovernance } from '../../services/automationControlPlane/governanceTpig';
import { submitSalesNavExtraction, type EngineSelectionDeps } from '../../services/automationControlPlane/salesNavEngineSelection';
import { salesNavRouteGate } from '../../services/salesNav/gate';
import { bindSalesNavMember } from '../../services/salesNav/store';
import { decideIntegrationAgreement, TpigAgreementRequired } from '../../services/tpig/governanceService';
import { LEDGER_UNREADABLE } from '../../services/tpig/integrationAgreementLedger';
import { SALESNAV_TPIG_PROVIDER_KEY } from '../../services/tpig/salesNavTpigCondition';
import { fakeDb } from '../helpers/salesNavFakeDb';
import { leaseRpc } from '../helpers/salesNavLeaseFake';
import { ORG, approvedCatalogue, ledgerAccepting } from '../helpers/tpigGateHarness';

const CAT = approvedCatalogue();
const ctx = { organizationId: ORG, initiatedBy: 'user-a' };
const CLEARED = { SALESNAV_EXTENSION_LEGAL_CLEARED: 'true', SALESNAV_RPA_LEGAL_CLEARED: 'true' };
// SN switch-on P2 (CT D1 2026-12-11) - NAMED CONTRACT CHANGE: the gate's steps 3-4 are the SN AGREEMENT (approved in
// the catalogue + accepted). The REAL gate is opened with the APPROVED test catalogue and an ACCEPTING ledger (the real
// decide), so - as before - the provider gate is open and the TPIG governance input alone decides the matrix.
const flagsOn = { evaluate: async () => ({ enabled: true }) as never, catalogue: CAT, read: ledgerAccepting(CAT, 'all') as never };

/** The REAL provider gate, with only its inputs injected. */
const realGate = (env: Record<string, string | undefined>) =>
  (c: typeof ctx, t: 'extension' | 'rpa') => salesNavRouteGate(c, t, { ...flagsOn, env });

type Tpig = { name: string; env: Record<string, string | undefined>; read: jest.Mock; catalogue?: typeof CAT; open: boolean; reason: string };
const accepting = () => jest.fn(ledgerAccepting(CAT, 'all'));
const none = () => jest.fn(ledgerAccepting(CAT, []));
const TPIG: Tpig[] = [
  { name: 'off (unset)', env: {}, read: accepting(), open: false, reason: 'tpig_agreement:not_evaluated' },
  { name: 'off ("ENFORCE" is not a mode)', env: { TPIG_ENFORCEMENT_MODE: 'ENFORCE', TPIG_ENFORCED_CATEGORIES: 'salesnav' }, read: accepting(), open: false, reason: 'tpig_agreement:not_evaluated' },
  { name: 'observe + accepted', env: { TPIG_ENFORCEMENT_MODE: 'observe', TPIG_ENFORCED_CATEGORIES: 'salesnav' }, read: accepting(), open: true, reason: 'cleared' },
  { name: 'observe + not accepted', env: { TPIG_ENFORCEMENT_MODE: 'observe', TPIG_ENFORCED_CATEGORIES: 'salesnav' }, read: none(), open: false, reason: 'tpig_agreement:required' },
  { name: 'observe + ledger unreadable', env: { TPIG_ENFORCEMENT_MODE: 'observe', TPIG_ENFORCED_CATEGORIES: 'salesnav' }, read: jest.fn(async () => LEDGER_UNREADABLE), open: false, reason: 'tpig_agreement:unreadable' },
  { name: 'enforce + accepted', env: { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'salesnav' }, read: accepting(), open: true, reason: 'cleared' },
  { name: 'enforce + not accepted', env: { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'salesnav' }, read: none(), open: false, reason: 'tpig_agreement:required' },
  { name: 'enforce + ledger unreadable', env: { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'salesnav' }, read: jest.fn(async () => LEDGER_UNREADABLE), open: false, reason: 'tpig_agreement:unreadable' },
  { name: 'enforce + ledger read throws', env: { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'salesnav' }, read: jest.fn(async () => { throw new Error('boom'); }), open: false, reason: 'tpig_agreement:unreadable' },
  { name: 'enforce + repository (draft) catalogue', env: { TPIG_ENFORCEMENT_MODE: 'enforce', TPIG_ENFORCED_CATEGORIES: 'salesnav' }, read: accepting(), catalogue: undefined as never, open: false, reason: 'tpig_agreement:draft_agreement' },
];

const gov = (t: Tpig) => tpigSalesNavGovernance({ env: t.env, read: t.read as never, catalogue: 'catalogue' in t ? t.catalogue : CAT, log: () => undefined });

describe('fixture sanity (else the matrix proves nothing)', () => {
  it('the real gate is open with the legal switch "true" and closed without it', async () => {
    expect(await realGate(CLEARED)(ctx, 'extension')).toEqual({ allowed: true, reason: 'cleared' });
    expect(await realGate({})(ctx, 'extension')).toEqual({ allowed: false, reason: 'legal_not_cleared' });
  });
  it('the accepting ledger really yields an allowed TPIG decision; the empty one does not', async () => {
    const d = await decideIntegrationAgreement({ organizationId: ORG, providerKey: SALESNAV_TPIG_PROVIDER_KEY }, { catalogue: CAT, read: ledgerAccepting(CAT, 'all') as never });
    expect(d).toMatchObject({ allowed: true, state: 'current' });
    expect((await decideIntegrationAgreement({ organizationId: ORG, providerKey: SALESNAV_TPIG_PROVIDER_KEY }, { catalogue: CAT, read: ledgerAccepting(CAT, []) as never })).allowed).toBe(false);
  });
});

describe('matrix: legal x TPIG (the adapter, over the REAL provider gate)', () => {
  describe.each(['extension', 'rpa'] as const)('transport %s', (t) => {
    it.each(TPIG.map((x) => [x.name, x] as const))('legal NOT cleared + TPIG %s -> legal_not_cleared; TPIG never consulted', async (_n, x) => {
      x.read.mockClear();
      const g = await realGate({})(ctx, t);
      expect(await gov(x)(ctx, t, g)).toEqual({ allowed: false, reason: 'legal_not_cleared' });
      expect(x.read).not.toHaveBeenCalled();
    });
    it.each(TPIG.map((x) => [x.name, x] as const))('legal cleared + TPIG %s', async (_n, x) => {
      const g = await realGate(CLEARED)(ctx, t);
      expect(g.allowed).toBe(true); // control: the provider gate is open, so the TPIG input alone decides
      expect(await gov(x)(ctx, t, g)).toEqual({ allowed: x.open, reason: x.reason });
    });
  });

  it('exactly two TPIG rows are open (observe/enforce + accepted); every other row is closed', () => {
    expect(TPIG.filter((x) => x.open).map((x) => x.name)).toEqual(['observe + accepted', 'enforce + accepted']);
  });

  it('every provider-gate refusal is preserved unchanged (flags, ack), even with TPIG enforce + accepted', async () => {
    const x = TPIG.find((r) => r.name === 'enforce + accepted')!;
    for (const reason of ['tenant_flag_off:salesnav_extraction', 'flag_unreadable:salesnav_extraction', 'ack_missing', 'ack_text_changed', 'ack_unreadable']) {
      expect(await gov(x)(ctx, 'extension', { allowed: false, reason })).toEqual({ allowed: false, reason });
    }
    // control: the same adapter opens on an open gate
    expect(await gov(x)(ctx, 'extension', { allowed: true, reason: 'cleared' })).toEqual({ allowed: true, reason: 'cleared' });
  });
});

describe('governance unreadable: every unreadable / shapeless answer is CLOSED', () => {
  const OPEN_GATE = { allowed: true, reason: 'cleared' };
  const accepted = async () => ({ mode: 'enforce' as const, decision: await decideIntegrationAgreement({ organizationId: ORG, providerKey: SALESNAV_TPIG_PROVIDER_KEY }, { catalogue: CAT, read: ledgerAccepting(CAT, 'all') as never }) });

  it('control: an assert answering an allowed salesnav decision opens', async () => {
    expect(await tpigSalesNavGovernance({ assert: accepted as never })(ctx, 'extension', OPEN_GATE)).toEqual({ allowed: true, reason: 'cleared' });
  });
  it.each<[string, () => Promise<unknown>, string]>([
    ['assert throws a generic error', async () => { throw new Error('network'); }, 'tpig_agreement:unreadable'],
    ['assert resolves undefined', async () => undefined, 'tpig_agreement:unreadable'],
    ['assert resolves a shapeless object', async () => ({}), 'tpig_agreement:unreadable'],
    ['assert resolves decision null (off)', async () => ({ mode: 'off', decision: null }), 'tpig_agreement:not_evaluated'],
    ['decision for another provider', async () => ({ mode: 'enforce', decision: { ...(await accepted()).decision, providerKey: 'social:linkedin' } }), 'tpig_agreement:provider_mismatch'],
    ['TpigAgreementRequired without a decision state', async () => { throw new TpigAgreementRequired({} as never); }, 'tpig_agreement:unreadable'],
  ])('%s -> closed', async (_n, assert, reason) => {
    expect(await tpigSalesNavGovernance({ assert: assert as never })(ctx, 'extension', OPEN_GATE)).toEqual({ allowed: false, reason });
  });
  it('an unresolved tenant (no UUID) is closed under enforce; control: the UUID tenant opens', async () => {
    const x = TPIG.find((r) => r.name === 'enforce + accepted')!;
    expect(await gov(x)({ organizationId: 'not-a-uuid', initiatedBy: 'u' }, 'extension', OPEN_GATE)).toEqual({ allowed: false, reason: 'tpig_agreement:tenant_unresolved' });
    expect((await gov(x)(ctx, 'extension', OPEN_GATE)).allowed).toBe(true);
  });
});

describe('through submitSalesNavExtraction (the engine selection consuming the adapter)', () => {
  const NOW = new Date('2026-11-28T12:00:00Z');
  const M1 = 'ACoAAAcpGovern000001';
  const LIST = 'https://www.linkedin.com/sales/lists/people/31337';
  async function world(env: Record<string, string | undefined>, tpig: Tpig) {
    const db = fakeDb();
    const quota = jest.fn(async () => ({ data: [{ granted: 25, consumed: 25, remaining: 125 }], error: null, status: 200 }));
    const rpc = leaseRpc(db, quota as never, () => NOW);
    const store = { table: db.table, rpc: rpc as never, now: () => NOW };
    await bindSalesNavMember(ctx, 'extension', M1, { table: db.table });
    const presence = { liveSessions: jest.fn(async () => [{ userId: ctx.initiatedBy, product: 'salesnav' as string | null }]) };
    const deps: EngineSelectionDeps = { gate: realGate(env) as never, governance: gov(tpig), presence, store,
      entitlement: { decide: async () => ({ decision: 'allowed' as const }) }, emit: async () => undefined };
    const out = await submitSalesNavExtraction({
      v: 1, source: 'manual', organizationId: ctx.organizationId, actingUserId: ctx.initiatedBy, provider: 'linkedin_sales_navigator',
      url: LIST, workflow: null, idempotencyKey: null, requestedPolicy: 'interactive',
    }, deps);
    return { out, runs: db.t.salesnav_extraction_runs ?? [] };
  }
  const row = (n: string) => TPIG.find((r) => r.name === n)!;

  it('legal NOT cleared + TPIG enforce accepted -> refused before any run (the SN legal switch wins regardless of TPIG)', async () => {
    const w = await world({}, row('enforce + accepted'));
    expect(w.out).toEqual({ outcome: 'refused', reason: 'gate_closed', retryable: false, gates: { extension: 'legal_not_cleared', rpa: 'legal_not_cleared' } });
    expect(w.runs).toHaveLength(0);
  });
  it('legal cleared + TPIG off -> refused not_evaluated on both engines, no run', async () => {
    const w = await world(CLEARED, row('off (unset)'));
    expect(w.out).toEqual({ outcome: 'refused', reason: 'gate_closed', retryable: false, gates: { extension: 'tpig_agreement:not_evaluated', rpa: 'tpig_agreement:not_evaluated' } });
    expect(w.runs).toHaveLength(0);
  });
  it('legal cleared + TPIG enforce unreadable -> refused unreadable, no run', async () => {
    const w = await world(CLEARED, row('enforce + ledger unreadable'));
    expect(w.out).toMatchObject({ outcome: 'refused', gates: { extension: 'tpig_agreement:unreadable', rpa: 'tpig_agreement:unreadable' } });
    expect(w.runs).toHaveLength(0);
  });
  it('control: legal cleared (extension only) + TPIG enforce accepted -> the extension is selected; rpa reports its own legal stop', async () => {
    const w = await world({ SALESNAV_EXTENSION_LEGAL_CLEARED: 'true' }, row('enforce + accepted'));
    expect(w.out).toMatchObject({ outcome: 'engine_selected', engine: 'extension' });
    expect(w.runs).toHaveLength(1);
  });
});
