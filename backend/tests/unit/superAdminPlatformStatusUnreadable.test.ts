/**
 * G pass (a) round 3 N4 (2026-12-09): the Super Admin platform status ignored credentials_unreadable and said
 * "Credentials missing" when the OAuth config merely could not be read. Pure function, no I/O.
 */
jest.mock('lucide-react', () => new Proxy({}, { get: (_t, k) => String(k) }));
import { getPlatformStatus } from '../../../components/super-admin/tabs/SocialPlatformsSectionModel';

const platform = { configured: true, enabled: true };
const base = { credentials_ok: false, token_ok: null, token_detail: null, checked_at: new Date().toISOString() } as any;

describe('Super Admin status: unreadable is not "missing"', () => {
  it('CRITICAL: credentials_unreadable -> "Could not be read" (warning), never "Credentials missing"', () => {
    const s = getPlatformStatus(platform, { ...base, credentials_unreadable: true }, false);
    expect(s).toMatchObject({ tone: 'warning', label: 'Could not be read' });
  });
  it('CONTROL: genuinely missing credentials still say "Credentials missing"', () => {
    expect(getPlatformStatus(platform, { ...base, credentials_unreadable: false }, false).label).toBe('Credentials missing');
  });
});
