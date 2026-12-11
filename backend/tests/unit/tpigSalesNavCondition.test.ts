/**
 * TPIG Phase B, WS-C - category 9, Sales Navigator. The pure composer adds the TPIG provider agreement as an EXTRA
 * condition after the existing salesNavRouteGate; the Sales Navigator refusal (legal_not_cleared first) always wins.
 * The REAL salesNavRouteGate is used, with its flag inputs injected. (SN switch-on P2, 2026-12-11: gate.ts step 4 now
 * DECIDES the SN agreement itself - see the wiring pin at the end; this composer stays execution governance's.)
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { salesNavRouteGate } from '../../services/salesNav/gate';
import { composeSalesNavWithTpig, SALESNAV_TPIG_ENTRY_POINT, SALESNAV_TPIG_PROVIDER_KEY } from '../../services/tpig/salesNavTpigCondition';
import { decideIntegrationAgreement, type TpigDecision } from '../../services/tpig/governanceService';
import { ORG, approvedCatalogue, ledgerAccepting } from '../helpers/tpigGateHarness';

const CAT = approvedCatalogue();
const ctx = { organizationId: ORG } as never;
const flagsOn = { evaluate: async () => ({ enabled: true }) as never };

async function acceptedTpig(): Promise<TpigDecision> {
  return decideIntegrationAgreement(
    { organizationId: ORG, providerKey: SALESNAV_TPIG_PROVIDER_KEY, entryPoint: SALESNAV_TPIG_ENTRY_POINT },
    { catalogue: CAT, read: ledgerAccepting(CAT, 'all') as never },
  );
}
async function refusedTpig(): Promise<TpigDecision> {
  return decideIntegrationAgreement(
    { organizationId: ORG, providerKey: SALESNAV_TPIG_PROVIDER_KEY },
    { catalogue: CAT, read: ledgerAccepting(CAT, []) as never },
  );
}

describe('composeSalesNavWithTpig', () => {
  it('fixture sanity: the accepted TPIG decision really is allowed (else the tests below prove nothing)', async () => {
    const d = await acceptedTpig();
    expect(d).toMatchObject({ allowed: true, state: 'current', providerKey: SALESNAV_TPIG_PROVIDER_KEY });
    expect((await refusedTpig()).allowed).toBe(false);
  });

  it.each([undefined, '', 'false', 'TRUE', '1', 'yes'])(
    'legal switch %p: CLOSED with legal_not_cleared even with an accepted TPIG agreement (acceptance is not LinkedIn permission)',
    async (v) => {
      const env: Record<string, string | undefined> = {};
      if (v !== undefined) env.SALESNAV_EXTENSION_LEGAL_CLEARED = v;
      const gate = await salesNavRouteGate(ctx, 'extension' as never, { ...flagsOn, env });
      expect(gate).toEqual({ allowed: false, reason: 'legal_not_cleared' });
      expect(composeSalesNavWithTpig(gate, await acceptedTpig())).toEqual({ allowed: false, reason: 'legal_not_cleared' });
    },
  );

  it('every Sales Navigator refusal reason is preserved first and unchanged', async () => {
    const accepted = await acceptedTpig();
    for (const reason of ['legal_not_cleared', 'tenant_flag_off:salesnav_extraction', 'flag_unreadable:x', 'notice_not_final', 'tpig_agreement:required', 'tpig_agreement:unreadable']) {
      expect(composeSalesNavWithTpig({ allowed: false, reason }, accepted)).toEqual({ allowed: false, reason });
      expect(composeSalesNavWithTpig({ allowed: false, reason }, await refusedTpig())).toEqual({ allowed: false, reason });
    }
  });

  it('Sales Navigator cleared + TPIG not accepted -> closed with the TPIG state', async () => {
    expect(composeSalesNavWithTpig({ allowed: true, reason: 'cleared' }, await refusedTpig()))
      .toEqual({ allowed: false, reason: 'tpig_agreement:required' });
  });

  it('a missing TPIG decision, or one for another provider, is closed (never allowed by default)', async () => {
    expect(composeSalesNavWithTpig({ allowed: true, reason: 'cleared' }, null).allowed).toBe(false);
    expect(composeSalesNavWithTpig({ allowed: true, reason: 'cleared' }, undefined).allowed).toBe(false);
    const other = { ...(await acceptedTpig()), providerKey: 'social:linkedin' };
    expect(composeSalesNavWithTpig({ allowed: true, reason: 'cleared' }, other)).toEqual({ allowed: false, reason: 'tpig_agreement:provider_mismatch' });
  });

  it('BOTH allowed -> allowed (the only open combination; control for every closed case above)', async () => {
    expect(composeSalesNavWithTpig({ allowed: true, reason: 'cleared' }, await acceptedTpig())).toEqual({ allowed: true, reason: 'cleared' });
  });

  it('the repository texts are drafts: even an "accepted" ledger row cannot open Sales Navigator today', async () => {
    const d = await decideIntegrationAgreement({ organizationId: ORG, providerKey: SALESNAV_TPIG_PROVIDER_KEY }, { read: ledgerAccepting(CAT, 'all') as never });
    expect(d.state).toBe('draft_agreement');
    expect(composeSalesNavWithTpig({ allowed: true, reason: 'cleared' }, d).allowed).toBe(false);
  });

  // NAMED CONTRACT CHANGE (SN switch-on P2, CT D1 2026-12-11): the route gate now DECIDES the SN agreement (step 4,
  // decideIntegrationAgreement - mode-independent). It still never ASSERTS (that would make SN depend on the TPIG mode)
  // and never composes (composeSalesNavWithTpig stays execution governance's, governanceTpig.ts).
  it('gate.ts decides the SN agreement (decide), never asserts it and never imports the composer', () => {
    const src = readFileSync(join(process.cwd(), 'backend/services/salesNav/gate.ts'), 'utf8');
    expect(src).toMatch(/\bdecideIntegrationAgreement\b/);
    expect(src).not.toMatch(/\bassertIntegrationAgreement\b/);
    expect(src).not.toMatch(/\bcomposeSalesNavWithTpig\b/);
    expect(src).not.toMatch(/\btpigEnforcementMode/);
    // control: the probes do find the tokens where they exist
    expect(readFileSync(join(process.cwd(), 'backend/services/tpig/salesNavTpigCondition.ts'), 'utf8')).toMatch(/\bcomposeSalesNavWithTpig\b/);
    expect(readFileSync(join(process.cwd(), 'backend/services/automationControlPlane/governanceTpig.ts'), 'utf8')).toMatch(/\bassertIntegrationAgreement\b/);
  });
});
