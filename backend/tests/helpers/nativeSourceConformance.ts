/**
 * Native-post engagement: the conformance checks EVERY native source test must run (G F6/F7, 2026-12-10).
 * Call `assertNormaliseConformance` with fixtures for your source, and `assertListingShape` on every listing result your
 * tests produce. ts-jest here is transpile-only: the TYPE shape of a source is checked only by
 * `npm run typecheck:certification`, so these runtime checks are the part jest can see.
 */
import type {
  NativeAccount,
  NativeEngagementSource,
  NormalisedEngagementRow,
  RawComment,
} from '../../services/engagement/nativeSources/types';

const ISO_UTC_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v as object)) deepFreeze((v as any)[k]);
  }
  return v;
}
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

export type NormaliseFixtures = {
  acct: NativeAccount;
  /** a row authored by the connected account (must normalise to 'outgoing') */
  own: RawComment;
  /** a row by someone else (must normalise to 'incoming') */
  other: RawComment;
  /** a row whose provider resource carries NO like / reply count (both must be null, never 0) */
  unknownCounts: RawComment;
};

/**
 * normalise is PURE: twice on deep-frozen input (with global.fetch stubbed to throw) gives deep-equal output; direction
 * works both ways; an unknown count is null; returned timestamps are ISO UTC 'Z'.
 */
export function assertNormaliseConformance(source: Pick<NativeEngagementSource, 'normalise'>, f: NormaliseFixtures): void {
  const realFetch = (global as any).fetch;
  (global as any).fetch = () => { throw new Error('normalise must not do I/O (global.fetch was called)'); };
  try {
    for (const raw of [f.own, f.other, f.unknownCounts]) {
      const a = source.normalise(deepFreeze(clone(f.acct)), deepFreeze(clone(raw)));
      const b = source.normalise(deepFreeze(clone(f.acct)), deepFreeze(clone(raw)));
      expect(b).toEqual(a);
      expect(a).not.toBeNull();
      assertRowShape(a as NormalisedEngagementRow);
    }
    expect(source.normalise(f.acct, f.own)?.direction).toBe('outgoing');
    expect(source.normalise(f.acct, f.other)?.direction).toBe('incoming');
    const u = source.normalise(f.acct, f.unknownCounts)!;
    expect({ like_count: u.like_count, reply_count: u.reply_count }).toEqual({ like_count: null, reply_count: null });
  } finally {
    (global as any).fetch = realFetch;
  }
}

function assertRowShape(r: NormalisedEngagementRow): void {
  expect(typeof r.platform_message_id).toBe('string');
  expect(r.platform_message_id.length).toBeGreaterThan(0);
  expect(['comment', 'reply', 'mention']).toContain(r.message_type);
  expect(['incoming', 'outgoing']).toContain(r.direction);
  expect(typeof r.content).toBe('string');
  if (r.platform_created_at !== null) expect(r.platform_created_at).toMatch(ISO_UTC_Z);
  for (const c of [r.like_count, r.reply_count]) expect(c === null || (Number.isInteger(c) && c >= 0)).toBe(true);
  expect(r.raw_payload && typeof r.raw_payload === 'object' && !Array.isArray(r.raw_payload)).toBe(true);
}

/** Every listing result: rows is an array, exhausted is a real boolean, nextPageToken is string | null | absent, times are ISO UTC 'Z'. */
export function assertListingShape(res: { rows?: RawComment[]; posts?: unknown[]; exhausted: unknown; nextPageToken?: unknown }): void {
  expect(typeof res.exhausted).toBe('boolean');
  expect(Array.isArray(res.rows ?? res.posts)).toBe(true);
  if ('nextPageToken' in res && res.nextPageToken !== undefined) {
    expect(res.nextPageToken === null || typeof res.nextPageToken === 'string').toBe(true);
  }
  for (const row of res.rows ?? []) {
    if (row.createdAt !== null) expect(row.createdAt).toMatch(ISO_UTC_Z);
  }
  for (const post of (res.posts ?? []) as Array<{ createdAt: string | null }>) {
    if (post.createdAt !== null) expect(post.createdAt).toMatch(ISO_UTC_Z);
  }
}
