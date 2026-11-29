/**
 * W3 (integration, 2026-11-29): the shared submitPage path applies Agent E's envelope rule
 * (browserSecurity/pageReadResult.validatePageEnvelope) - ONE copy of the rule, no local stand-in.
 *
 * The corpus below was recorded against B's local stand-in (automationControlPlane/pageEnvelope.ts, copied from E at
 * 6261fcf55) and is asserted unchanged against E's module: the repoint changes no decision.
 * Failing controls: point loop.ts back at '../automationControlPlane/pageEnvelope' (source pin fails), or change any
 * E rule (a corpus row fails).
 */
import fs from 'fs';
import path from 'path';
import { validatePageEnvelope } from '../../services/browserSecurity/pageReadResult';

const ROOT = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const lead = (i: number) => ({ name: `Lead ${i}`, title: 'VP', company: 'Acme', profileUrl: `https://www.linkedin.com/in/x${i}` });
const deep = (n: number): unknown => (n === 0 ? 'x' : { a: deep(n - 1) });
const withProto = JSON.parse('[{"__proto__":{"polluted":true}}]');

// [label, input, maxLeads, expected]
const CORPUS: Array<[string, unknown, unknown, { ok: true } | { ok: false; reason: string }]> = [
  ['not an object', null, 5, { ok: false, reason: 'not_object' }],
  ['unknown, no leads', { outcome: 'unknown', leads: undefined }, 5, { ok: true }],
  ['unknown, empty leads', { outcome: 'unknown', leads: [] }, 5, { ok: true }],
  ['unknown with leads', { outcome: 'unknown', leads: [lead(1)] }, 5, { ok: false, reason: 'unknown_with_leads' }],
  ['other outcome', { outcome: 'refused', leads: [] }, 5, { ok: false, reason: 'outcome' }],
  ['ok, leads not array', { outcome: 'ok', leads: {} }, 5, { ok: false, reason: 'leads_not_array' }],
  ['ok, within reservation', { outcome: 'ok', leads: [lead(1), lead(2)], hasNextPage: true, listTotal: 40 }, 2, { ok: true }],
  ['ok, over reservation', { outcome: 'ok', leads: [lead(1), lead(2), lead(3)] }, 2, { ok: false, reason: 'leads_over_reservation' }],
  ['ok, reservation not a number', { outcome: 'ok', leads: [lead(1)] }, 'x', { ok: false, reason: 'leads_over_reservation' }],
  ['ok, prototype key', { outcome: 'ok', leads: withProto }, 5, { ok: false, reason: 'forbidden_key' }],
  ['ok, constructor key', { outcome: 'ok', leads: [{ constructor: 1 }] }, 5, { ok: false, reason: 'forbidden_key' }],
  ['ok, too deep', { outcome: 'ok', leads: [deep(8)] }, 5, { ok: false, reason: 'too_deep' }],
  ['ok, not plain object', { outcome: 'ok', leads: [new Date(0)] }, 5, { ok: false, reason: 'not_plain_object' }],
  ['ok, oversized', { outcome: 'ok', leads: [{ name: 'x'.repeat(262_200) }] }, 5, { ok: false, reason: 'size' }],
  ['ok, bad hasNextPage', { outcome: 'ok', leads: [], hasNextPage: 'yes' }, 5, { ok: false, reason: 'has_next_page' }],
  ['ok, null hasNextPage', { outcome: 'ok', leads: [], hasNextPage: null, listTotal: null }, 5, { ok: true }],
  ['ok, negative listTotal', { outcome: 'ok', leads: [], listTotal: -1 }, 5, { ok: false, reason: 'list_total' }],
  ['ok, listTotal over cap', { outcome: 'ok', leads: [], listTotal: 10_000_001 }, 5, { ok: false, reason: 'list_total' }],
  ['ok, listTotal float', { outcome: 'ok', leads: [], listTotal: 1.5 }, 5, { ok: false, reason: 'list_total' }],
];

describe('W3: submitPage uses E\'s envelope rule (one copy)', () => {
  it('loop.ts imports validatePageEnvelope from browserSecurity/pageReadResult, and the local stand-in is gone', () => {
    const loop = read('services/salesNav/loop.ts');
    expect(loop).toMatch(/import \{ validatePageEnvelope \} from '\.\.\/browserSecurity\/pageReadResult';/);
    expect(loop).not.toMatch(/automationControlPlane\/pageEnvelope/);
    expect(fs.existsSync(path.join(ROOT, 'services/automationControlPlane/pageEnvelope.ts'))).toBe(false);
    // the scenario the pin protects exists: submitPage really calls the rule with the reservation
    expect(loop).toMatch(/validatePageEnvelope\(\s*\{ outcome: input\.outcome, leads: input\.leads/);
  });

  it.each(CORPUS)('%s -> the same decision the stand-in made', (_label, input, maxLeads, expected) => {
    expect(validatePageEnvelope(input as never, { maxLeads })).toEqual(expected);
  });
});
