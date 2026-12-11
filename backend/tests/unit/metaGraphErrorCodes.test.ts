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
  classifyMetaGraphError,
  META_RATE_CODES_ONLY_IN_PUBLISH_CLASSIFIER,
} from '../../services/meta/metaGraphErrorCodes';
import { META_AUTH_ERROR_CODES } from '../../auth/metaLongLivedToken';
import { NATIVE_SOURCE_ERROR_TABLE } from '../../services/engagement/nativeSources/types';

const REPO = path.resolve(__dirname, '../../..');
const sorted = (s: Iterable<number>) => [...s].sort((a, b) => a - b);

/** G F4: parse instagramAdapter's GRAPH_THROTTLE_CODES from SOURCE (not exported) and compare it with the module. */
function publishSetDrift(src: string): { publishSet: number[]; unexplained: number[]; missingExplained: number[] } {
  const m = src.match(/const GRAPH_THROTTLE_CODES = new Set\(\[([^\]]*)\]\)/);
  if (!m) throw new Error('GRAPH_THROTTLE_CODES declaration not found');
  const publishSet = m[1].split(',').map((x) => Number(x.trim()));
  const onlyInPublish = publishSet.filter((c) => !META_GRAPH_RATE_LIMIT_CODES.has(c));
  const explained = Object.keys(META_RATE_CODES_ONLY_IN_PUBLISH_CLASSIFIER).map(Number);
  return {
    publishSet,
    unexplained: onlyInPublish.filter((c) => !explained.includes(c)),
    missingExplained: explained.filter((c) => !onlyInPublish.includes(c)),
  };
}

/** G F2: every number in the Meta rate row FROM the module marker to the END of the row, minus the HTTP statuses. */
function listedRateCodes(when: string): number[] {
  const at = when.indexOf('META_GRAPH_RATE_LIMIT_CODES');
  if (at < 0) throw new Error('rate row does not name META_GRAPH_RATE_LIMIT_CODES');
  return [...new Set((when.slice(at).match(/\b\d+\b/g) ?? []).map(Number).filter((n) => n !== 400 && n !== 403))];
}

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
    const d = publishSetDrift(src); // throws if the declaration moved: fail closed
    expect(sorted(d.publishSet)).toEqual([4, 9, 17, 32, 341, 613, 80007]);
    expect({ unexplained: d.unexplained, missingExplained: d.missingExplained }).toEqual({ unexplained: [], missingExplained: [] });
  });

  it('metaLongLivedToken META_AUTH_ERROR_CODES (token-refresh decision) is frozen and is a subset of the module\'s auth rule', () => {
    expect(sorted(META_AUTH_ERROR_CODES)).toEqual([102, 190]);
    for (const code of META_AUTH_ERROR_CODES) expect(isMetaGraphAuthError(400, code)).toBe(true);
  });

  it('CONTROL (G F4): the SAME parse-then-compare catches a doctored source that adds 80010', () => {
    const real = fs.readFileSync(path.join(REPO, 'backend/adapters/instagramAdapter.ts'), 'utf8');
    const doctored = real.replace('new Set([4, 9, 17, 32, 341, 613, 80007])', 'new Set([4, 9, 17, 32, 341, 613, 80007, 80010])');
    expect(doctored).not.toBe(real); // scenario exists: the doctoring applied
    expect(publishSetDrift(doctored).unexplained).toEqual([80010]);
    expect(() => publishSetDrift(real.replace('GRAPH_THROTTLE_CODES = new Set', 'GRAPH_THROTTLE_CODES = makeSet'))).toThrow();
  });
});

describe('the contract table names the module and lists exactly its codes', () => {
  const rateRow = NATIVE_SOURCE_ERROR_TABLE.find((r) => r.kind === 'rate_limited' && /Meta/.test(r.when))!;

  it('the Meta rate row names metaGraphErrorCodes and lists every code of the set, and no other 4-5 digit Meta code', () => {
    expect(sorted(listedRateCodes(rateRow.when))).toEqual(sorted(META_GRAPH_RATE_LIMIT_CODES));
  });

  it('CONTROL (G F2): a doctored row with one extra code anywhere after the marker, or a 6-digit code, fails', () => {
    expect(sorted(listedRateCodes(`${rateRow.when} also 80010`))).not.toEqual(sorted(META_GRAPH_RATE_LIMIT_CODES));
    expect(listedRateCodes(`${rateRow.when} 2446079`)).toContain(2446079);
    expect(() => listedRateCodes('Meta error code 4, 17')).toThrow();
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

describe('G F1: ONE classification order for a response - auth > rate > not-found', () => {
  it('a 404 or 429 that carries an auth code is auth; a 429 with 100/33 is rate', () => {
    expect(classifyMetaGraphError(404, 190, null)).toBe('auth');
    expect(classifyMetaGraphError(429, 190, null)).toBe('auth');
    expect(classifyMetaGraphError(429, 100, 33)).toBe('rate_limited');
    expect(classifyMetaGraphError(400, 100, 33)).toBe('not_found');
    expect(classifyMetaGraphError(400, 80001, null)).toBe('rate_limited');
    expect(classifyMetaGraphError(403, 200, null)).toBe('auth');
  });
  it('CONTROL: an unclassified Meta answer is null (the source maps it to provider)', () => {
    expect(classifyMetaGraphError(400, 100, null)).toBeNull();
    expect(classifyMetaGraphError(500, 1, null)).toBeNull();
  });
});

describe('G F5: codes may arrive as JSON strings; a finite integer string is coerced, anything else is no match', () => {
  it("'190' is auth, '80001' is a rate limit, '100' + '33' is not-found", () => {
    expect(isMetaGraphAuthError(400, '190')).toBe(true);
    expect(isMetaGraphRateLimit(400, '80001')).toBe(true);
    expect(isMetaGraphNotFound(400, '100', '33')).toBe(true);
    expect(classifyMetaGraphError(400, '190', null)).toBe('auth');
  });
  it('CONTROL: a non-integer or non-numeric string never matches', () => {
    for (const bad of ['19O', '190.5', '', ' ', 'abc', '1e2']) {
      expect(isMetaGraphAuthError(400, bad)).toBe(false);
      expect(isMetaGraphRateLimit(400, bad)).toBe(false);
    }
    expect(isMetaGraphAuthError(400, 190.5)).toBe(false);
  });
});

describe('G F3: the header cites every page a reason relies on, with the read date', () => {
  it('the Instagram error-codes reference is in SOURCES', () => {
    const src = fs.readFileSync(path.join(REPO, 'backend/services/meta/metaGraphErrorCodes.ts'), 'utf8');
    const sources = src.slice(src.indexOf('SOURCES'), src.indexOf('THE TWO OLDER SETS'));
    expect(sources).toMatch(/https:\/\/developers\.facebook\.com\/documentation\/instagram-platform\/instagram-graph-api\/reference\/error-codes/);
    expect(sources).toMatch(/read 2026-12-11/);
  });
});
