/**
 * CSV client (2026-12-06), G/CT (c) - the browser wizard and the server use ONE
 * opt-out key screen and ONE yes/no vocabulary.
 *
 *  - manualAdapter's exported screen IS the shared module's (same function
 *    objects), and both agree over a corpus of real CRM headings;
 *  - the registry's four restriction keys are exactly the server's four fields,
 *    all submittable, all tenant-confirmed;
 *  - every token the client forecasts as readable parses on the server, and a
 *    value the client forecasts as unreadable is REFUSED by the server (never
 *    read as "no restriction");
 *  - the mapping engine never offers an opt-out for a plain Email / Phone column,
 *    and always asks the tenant to confirm one for an Unsubscribe column.
 */

import * as shared from '../../../lib/leadIngestion/contactPreferenceKeys';
import * as adapter from '../../services/leadIngestion/adapters/manualAdapter';
import { CANONICAL_FIELDS, contactRestrictionKeys } from '../../services/leadMapping/canonicalFieldRegistry';
import { SUBMITTABLE_TARGETS } from '../../../lib/prospects/import/submittableTargets';
import { OPT_OUT_TOKENS, isReadableOptOutValue } from '../../../lib/prospects/import/applyMapping';
import { proposeFieldMappings } from '../../services/leadMapping/mappingEngine';

const CORPUS = [
  'Unsubscribe', 'Unsubscribed', 'opt_out', 'OptOut', 'Opt-Out', 'Opted Out', 'HasOptedOutOfEmail',
  'DoNotEmail', 'DoNotCall', 'do_not_contact', 'DNC', 'Email Opt Out', 'Consent Withdrawn',
  'GDPR_Consent', 'marketing_consent', 'email_opt_in', 'OptIn', 'Opted In', 'Permission to contact',
  'Withdrew Consent', 'Consent Revoked',
  // G review F-3 / F-5 / S-8 (2026-12-06)
  'Accepts Email Marketing', 'Subscribed', 'Email Subscription', 'Contactable', 'GDPR', 'AllowEmail',
  'Unsubscription', 'unsub', 'EMAIL_BLACKLISTED', 'Suppressed', 'Remove', 'No Contact', 'Abgemeldet', 'Désinscrit', 'Baja',
  'opt­out', 'opt‑out', 'Marketing permission',
  'Permissions', 'Permission Level', 'Removed At', 'Allowance',
  'optOut', 'emailOptOut', 'phoneOptOut', 'consentWithdrawn',
  'Email', 'Phone', 'Company', 'Notes', 'Status', 'TodoNotes',
];

describe('one key screen for client and server', () => {
  it('manualAdapter re-exports the shared functions themselves', () => {
    expect(adapter.findUnsupportedOptOutKey).toBe(shared.findUnsupportedOptOutKey);
    expect(adapter.unsupportedOptOutKeyMessage).toBe(shared.unsupportedOptOutKeyMessage);
    expect(adapter.CONTACT_PREFERENCE_FIELDS).toBe(shared.CONTACT_PREFERENCE_FIELDS);
  });

  it('server key screen and client heading screen agree on every corpus heading', () => {
    let flagged = 0;
    for (const h of CORPUS) {
      const server = adapter.findUnsupportedOptOutKey({ [h]: 'x' }) !== null;
      const client = shared.contactPreferenceHeadingKind(h);
      // The client additionally requires the four EXACT names to be mapped
      // (the server accepts them as keys, but only if they are sent).
      if (shared.isContactPreferenceField(h)) {
        expect(server).toBe(false);
        expect(client).toBe('exact');
      } else {
        expect(client !== null).toBe(server);
      }
      if (server) flagged += 1;
    }
    // Vacuity guard: the corpus exercises both outcomes.
    expect(flagged).toBeGreaterThan(10);
    expect(CORPUS.filter((h) => shared.contactPreferenceHeadingKind(h) === null).length).toBeGreaterThan(3);
  });
});

describe('owner Q1: consent vs withdrawal headings', () => {
  it('consent / opt-in / permission headings screen as consent; withdrawals as opt-out', () => {
    for (const h of ['GDPR Consent', 'Marketing Consent', 'Opted In', 'opt-in', 'Permission to contact']) {
      expect(shared.contactPreferenceHeadingKind(h)).toBe('consent');
    }
    for (const h of ['Withdrew Consent', 'Consent Revoked', 'Consent Withdrawn']) {
      expect(shared.contactPreferenceHeadingKind(h)).toBe('opt_out');
    }
  });
});

describe('the registry, the submittable list and the server fields agree', () => {
  it('the four restriction keys are exactly the server fields, all submittable', () => {
    expect([...contactRestrictionKeys()].sort()).toEqual([...shared.CONTACT_PREFERENCE_FIELDS].sort());
    for (const k of shared.CONTACT_PREFERENCE_FIELDS) expect((SUBMITTABLE_TARGETS as readonly string[]).includes(k)).toBe(true);
  });

  it('restriction keys are trim-only text (no client type check) and every synonym screens as a restriction', () => {
    const defs = CANONICAL_FIELDS.filter((f) => f.contactRestriction);
    expect(defs).toHaveLength(4);
    for (const d of defs) {
      expect(d.defaultTransformation).toBe('trim');
      expect(d.dataType).toBe('text');
      for (const s of d.synonyms) expect(shared.contactPreferenceHeadingKind(s)).not.toBeNull();
    }
  });
});

describe('one yes/no vocabulary', () => {
  it('every client-readable token parses on the server', () => {
    for (const t of OPT_OUT_TOKENS) expect(() => adapter.parseOptOutValue(t, 'optOut')).not.toThrow();
  });

  it('a value the client forecasts as unreadable is REFUSED by the server, never read as "no"', () => {
    const corpus = ['maybe', '2', 'unknown', 'n/a', 'si'];
    for (const v of corpus) {
      expect(isReadableOptOutValue(v)).toBe(false);
      expect(() => adapter.parseOptOutValue(v, 'optOut')).toThrow(adapter.ManualInputError);
    }
  });

  it('control: the server reads "yes" as a restriction and "no" as none', () => {
    expect(adapter.parseOptOutValue('yes', 'optOut')).toBe(true);
    expect(adapter.parseOptOutValue('no', 'optOut')).toBe(false);
  });
});

describe('the mapping engine', () => {
  const propose = (headers: Record<string, string[]>) =>
    proposeFieldMappings({
      organizationId: '00000000-0000-4000-8000-0000000000aa',
      source: 'csv',
      headers: Object.keys(headers),
      samples: headers,
    } as unknown as Parameters<typeof proposeFieldMappings>[0]);

  it('an Unsubscribe column is proposed as optOut and must be confirmed', async () => {
    const r = await propose({ Unsubscribe: ['yes', 'no'] });
    const p = r.proposals[0];
    expect(p.candidate?.target).toBe('optOut');
    expect(p.status).toBe('review_required');
    expect(p.ambiguity?.reason).toBe('contact_restriction');
  });

  it('control: plain Email / Phone columns are never offered an opt-out', async () => {
    const r = await propose({ Email: ['a@example.com'], Phone: ['+14155550100'] });
    for (const p of r.proposals) {
      const offered = [p.candidate?.target, ...p.alternatives.map((a) => a.target)];
      for (const k of shared.CONTACT_PREFERENCE_FIELDS) expect(offered).not.toContain(k);
    }
  });
});
