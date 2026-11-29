/**
 * Round 4 (Agent A) - the PURE provider-evidence evaluators (sessionAvailability/providerAuthEvidence.ts).
 * Each refusal is paired with its passing control. New module: on 69eefa570 this file cannot load (fails).
 */
import {
  evaluateExtensionProviderEvidence, evaluatePlaywrightProviderEvidence, extensionAttestationRequired,
  PROVIDER_ATTESTATION_MAX_AGE_MS, SALESNAV_EXTENSION_ATTESTATION_REQUIRED_ENV,
} from '../../services/sessionAvailability/providerAuthEvidence';

const M1 = 'ACoAAAauthEvid000001';
const M2 = 'ACoAAAauthEvid000002';
const URN = `urn:li:fsd_profile:${M1}`;
const ok = { source: 'linkedin_tab', observedAgeMs: 0 };

describe('extension evidence', () => {
  const ev = (attestedMemberId: unknown, attestation: unknown, required = false) =>
    evaluateExtensionProviderEvidence({ attestedMemberId, attestation }, M1, { required });
  it('CONTROL: the bound member (URN or id) with or without a valid observation (not required)', () => {
    expect(ev(URN, ok)).toEqual({ ok: true, memberId: M1 });
    expect(ev(M1, undefined)).toEqual({ ok: true, memberId: M1 });
    expect(ev(URN, { source: 'linkedin_tab', observedAgeMs: PROVIDER_ATTESTATION_MAX_AGE_MS })).toEqual({ ok: true, memberId: M1 });
  });
  it('no / unparseable member -> provider_identity_absent (whatever the attestation says)', () => {
    for (const m of [undefined, null, '', 'urn:li:fsd_profile:', 42, { id: M1 }]) expect(ev(m, ok)).toEqual({ ok: false, reason: 'provider_identity_absent' });
  });
  it('another member -> provider_account_mismatch', () => {
    expect(ev(`urn:li:fsd_profile:${M2}`, ok)).toEqual({ ok: false, reason: 'provider_account_mismatch' });
  });
  it('required: no attestation -> provider_attestation_absent; CONTROL: with one -> ok', () => {
    expect(ev(URN, undefined, true)).toEqual({ ok: false, reason: 'provider_attestation_absent' });
    expect(ev(URN, null, true)).toEqual({ ok: false, reason: 'provider_attestation_absent' });
    expect(ev(URN, ok, true)).toEqual({ ok: true, memberId: M1 });
  });
  it('stale and malformed observations', () => {
    expect(ev(URN, { source: 'linkedin_tab', observedAgeMs: PROVIDER_ATTESTATION_MAX_AGE_MS + 1 })).toEqual({ ok: false, reason: 'provider_attestation_stale' });
    for (const a of [{ source: 'heartbeat', observedAgeMs: 1 }, { observedAgeMs: 1 }, { source: 'linkedin_tab' }, { source: 'linkedin_tab', observedAgeMs: 1.5 },
      { source: 'linkedin_tab', observedAgeMs: Number.NaN }, { source: 'linkedin_tab', observedAgeMs: 1, extra: true }, [ok], 'x', 1,
      Object.assign(Object.create({ polluted: true }), ok)]) {
      expect(ev(URN, a)).toEqual({ ok: false, reason: 'provider_attestation_malformed' });
    }
  });
  it('the switch is FAIL-SAFE: required unless exactly "false"; a throwing read is required', () => {
    expect(extensionAttestationRequired({})).toBe(true);
    for (const v of ['', 'true', 'TRUE', 'FALSE', ' false', '0', 'no', 'garbage']) expect(extensionAttestationRequired({ [SALESNAV_EXTENSION_ATTESTATION_REQUIRED_ENV]: v })).toBe(true);
    expect(extensionAttestationRequired({ [SALESNAV_EXTENSION_ATTESTATION_REQUIRED_ENV]: 'false' })).toBe(false);
    expect(extensionAttestationRequired(new Proxy({}, { get: () => { throw new Error('env unreadable'); } }) as never)).toBe(true);
  });
});

describe('Playwright evidence', () => {
  it('CONTROL: the observed member equals the bound member', () => {
    expect(evaluatePlaywrightProviderEvidence(URN, M1)).toEqual({ ok: true, memberId: M1 });
    expect(evaluatePlaywrightProviderEvidence(M1, URN)).toEqual({ ok: true, memberId: M1 });
  });
  it('absent / unparseable / another member is not evidence', () => {
    for (const m of [undefined, null, '', 'not a member']) expect(evaluatePlaywrightProviderEvidence(m, M1)).toEqual({ ok: false, reason: 'provider_identity_absent' });
    expect(evaluatePlaywrightProviderEvidence(M2, M1)).toEqual({ ok: false, reason: 'provider_account_mismatch' });
    expect(evaluatePlaywrightProviderEvidence(M1, 'garbage bound')).toEqual({ ok: false, reason: 'provider_account_mismatch' });
  });
});
