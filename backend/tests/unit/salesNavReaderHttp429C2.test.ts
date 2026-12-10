/**
 * C2 (SALESNAV-PLAYWRIGHT-READINESS 1 + 5): an HTTP 429 on a commanded Sales Navigator page is an honest rate limit -
 * close rate_limited/site_rate_limit, with retryAfterAt ONLY when the site STATED a Retry-After (the idea of R4
 * salesNavPageState, re-implemented on main's secure reader). Before: any HTTP >= 400 -> unknown/page_unconfirmed.
 * Controls: a 500 stays unknown/page_unconfirmed; an off-allowlist hop on a 429 stays refused/url_not_allowed.
 * No browser, no network: a SecureBrowsingTarget double and the secureBrowserDouble for the header capture.
 */
import { createSalesNavPlaywrightReader, statedRetryAfter, MAX_STATED_RETRY_AFTER_MS } from '../../services/rpaWorker/salesNavPlaywrightReader';
import { createSecureContext, type SecureNavResult } from '../../services/browserSecurity/secureBrowserContext';
import { secureBrowserDouble } from '../helpers/secureBrowserDouble';
import { pageUrlFor } from '../../services/salesNav/contract';

const URN = 'urn:li:fsd_profile:ACoAAAc2rateMember01';
const LIST = 'https://www.linkedin.com/sales/lists/people/4242';
const NOW = Date.parse('2026-12-07T10:00:00Z');
const P0 = pageUrlFor(LIST, 0)!;
const cmd = { pageUrl: P0.pageUrl, pageIndex: 0, maxLeads: 25, position: P0.position } as never;

function readerFor(nav: Partial<SecureNavResult>, stops: unknown[] = []) {
  const evaluateJson = jest.fn(async () => ({ ok: false }));
  const target = {
    isClosed: () => false,
    evaluator: { evaluateJson } as never,
    navigate: jest.fn(async (url: string) => ({ kind: 'loaded', hops: [url], networkUrl: url, pageUrl: url, status: 200, ...nav }) as SecureNavResult),
  };
  const r = createSalesNavPlaywrightReader({ target, actingMemberUrn: URN, urlKind: 'lead_list', readerScript: () => '/* reader */', now: () => NOW, onStop: (s) => stops.push(s) });
  if (!r.ok) throw new Error('reader not created');
  return { readPage: r.readPage, evaluateJson };
}

describe('C2: HTTP 429 -> rate_limited/site_rate_limit', () => {
  it('429 with Retry-After seconds -> close rate_limited with the STATED time; the page is never evaluated', async () => {
    const stops: unknown[] = [];
    const { readPage, evaluateJson } = readerFor({ status: 429, retryAfterHeader: '120' }, stops);
    expect(await readPage(cmd)).toEqual({ engineStop: 'close', status: 'rate_limited', code: 'site_rate_limit', retryAfterAt: new Date(NOW + 120_000).toISOString() });
    expect(evaluateJson).not.toHaveBeenCalled();
    expect(stops).toEqual([{ outcome: 'rate_limited', code: 'HTTP_429', pageIndex: 0 }]);
  });
  it('429 with an HTTP-date Retry-After -> that time', async () => {
    const { readPage } = readerFor({ status: 429, retryAfterHeader: 'Mon, 07 Dec 2026 12:00:00 GMT' });
    expect(await readPage(cmd)).toMatchObject({ status: 'rate_limited', retryAfterAt: '2026-12-07T12:00:00.000Z' });
  });
  it('429 WITHOUT a Retry-After -> rate_limited with retryAfterAt null (never inferred)', async () => {
    const { readPage } = readerFor({ status: 429, retryAfterHeader: null });
    expect(await readPage(cmd)).toEqual({ engineStop: 'close', status: 'rate_limited', code: 'site_rate_limit', retryAfterAt: null });
  });
  it('CONTROL: HTTP 500 stays unknown/page_unconfirmed; 200 is evaluated', async () => {
    const { readPage } = readerFor({ status: 500, retryAfterHeader: '120' });
    expect(await readPage(cmd)).toMatchObject({ outcome: 'unknown', unknownCode: 'page_unconfirmed' });
    const ok = readerFor({ status: 200 });
    await ok.readPage(cmd);
    expect(ok.evaluateJson).toHaveBeenCalledTimes(1);
  });
  it('CONTROL: a 429 whose hop left the allow-list is refused/url_not_allowed (the allow-list is checked first)', async () => {
    const { readPage } = readerFor({ status: 429, retryAfterHeader: '60', hops: [LIST, 'https://evil.example/x'] });
    expect(await readPage(cmd)).toMatchObject({ engineStop: 'close', status: 'refused', code: 'url_not_allowed' });
  });
});

describe('C2: statedRetryAfter (pure)', () => {
  it.each([
    ['0', null], ['', null], ['soon', null], ['-5', null], ['1.5', null],
    ['Mon, 07 Dec 2026 09:00:00 GMT', null],                                // in the past
    ['30', new Date(NOW + 30_000).toISOString()],
    ['99999999', new Date(NOW + MAX_STATED_RETRY_AFTER_MS).toISOString()],  // clamped to 7 days
  ])('%p -> %p', (h, want) => {
    expect(statedRetryAfter(h, NOW)).toBe(want);
  });
  it('null / undefined -> null', () => {
    expect(statedRetryAfter(null, NOW)).toBeNull();
    expect(statedRetryAfter(undefined, NOW)).toBeNull();
  });
});

describe('C2: the secure target captures Retry-After for a 429 only (raw, bounded)', () => {
  const page = () => ({ url: () => LIST, goto: jest.fn(async () => undefined), content: async () => '<html></html>' });
  it('429 + retry-after -> retryAfterHeader; CONTROL: 200 with the same header -> null', async () => {
    const d429 = secureBrowserDouble(page(), { status: 429, headersFor: () => ({ 'retry-after': '120' }) });
    const h429 = await createSecureContext(d429.browser, { purpose: 'salesnav_read' });
    expect((await h429.target.navigate(LIST, 1_000)).retryAfterHeader).toBe('120');
    const d200 = secureBrowserDouble(page(), { status: 200, headersFor: () => ({ 'retry-after': '120' }) });
    const h200 = await createSecureContext(d200.browser, { purpose: 'salesnav_read' });
    expect((await h200.target.navigate(LIST, 1_000)).retryAfterHeader).toBeNull();
  });
  it('an over-long header is dropped (null), never truncated into a different value', async () => {
    const d = secureBrowserDouble(page(), { status: 429, headersFor: () => ({ 'retry-after': '1'.repeat(65) }) });
    const h = await createSecureContext(d.browser, { purpose: 'salesnav_read' });
    expect((await h.target.navigate(LIST, 1_000)).retryAfterHeader).toBeNull();
  });
});
