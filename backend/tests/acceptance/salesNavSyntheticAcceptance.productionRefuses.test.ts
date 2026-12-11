/**
 * SN-SYNTHETIC-ACCEPTANCE, part 3 of 3: PRODUCTION CONFIGURATION REFUSES THE SYNTHETIC AUTHORISATION.
 *
 * The acceptance suites open the Sales Navigator legal switch, authorise the seat-evidence mechanism, lift the managed
 * browser login block and inject a reader session - ALL through test DI (LEGAL_TEST_ENV, AccountGateDeps,
 * EngineSelectionDeps, SalesNavDispatcherDeps), never through process.env and never by editing production code. This
 * suite proves the other half: with the PRODUCTION defaults (no DI), every one of those doors is still closed, and no
 * production source file refers to the harness. Each closed answer is paired with a control that opens it under the
 * harness's own DI, so the closed answers are not vacuous. Needs no database: it always runs (CI included).
 */
/* eslint-disable @typescript-eslint/no-explicit-any, import/first */
// synthetic key material only (the session store loads the config module); never a real key, no .env read
jest.mock('@/config', () => ({ config: { ENCRYPTION_KEY: 'e'.repeat(64), ENCRYPTION_KEY_PREVIOUS: undefined } }));
import fs from 'fs';
import path from 'path';
import { salesNavLegalCleared, salesNavLegalSwitch, salesNavRouteGate } from '../../services/salesNav/gate';
import { AUTHORISED_SUBSCRIPTION_MECHANISMS } from '../../services/salesNav/accountEligibility';
import { checkAccountEligibility, NO_SUBSCRIPTION_VERIFIER } from '../../services/salesNav/accountEligibilityGate';
import { seatEvidenceSubscriptionPort } from '../../services/salesNav/seatEvidence';
import { SALESNAV_ELIGIBILITY_MECHANISM } from '../../services/salesNav/contract';
import { buildSalesNavReadiness } from '../../services/salesNav/readiness';
import { salesNavProductionGovernance } from '../../services/automationControlPlane/executionGovernance';
import { RPA_LOGIN_DISABLED } from '../../services/rpaWorker/rpaLoginBlock';
import { rpaTenantSessionEligibility } from '../../services/rpaWorker/tenantSessionEligibility';
import { playwrightEligibilityFor } from '../../services/sessionAvailability/sessionAvailability';
import { salesNavWorkerDispatchEnabled } from '../../services/workerDispatch/dispatchFlag';
import { GOVERNANCE_NOT_WIRED, READER_SESSION_NOT_WIRED } from '../../services/workerDispatch/salesNavDispatchPorts';
import { evidence, LEGAL_TEST_ENV } from './salesNavSyntheticAcceptance.harness';

const ev = evidence('production');
const ORG = '5a1e3000-0000-4000-8000-000000000001';
const USER = '5a1e3000-0000-4000-8000-000000000012';
const MEMBER = 'ACoAAASynthAccept3ExtBound01';
const ctx = { organizationId: ORG, initiatedBy: USER };
/** A port that answers exactly what the harness's seat evidence answers: verified by the Super Admin mechanism. */
const VERIFIED_SEAT = { readMemberSubscriptionEligibility: async () => ({ state: 'verified' as const, mechanism: SALESNAV_ELIGIBILITY_MECHANISM, verifiedAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 86400_000).toISOString() }) };
const BOUND = { path: 'salesnav_member_bindings', memberFor: async () => MEMBER, boundInCompany: async () => true, bind: async () => ({}) } as any;
const ACTIVE = async () => 'active' as const;

afterAll(() => ev.write());

describe('production configuration refuses the synthetic authorisation', () => {
  it('the legal switches: never set in this process; closed by default; open ONLY under the harness DI object', async () => {
    for (const t of ['extension', 'rpa'] as const) {
      ev.check('8 Production refuses', `${salesNavLegalSwitch(t)} present in process.env`, false, Object.prototype.hasOwnProperty.call(process.env, salesNavLegalSwitch(t)));
      ev.check('8 Production refuses', `salesNavLegalCleared('${t}') with the production default (process.env)`, false, salesNavLegalCleared(t));
      ev.check('8 Production refuses', `CONTROL: salesNavLegalCleared('${t}', LEGAL_TEST_ENV)`, true, salesNavLegalCleared(t, LEGAL_TEST_ENV));
    }
    const evaluate = jest.fn(async () => ({ enabled: true }));
    ev.check('8 Production refuses', 'the route gate with production defaults', { allowed: false, reason: 'legal_not_cleared' }, await salesNavRouteGate(ctx, 'extension', { evaluate: evaluate as any }));
    ev.check('8 Production refuses', 'the route gate read no company flag (stopped at the legal switch)', 0, evaluate.mock.calls.length);
    // the harness never mutated the frozen object it hands to the gate
    ev.check('8 Production refuses', 'LEGAL_TEST_ENV is frozen (a test-local object)', true, Object.isFrozen(LEGAL_TEST_ENV));
  });

  it('integration (CT/G ruling): seat evidence is authorised ONLY through the adapter over C\'s read - a hand-built "verified" is refused; no record is refused', async () => {
    ev.check('8 Production refuses', 'AUTHORISED_SUBSCRIPTION_MECHANISMS (production) = the Super Admin seat evidence and (060) the Company Admin attestation only', [SALESNAV_ELIGIBILITY_MECHANISM, 'company_admin_seat_attestation'],[...AUTHORISED_SUBSCRIPTION_MECHANISMS]);
    const forged = await checkAccountEligibility(ORG, USER, { membership: ACTIVE, binding: BOUND, subscription: VERIFIED_SEAT });
    ev.check('8 Production refuses', 'account gate, a HAND-BUILT verified answer (not from the adapter)', { eligible: false, reason: 'subscription_unverified' }, { eligible: forged.eligible, reason: (forged as any).reason });
    // the production default port over a database with NO seat record (an empty table double: no live client)
    const empty = { table: () => { const q: any = { select: () => q, eq: () => q, limit: async () => ({ data: [], error: null, status: 200 }) }; return q; } } as any;
    const noRecord = await checkAccountEligibility(ORG, USER, { membership: ACTIVE, binding: BOUND, store: empty });
    ev.check('8 Production refuses', 'account gate, the production port, NO seat record', { eligible: false, reason: 'subscription_unverified' }, { eligible: noRecord.eligible, reason: (noRecord as any).reason });
    ev.check('8 Production refuses', 'NO_SUBSCRIPTION_VERIFIER (opt-out port) still answers unverified', { state: 'unverified', mechanism: null }, await NO_SUBSCRIPTION_VERIFIER.readMemberSubscriptionEligibility(ORG, MEMBER));
    // CONTROL: a valid record read through the production adapter is eligible
    const valid = { table: () => { const q: any = { select: () => q, eq: () => q, limit: async () => ({ data: [{ mechanism: SALESNAV_ELIGIBILITY_MECHANISM, evidence_ref: 'SYNTH-SEAT-CTRL', verified_at: new Date(Date.now() - 60_000).toISOString(), expires_at: new Date(Date.now() + 86400_000).toISOString(), revoked_at: null }], error: null, status: 200 }) }; return q; } } as any;
    const control = await checkAccountEligibility(ORG, USER, { membership: ACTIVE, binding: BOUND, subscription: seatEvidenceSubscriptionPort(valid) });
    ev.check('8 Production refuses', 'CONTROL: a valid seat record through the production adapter is eligible', true, control.eligible);
  });

  it('the production governance (TPIG off) closes even an OPEN provider gate', async () => {
    const d = await salesNavProductionGovernance({ membership: ACTIVE, binding: BOUND, subscription: VERIFIED_SEAT })(ctx, 'extension', { allowed: true, reason: 'cleared' });
    ev.check('8 Production refuses', 'production governance on an open gate', false, d.allowed);
    ev.put('productionGovernanceReason', d.reason);
  });

  it('managed Playwright: hand-over login disabled, dispatch off, ports fail closed, readiness unavailable', async () => {
    ev.check('8 Production refuses', 'RPA_LOGIN_DISABLED (hand-over routes, owner: forever)', true, RPA_LOGIN_DISABLED);
    // C11: the Playwright block is lifted for server-sign-in sessions only; an unreadable session store never selects
    const unreadable = () => { throw new Error('session store unreachable (test)'); };
    ev.check('8 Production refuses', 'production session eligibility (store unreadable)', { eligible: false, reason: 'unreadable', detail: 'read_failed' },
      await rpaTenantSessionEligibility({ table: unreadable as never }).forMember({ organizationId: ORG, memberId: MEMBER, userId: USER }));
    ev.check('8 Production refuses', 'production Playwright availability (no worker)', { eligible: false, reason: 'worker_unavailable' },
      await playwrightEligibilityFor({ organizationId: ORG, memberId: MEMBER, userId: USER }, { worker: { available: async () => false } } as any));
    ev.check('8 Production refuses', 'SALESNAV_WORKER_DISPATCH_ENABLED (this process)', false, salesNavWorkerDispatchEnabled());
    ev.check('8 Production refuses', 'CONTROL: the dispatch flag opens only on exactly "true"', true, salesNavWorkerDispatchEnabled({ SALESNAV_WORKER_DISPATCH_ENABLED: 'true' }));
    ev.check('8 Production refuses', 'unwired dispatch governance port', { decision: 'unreadable', reason: 'governance_not_wired' }, await GOVERNANCE_NOT_WIRED(ctx, 'rpa'));
    ev.check('8 Production refuses', 'unwired reader-session port (no browser)', { ok: false, code: 'not_wired' }, await READER_SESSION_NOT_WIRED.open({ organizationId: ORG, memberId: MEMBER, urlKind: 'lead_list', userId: USER }));
    const r = buildSalesNavReadiness({ extensionGate: { allowed: false, reason: 'legal_not_cleared' } });   // P2c3 (G C-1): the retired notice fields are not inputs any more
    ev.check('8 Production refuses', 'readiness (production env): provider authorisation', { extension: false, playwright: false }, r.providerAuthorisation);
    ev.check('8 Production refuses', 'readiness (production env): Chrome engine', 'unavailable', r.engines.chrome.status);
    ev.check('8 Production refuses', 'readiness (production env): Playwright engine reasons include legal_not_cleared', true,
      r.engines.playwright.reasons.includes('legal_not_cleared'));
  });

  it('no production source file refers to the harness or its synthetic authorisation', () => {
    const root = path.resolve(__dirname, '../../..');
    const MARKERS = ['salesNavSyntheticAcceptance', 'LEGAL_TEST_ENV', 'SYNTH-SEAT-', 'SN_ACCEPT_PG_URL', 'synthetic-acceptance-sn-1'];
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (['node_modules', '.next', 'tests', '__tests__'].includes(e.name)) continue;
          walk(p);
        } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
          const s = fs.readFileSync(p, 'utf8');
          for (const m of MARKERS) if (s.includes(m)) hits.push(`${path.relative(root, p)}: ${m}`);
        }
      }
    };
    for (const d of ['backend', 'pages', 'lib', 'components', 'hooks']) if (fs.existsSync(path.join(root, d))) walk(path.join(root, d));
    ev.check('8 Production refuses', 'production files referring to the harness / synthetic authorisation', [], hits);
  });
});
