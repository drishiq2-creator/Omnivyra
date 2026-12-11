/**
 * SN §3: an APPROVED test catalogue whose Sales Navigator agreement carries a `seat_attestation` section (the repository's
 * SN agreement is a draft fixture, so no attestation wording exists there). TEST ONLY - injected through the deps.
 */
import catalogueJson from '../../../config/integration-agreements/catalogue.json';
import { type AgreementCatalogue, loadAgreementCatalogue } from '../../services/tpig/agreementCatalogue';
import { seatAttestationText } from '../../services/salesNav/seatAttestationText';

export function snAttestationCatalogue(version = 'v1'): AgreementCatalogue {
  return loadAgreementCatalogue(catalogueJson as never, [
    { agreementId: 'tpig-general', kind: 'general', providerKey: null, version: 'g-1', status: 'approved', publishedAt: '2026-12-01T00:00:00.000Z',
      material: true, title: 'General', sections: [{ heading: 'S', body: 'General terms.' }], scopes: [] },
    { agreementId: 'provider-salesnav-linkedin_sales_navigator', kind: 'provider', providerKey: 'salesnav:linkedin_sales_navigator', version,
      status: 'approved', publishedAt: '2026-12-01T00:00:00.000Z', material: true, title: 'Sales Navigator (TEST)', scopes: ['page_transfer'],
      sections: [{ heading: 'Transfer', body: 'Pages are transferred.' },
        { heading: 'Seat attestation', body: 'I confirm the named account holds a paid Sales Navigator seat our company may use.', role: 'seat_attestation' }] },
  ] as never);
}

/** The wording (version + sha256 + text) of snAttestationCatalogue(version). */
export function snAttestationWording(version = 'v1'): { text: string; sha256: string; version: string } {
  const w = seatAttestationText(snAttestationCatalogue(version));
  if (w.status !== 'ok') throw new Error(`test catalogue has no attestation wording: ${w.reason}`);
  return { text: w.text, sha256: w.sha256, version: w.version };
}
