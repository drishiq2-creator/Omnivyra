/**
 * P1b pin (CT decision A, 2026-12-11): ONE switch, TPIG_ENFORCED_CATEGORIES=social, covers every social:* provider,
 * every community:* connector AND every extension engagement command. Each of them must resolve, in the REPOSITORY
 * catalogue, to category 'social' and agreement 'social-platforms'. The extension platforms are read from the
 * extension command schema itself (not re-typed here); the key mapping is the shared adapter socialProviderKey.
 */
import * as fs from 'fs';
import * as path from 'path';
import catalogueJson from '../../../config/integration-agreements/catalogue.json';
import { getAgreementCatalogue, resolveProvider } from '../../services/tpig/agreementCatalogue';
import { tpigRequestCategory } from '../../services/tpig/governanceService';
import { socialProviderKey } from '../../services/tpig/integrationGate';

const ROOT = path.resolve(__dirname, '../../..');
const repo = getAgreementCatalogue();

/** The platform list the extension command schema registers validators for (`for (const platform of [...])`). */
export function extensionPlatformsFrom(source: string): string[] {
  const m = source.match(/for \(const platform of \[([^\]]+)\]\)/);
  if (!m) throw new Error('extension command schema: platform list not found (the pin must be updated, not skipped)');
  const list = [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  if (list.length === 0) throw new Error('extension command schema: empty platform list');
  return list;
}

describe('one category switch covers social, community and the extension commands', () => {
  const communityKeys = (catalogueJson as { providers: Array<{ key: string }> }).providers.map((p) => p.key).filter((k) => k.startsWith('community:'));
  const extensionPlatforms = extensionPlatformsFrom(fs.readFileSync(path.join(ROOT, 'backend/services/extensionCommandSchema.ts'), 'utf8'));

  it('the catalogue has community connectors and the schema has extension platforms (the pin is not vacuous)', () => {
    expect(communityKeys.length).toBeGreaterThanOrEqual(5);
    expect(extensionPlatforms).toEqual(expect.arrayContaining(['linkedin', 'facebook', 'instagram', 'twitter']));
  });
  it('every community:* connector resolves to category social and agreement social-platforms', () => {
    for (const k of communityKeys) {
      const p = resolveProvider(repo, k);
      expect([k, p?.category, p?.agreementId]).toEqual([k, 'social', 'social-platforms']);
      expect(tpigRequestCategory({ providerKey: k }, repo)).toBe('social');
    }
  });
  it('every extension engagement-command platform maps (socialProviderKey) to a catalogued social provider under social-platforms', () => {
    for (const platform of extensionPlatforms) {
      const key = socialProviderKey(platform)!;
      const p = resolveProvider(repo, key);
      expect([platform, key, p?.category, p?.agreementId]).toEqual([platform, key, 'social', 'social-platforms']);
      expect(tpigRequestCategory({ providerKey: key }, repo)).toBe('social');
    }
  });
  it('failing controls: a missing or empty platform list throws instead of passing vacuously', () => {
    expect(() => extensionPlatformsFrom('const nothing = 1;')).toThrow(/not found/);
    expect(() => extensionPlatformsFrom('for (const platform of [ ])')).toThrow();
    expect(extensionPlatformsFrom("for (const platform of ['linkedin', 'x'])")).toEqual(['linkedin', 'x']);
  });
});
