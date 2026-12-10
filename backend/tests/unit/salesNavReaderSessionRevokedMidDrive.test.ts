/**
 * Disconnect: a drive of the revoked member STOPS at its next page. salesNavReaderSessionPort re-checks, before EVERY
 * page, that the stored session it restored is still the same ACTIVE row (storedSessionStillActive): revoked / replaced
 * -> pause auth_expired/logged_out, not attempted (nothing read); unreadable -> a not-attempted engine stop.
 * CONTROL: an unchanged active row reads normally. Port deps only - no browser.
 */
import { salesNavReaderSessionPort, storedSessionStillActive } from '../../services/workerDispatch/salesNavReaderSessionPort';
import { EngineNotAttemptedError } from '../../services/salesNav/loop';

const ORG = 'org-mid'; const USER = 'user-mid'; const M = 'ACoAAAmidDrive0000001';
const VERSION = { updatedAt: '2026-12-07T10:00:00.000Z' };
const cmd = { pageUrl: 'https://www.linkedin.com/sales/lists/people/1', pageIndex: 1, maxLeads: 25, position: { param: 'page', value: '2' } } as never;
const PAGE = { finalUrl: 'x', outcome: 'ok', hasNextPage: true, listTotal: 50, leads: [], readerVersion: 'snr-1' };

async function openWith(stillActive: () => Promise<'active' | 'gone' | 'unreadable'>) {
  const innerRead = jest.fn(async () => PAGE);
  const port = salesNavReaderSessionPort({
    restore: (async () => ({ ok: true, state: {}, keyId: 'k', version: VERSION, boundByUserId: USER })) as never,
    open: (async () => ({ ok: true, readPage: innerRead, readerVersion: 'snr-1', isAvailable: () => true, diagnostics: () => ({}), close: async () => undefined })) as never,
    readerScript: () => '/* reader */',
    stillActive: jest.fn(stillActive),
  });
  const o = await port.open({ organizationId: ORG, memberId: M, urlKind: 'lead_list', userId: USER });
  if (!o.ok) throw new Error('not opened');
  return { session: o.session, innerRead };
}

describe('the stored session is re-checked before every page', () => {
  it('CONTROL: still the same active row -> the page is read', async () => {
    const { session, innerRead } = await openWith(async () => 'active');
    expect(await session.readPage(cmd)).toEqual(PAGE);
    expect(innerRead).toHaveBeenCalledTimes(1);
  });
  it('revoked (or replaced) since the drive started -> pause auth_expired/logged_out, not attempted; nothing read', async () => {
    const { session, innerRead } = await openWith(async () => 'gone');
    expect(await session.readPage(cmd)).toEqual({ engineStop: 'pause', status: 'auth_expired', code: 'logged_out', pageDisposition: 'not_attempted' });
    expect(innerRead).not.toHaveBeenCalled();
  });
  it('unreadable -> a not-attempted engine stop (never "still active")', async () => {
    const { session, innerRead } = await openWith(async () => 'unreadable');
    await expect(session.readPage(cmd)).rejects.toBeInstanceOf(EngineNotAttemptedError);
    expect(innerRead).not.toHaveBeenCalled();
  });
});

describe('storedSessionStillActive (the default re-check)', () => {
  const tableWith = (row: Record<string, unknown> | null, error: unknown = null) => () => {
    const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: row, error }) };
    return q;
  };
  const key = { organizationId: ORG, platform: 'linkedin', providerAccountId: M };
  it('same version + active -> active (control); revoked / new version / missing -> gone; error -> unreadable', async () => {
    expect(await storedSessionStillActive(key, VERSION, tableWith({ session_state: 'active', updated_at: VERSION.updatedAt }))).toBe('active');
    expect(await storedSessionStillActive(key, VERSION, tableWith({ session_state: 'revoked', updated_at: '2026-12-07T11:00:00.000Z' }))).toBe('gone');
    expect(await storedSessionStillActive(key, VERSION, tableWith({ session_state: 'active', updated_at: '2026-12-07T11:00:00.000Z' }))).toBe('gone');
    expect(await storedSessionStillActive(key, VERSION, tableWith(null))).toBe('gone');
    expect(await storedSessionStillActive(key, VERSION, tableWith(null, { message: 'x' }))).toBe('unreadable');
  });
});
