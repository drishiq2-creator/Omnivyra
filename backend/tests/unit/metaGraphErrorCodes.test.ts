/**
 * Native-post engagement contract: THE Meta Graph error-code module (backend/services/meta/metaGraphErrorCodes.ts),
 * shared by the Facebook and Instagram native sources (CT 2026-12-11, from G on 4b). Pins:
 *   - the rate set is exactly the codes Meta's docs name (read 2026-12-11), nothing guessed;
 *   - auth is decided by the code whatever the HTTP status; not-found is 404 or 400 + code 100 + subcode 33, and a
 *     400 + code 100 WITHOUT subcode 33 is NOT not-found (an invalid parameter is not a deleted object);
 *   - DRIFT: the two older sets (instagramAdapter.ts GRAPH_THROTTLE_CODES, metaLongLivedToken.ts META_AUTH_ERROR_CODES)
 *     cannot gain a code silently - their relation to this module is frozen here;
 *   - the contract table (nativeSources/types.ts) names this module and lists exactly its rate codes.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  META_GRAPH_RATE_LIMIT_CODES,
  isMetaGraphRateLimit,
  isMetaGraphAuthError,
  isMetaGraphNotFound,
  META_RATE_CODES_ONLY_IN_PUBLISH_CLASSIFIER,
} from '../../services/meta/metaGraphErrorCodes';
import { META_AUTH_ERROR_CODES } from '../../auth/metaLongLivedToken';
import { NATIVE_SOURCE_ERROR_TABLE } from '../../services/engagement/nativeSources/types';

const REPO = path.resolve(__dirname, '../../..');
const sorted = (s: Iterable<number>) => [...s].sort((a, b) => a - b);

describe('Meta Graph codes: the rate set is what Meta documents (rate-limiting + error-handling pages, read 2026-12-11)', () => {
  it('exactly the documented throttle and Business Use Case codes', () => {
    expect(sorted(META_GRAPH_RATE_LIMIT_CODES)).toEqual(
      [4, 17, 32, 341, 613, 80000, 80001, 80002, 80003, 80004, 80005, 80006, 80008, 80009, 80014],
    );
  });

  it('a rate code is rate-limited whatever the HTTP status; 429 is always rate-limited', () => {
    for (const status of [400, 403]) {
      expect(isMetaGraphRateLimit(status, 80001)).toBe(true); // Page BUC: the code G found missing from the contract
      expect(isMetaGraphRateLimit(status, 613)).toBe(true);
    }
    expect(isMetaGraphRateLimit(429, null)).toBe(true);
  });

  it('CONTROL: a code outside the set is not a rate limit (stays provider); nor is an undocumented one', () => {
    expect(isMetaGraphRateLimit(400, 100)).toBe(false);
    expect(isMetaGraphRateLimit(400, 1)).toBe(false); // "API Unknown": transient, but not throttling
    expect(isMetaGraphRateLimit(400, 80007)).toBe(false); // on no official page
    expect(isMetaGraphRateLimit(400, 9)).toBe(false); // Instagram's daily PUBLISH limit, not a read throttle
    expect(isMetaGraphRateLimit(500, null)).toBe(false);
  });
});

describe('Meta Graph codes: auth and not-found', () => {
  it('auth: 190 / 102 / 10 / 200-299 whatever the HTTP status (400 or 403)', () => {
    for (const status of [400, 403]) {
      for (const code of [190, 102, 10, 200, 250, 299]) expect(isMetaGraphAuthError(status, code)).toBe(true);
    }
  });

  it('CONTROL: 199, 300, 100, 4 are not auth', () => {
    for (const code of [199, 300, 100, 4]) expect(isMetaGraphAuthError(400, code)).toBe(false);
  });

  it('not-found: HTTP 404, or 400 + code 100 + subcode 33 (Messenger Platform error-codes page)', () => {
    expect(isMetaGraphNotFound(404, null, null)).toBe(true);
    expect(isMetaGraphNotFound(400, 100, 33)).toBe(true);
  });

  it('CONTROL (CT d): 400 + code 100 WITHOUT subcode 33 is NOT not-found (an invalid parameter is not a deleted object)', () => {
    expect(isMetaGraphNotFound(400, 100, null)).toBe(false);
    expect(isMetaGraphNotFound(400, 100, 2207042)).toBe(false);
    expect(isMetaGraphNotFound(400, 33, null)).toBe(false); // the subcode number as a code is not it either
    expect(isMetaGraphNotFound(403, 100, 33)).toBe(false); // only Meta's documented 400 shape
  });
});

describe('Meta Graph codes: DRIFT pins against the two older sets (neither file is changed)', () => {
  it('instagramAdapter GRAPH_THROTTLE_CODES (live publish classifier) is frozen; its difference from the module is exactly {9, 80007}, explained', () => {
    const src = fs.readFileSync(path.join(REPO, 'backend/adapters/instagramAdapter.ts'), 'utf8');
    const m = src.match(/const GRAPH_THROTTLE_CODES = new Set\(\[([^\]]*)\]\)/);
    expect(m).not.toBeNull(); // scenario exists: the set is still declared where the header says
    const publishSet = m![1].split(',').map((x) => Number(x.trim()));
    expect(sorted(publishSet)).toEqual([4, 9, 17, 32, 341, 613, 80007]);
    const onlyInPublish = publishSet.filter((c) => !META_GRAPH_RATE_LIMIT_CODES.has(c));
    expect(sorted(onlyInPublish)).toEqual(sorted(Object.keys(META_RATE_CODES_ONLY_IN_PUBLISH_CLASSIFIER).map(Number)));
  });

  it('metaLongLivedToken META_AUTH_ERROR_CODES (token-refresh decision) is frozen and is a subset of the module\'s auth rule', () => {
    expect(sorted(META_AUTH_ERROR_CODES)).toEqual([102, 190]);
    for (const code of META_AUTH_ERROR_CODES) expect(isMetaGraphAuthError(400, code)).toBe(true);
  });

  it('CONTROL: the drift pin bites - a code added to the publish set and not explained would be caught', () => {
    const publishSet = [4, 9, 17, 32, 341, 613, 80007, 80010];
    const onlyInPublish = publishSet.filter((c) => !META_GRAPH_RATE_LIMIT_CODES.has(c));
    expect(sorted(onlyInPublish)).not.toEqual(sorted(Object.keys(META_RATE_CODES_ONLY_IN_PUBLISH_CLASSIFIER).map(Number)));
  });
});

describe('the contract table names the module and lists exactly its codes', () => {
  const rateRow = NATIVE_SOURCE_ERROR_TABLE.find((r) => r.kind === 'rate_limited' && /Meta/.test(r.when))!;

  it('the Meta rate row names metaGraphErrorCodes and lists every code of the set, and no other 4-5 digit Meta code', () => {
    expect(rateRow.when).toMatch(/META_GRAPH_RATE_LIMIT_CODES/);
    const listed = (rateRow.when.split('Meta')[1] ?? '').match(/\b\d{1,5}\b/g)!.map(Number).filter((n) => n !== 400 && n !== 403);
    expect(sorted(new Set(listed))).toEqual(sorted(META_GRAPH_RATE_LIMIT_CODES));
  });

  it('the not-found rows name the Meta 400 + code 100 + subcode 33 shape', () => {
    const nf = NATIVE_SOURCE_ERROR_TABLE.filter((r) => r.kind === 'not_found');
    expect(nf).toHaveLength(2);
    for (const r of nf) expect(r.when).toMatch(/400 \+ code 100 \+ subcode 33/);
  });

  it('the auth row names the module rule', () => {
    expect(NATIVE_SOURCE_ERROR_TABLE.find((r) => r.kind === 'auth')!.when).toMatch(/isMetaGraphAuthError/);
  });
});
