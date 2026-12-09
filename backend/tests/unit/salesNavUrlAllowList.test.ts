/**
 * Round 32, owner decision 2026-12-04: the SUBMITTED Sales Navigator link carries only KNOWN parameters (the shared
 * client/server parser contract.parseSubmittedSalesNavUrl; the form and THE Control Tower entry both call it).
 *
 * The known set is derived from the existing code and tests, not guessed:
 *   lead_list            sortCriteria, sortOrder   (the owner's reference list; salesNavContract tests)
 *   people_search        query                     (salesNavContract tests: ?query=(keywords%3ACTO))
 *   saved_search         savedSearchId (+ query)   (contract.ts: "a saved search is a people search carrying savedSearchId")
 *   every kind           page                      (OURS: dropped from the canonical URL, set by pageUrlFor)
 * Anything else is refused 'unsupported_parameter' naming the parameter. The LENIENT parseSalesNavUrl (loaded-page and
 * navigation checks) is unchanged - LinkedIn may decorate a loaded page's URL; only what a customer SUBMITS is strict.
 */
import { parseSalesNavUrl, parseSubmittedSalesNavUrl } from '../../services/salesNav/contract';
import { submitSalesNavExtraction } from '../../services/automationControlPlane/salesNavEngineSelection';
import { describeSubmission } from '../../services/automationControlPlane/executionLifecycle';

const REF = 'https://www.linkedin.com/sales/lists/people/7534247697860702208?sortCriteria=CREATED_TIME&sortOrder=DESCENDING';
const LIST = 'https://www.linkedin.com/sales/lists/people/9000000000000000001';
const SEARCH = 'https://www.linkedin.com/sales/search/people';

describe('accepted: the reference URL and every known parameter', () => {
  it('the owner reference URL parses as a lead list and keeps its parameters', () => {
    expect(parseSubmittedSalesNavUrl(REF)).toEqual({ ok: true, kind: 'lead_list', canonicalUrl: REF });
  });
  it.each([
    [`${LIST}?sortCriteria=CREATED_TIME`, 'lead_list'],
    [`${LIST}?sortOrder=ASCENDING`, 'lead_list'],
    [`${LIST}?page=3`, 'lead_list'],
    [`${SEARCH}?query=(keywords%3ACTO)`, 'people_search'],
    [`${SEARCH}?savedSearchId=123`, 'saved_search'],
    [`${SEARCH}?savedSearchId=123&query=x`, 'saved_search'],
    [LIST, 'lead_list'],
  ])('%s -> %s', (u, kind) => {
    expect(parseSubmittedSalesNavUrl(u)).toMatchObject({ ok: true, kind });
  });
});

describe('refused: any unknown parameter, named', () => {
  it.each([
    [`${LIST}?utm_source=mail`, ['utm_source']],
    [`${LIST}?sortCriteria=CREATED_TIME&sessionId=abc`, ['sessionId']],
    [`${LIST}?query=x`, ['query']],                                     // a search parameter on a list is not known there
    [`${SEARCH}?query=x&viewAllFilters=true&rsLogId=9`, ['viewAllFilters', 'rsLogId']],
    [`${SEARCH}?sortCriteria=x`, ['sortCriteria']],                     // not seen on searches in this codebase
  ])('%s -> unsupported_parameter %p', (u, names) => {
    expect(parseSubmittedSalesNavUrl(u)).toEqual({ ok: false, refused: 'unsupported_parameter', parameters: names });
  });
  it('CONTROL: the lenient parser (loaded pages, navigation) still accepts a decorated URL', () => {
    expect(parseSalesNavUrl(`${LIST}?utm_source=mail`)).toMatchObject({ ok: true, kind: 'lead_list' });
  });
  it('the other refusals are unchanged', () => {
    expect(parseSubmittedSalesNavUrl('http://www.linkedin.com/sales/lists/people/1')).toEqual({ ok: false, refused: 'not_https' });
    expect(parseSubmittedSalesNavUrl('https://www.linkedin.com/sales/lists/company/1?sortOrder=x')).toEqual({ ok: false, refused: 'unsupported_kind' });
  });
});

describe('THE entry refuses it before anything is read, with a clear message', () => {
  it('submitSalesNavExtraction -> refused url_unsupported_parameter -> 422 naming the accepted parameters', async () => {
    const binding = { path: 'salesnav_member_bindings' as const, memberFor: jest.fn(async () => 'ACoAAAurlMember000001'), boundInCompany: async () => true, bind: async () => ({}) as never };
    const r = await submitSalesNavExtraction({
      v: 1, source: 'manual', organizationId: 'org-url', actingUserId: 'user-url', provider: 'linkedin_sales_navigator',
      url: `${LIST}?utm_source=mail`, workflow: null, idempotencyKey: null, requestedPolicy: 'interactive',
    }, { binding, emit: async () => undefined });
    expect(r).toEqual({ outcome: 'refused', reason: 'url_unsupported_parameter', retryable: false });
    expect(binding.memberFor).not.toHaveBeenCalled();
    const out = describeSubmission(r);
    expect(out.status).toBe(422);
    expect(out.body).toMatchObject({ error: 'URL_REFUSED' });
    expect((out.body as { execution: { message: string } }).execution.message).toMatch(/parameter Omnivyra does not accept/);
  });
});
