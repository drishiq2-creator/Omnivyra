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

describe('round 4 NB-b: "Awaiting account" only when there is no account', () => {
  const ok = { credentials_ok: true, token_ok: null, token_detail: 'The token could not be checked right now', checked_at: new Date().toISOString(), live_check_supported: true } as any;
  it('an account exists but its token could not be checked -> "Could not be checked"', () => {
    expect(getPlatformStatus(platform, { ...ok, account_name: 'Brand' }, false).label).toBe('Could not be checked');
  });
  it('CONTROL: no account -> "Awaiting account"', () => {
    expect(getPlatformStatus(platform, { ...ok, account_name: null }, false).label).toBe('Awaiting account');
  });
});

describe('round 5 item 9: "Could not be checked" wins over Env-only / Manual-verify', () => {
  const ok = { credentials_ok: true, token_ok: null, token_detail: 'could not be checked', checked_at: new Date().toISOString(), account_name: 'Brand' } as any;
  it('env credentials + an account whose token could not be checked -> "Could not be checked"', () => {
    expect(getPlatformStatus(platform, { ...ok, credentials_source: 'env' }, false).label).toBe('Could not be checked');
  });
  it('round 6 NB-4: NO automated live check (live_check_supported false) + an account -> "Manual verify", not "Could not be checked"', () => {
    expect(getPlatformStatus(platform, { ...ok, live_check_supported: false }, false).label).toBe('Manual verify');
  });
  it('CONTROL: env credentials, no account -> "Env only"', () => {
    expect(getPlatformStatus(platform, { ...ok, account_name: null, credentials_source: 'env' }, false).label).toBe('Env only');
  });
});
