/**
 * TPIG Phase B, WS-C - shared fixtures for the entry-point gate tests.
 *
 * The central gate (governanceService) runs FOR REAL in every test. Only its two inputs are doubled, by the test file
 * itself (jest.mock factories cannot close over this module):
 *   - integrationAgreementLedger.readTpigRows  -> the ledger read (asserted NOT called in mode 'off');
 *   - agreementCatalogue.getAgreementCatalogue -> the repository catalogue has only DRAFT texts, which can never
 *     satisfy the gate, so the "accepted" scenarios use a catalogue where every provider has an APPROVED synthetic
 *     text. The provider keys and entry points are the repository's own (catalogue.json), never re-typed here.
 */
import catalogueJson from '../../../config/integration-agreements/catalogue.json';
import { type AgreementCatalogue, agreementKeyFor, loadAgreementCatalogue, PROVIDER_CATEGORIES } from '../../services/tpig/agreementCatalogue';
import type { TpigLedgerRow } from '../../services/tpig/integrationAgreementLedger';

export const ORG = '11111111-1111-4111-8111-111111111111';
export const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
export const USER = '33333333-3333-4333-8333-333333333333';

/** Every scope any wired entry point requests (an acceptance that covers them all). */
export const ALL_REQUESTED_SCOPES: readonly string[] = [
  'openid', 'profile', 'email', 'w_member_social',
  'tweet.read', 'tweet.write', 'media.write', 'users.read', 'like.write', 'follows.write', 'offline.access',
  'https://www.googleapis.com/auth/youtube', 'https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.force-ssl',
  'pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'pages_manage_engagement', 'business_management', 'public_profile',
  'instagram_basic', 'instagram_manage_insights', 'instagram_content_publish', 'instagram_manage_comments',
  'user.info.basic', 'video.list', 'video.upload',
  'boards:read', 'pins:read', 'pins:write', 'user_accounts:read',
  'identity', 'read', 'submit', 'vote', 'subscribe',
];

type RawCat = Parameters<typeof loadAgreementCatalogue>[0];
type RawSources = Parameters<typeof loadAgreementCatalogue>[1];

/**
 * The repository catalogue, with an APPROVED synthetic agreement for every AGREEMENT (and the general one). P1b: the
 * providers of an umbrella category share ONE agreement, built once with the umbrella key as its provider key; every
 * other agreement is built exactly as before (one per provider, providerKey = the provider's key).
 */
export function approvedCatalogue(): AgreementCatalogue {
  const raw = catalogueJson as unknown as {
    providers: Array<{ key: string; category: string; agreementId: string }>; general: { agreementId: string };
    categoryAgreements?: Record<string, string>;
  };
  const umbrellaKeyOf = (p: { key: string; category: string }) => raw.categoryAgreements?.[p.category] ?? p.key;
  const seen = new Set<string>();
  const sources = [
    { agreementId: raw.general.agreementId, kind: 'general', providerKey: null },
    ...raw.providers
      .filter((p) => (seen.has(p.agreementId) ? false : (seen.add(p.agreementId), true)))
      .map((p) => ({ agreementId: p.agreementId, kind: 'provider', providerKey: umbrellaKeyOf(p) })),
  ].map((s) => ({
    ...s, version: 'v1', status: 'approved', publishedAt: '2027-03-01T00:00:00.000Z', material: true,
    title: `Synthetic ${s.agreementId}`, sections: [{ heading: 'Synthetic', body: 'Synthetic test text.' }], scopes: [],
  }));
  return loadAgreementCatalogue(catalogueJson as unknown as RawCat, sources as unknown as RawSources);
}

/** An accepted, current ledger row for one provider of `cat` (newest-first list of one). */
export function acceptedRow(cat: AgreementCatalogue, providerKey: string, scopes: readonly string[] = ALL_REQUESTED_SCOPES): TpigLedgerRow {
  const p = cat.providers.find((x) => x.key === providerKey);
  if (!p) throw new Error(`test fixture: unknown provider ${providerKey}`);
  const a = cat.agreements.get(p.agreementId)!;
  return {
    id: '44444444-4444-4444-8444-444444444444', consent_version: a.version, granted_by: USER, granted_at: '2027-03-02T00:00:00.000Z',
    revoked_at: null, scope_snapshot: [...scopes],
    metadata: { agreement_id: a.agreementId, agreement_status: 'approved', text_sha256: a.textSha256 },
  };
}

/** The ledger platform string -> provider key ('tpig:social:x' -> 'social:x'). */
export const providerOfPlatform = (platform: string): string => platform.replace(/^tpig:/, '');

/**
 * A readTpigRows implementation: providers in `accepted` (or all, when 'all') answer an accepted row for ORG only;
 * everything else answers [] (no acceptance -> 'required').
 * P1b: "accepted X" means "the company accepted the agreement covering X". Each listed key is translated to the key
 * its agreement is decided under (social:instagram -> social:all) - per provider only, never across categories; a key
 * that is not a catalogued provider THROWS (never silently widened). Non-umbrella keys translate to themselves.
 */
export function ledgerAccepting(cat: AgreementCatalogue, accepted: 'all' | readonly string[], scopes?: readonly string[]) {
  const acceptedKeys = accepted === 'all' ? null : new Set(accepted.map((k) => {
    const p = cat.providers.find((x) => x.key === k);
    if (!p) throw new Error(`test fixture: ledgerAccepting got an unknown provider ${k}`);
    return agreementKeyFor(cat, p);
  }));
  return async (org: string, _cap: string, platform: string): Promise<TpigLedgerRow[]> => {
    const key = providerOfPlatform(platform);
    if (org !== ORG) return [];
    if (acceptedKeys && !acceptedKeys.has(key)) return [];
    return [acceptedRow(cat, key, scopes)];
  };
}

/**
 * P1a (2026-12-11): enforcement is per category (TPIG_ENFORCED_CATEGORIES; unset = nothing enforced). The default
 * lists EVERY category, so a suite that sets a mode keeps exactly its pre-P1a meaning ("the mode applies to all").
 * Pass `categories` to test a narrower rollout. `mode` undefined clears both variables.
 */
export const ALL_TPIG_CATEGORIES = PROVIDER_CATEGORIES.join(',');
export function setTpigMode(mode: 'enforce' | 'observe' | undefined, categories: string = ALL_TPIG_CATEGORIES): void {
  if (mode === undefined) {
    delete process.env.TPIG_ENFORCEMENT_MODE;
    delete process.env.TPIG_ENFORCED_CATEGORIES;
  } else {
    process.env.TPIG_ENFORCEMENT_MODE = mode;
    process.env.TPIG_ENFORCED_CATEGORIES = categories;
  }
}

/** A minimal NextApiResponse double that records status/json/redirect. */
export function mockRes() {
  const r: any = {
    statusCode: 200, body: undefined as unknown, redirectUrl: null as string | null, headers: {} as Record<string, unknown>,
    status(c: number) { r.statusCode = c; return r; },
    json(b: unknown) { r.body = b; return r; },
    send(b: unknown) { r.body = b; return r; },
    end() { return r; },
    setHeader(k: string, v: unknown) { r.headers[k] = v; return r; },
    redirect(a: number | string, b?: string) {
      if (typeof a === 'number') { r.statusCode = a; r.redirectUrl = b ?? null; } else { r.statusCode = 302; r.redirectUrl = a; }
      return r;
    },
  };
  return r;
}

export function mockReq(over: Record<string, unknown> = {}): any {
  return { method: 'GET', query: {}, body: {}, headers: { host: 'localhost:3000' }, cookies: {}, url: '/', ...over };
}

// ── A tiny recording fake of the database seam (supabase.from / ownedDbTable) ──────────────────────────────────────
type Row = Record<string, any>;
const dbState = { rows: {} as Record<string, Row[]>, writes: [] as Array<{ table: string; op: string; payload: unknown }> };
export const __db = {
  reset(): void { dbState.rows = {}; dbState.writes = []; },
  set(table: string, row: Row): void { (dbState.rows[table] ??= []).push(row); },
  writes(): Array<{ table: string; op: string }> { return dbState.writes.map(({ table, op }) => ({ table, op })); },
  wrote(table: string): boolean { return dbState.writes.some((w) => w.table === table); },
  payloads(table: string): unknown[] { return dbState.writes.filter((w) => w.table === table).map((w) => w.payload); },
  from(table: string): any {
    let op = 'select';
    let payload: any = null;
    const write = (o: string, p: unknown) => { op = o; payload = p; dbState.writes.push({ table, op: o, payload: p }); return chain; };
    const one = (): Row | null => {
      const first = Array.isArray(payload) ? payload[0] : payload;
      if (op === 'insert' || op === 'upsert') return { id: `gen-${table}`, ...(first ?? {}) };
      const existing = dbState.rows[table]?.[0] ?? null;
      if (op === 'update') return existing ? { ...existing, ...(first ?? {}) } : null;
      return existing;
    };
    const chain: any = {
      select: () => chain, eq: () => chain, neq: () => chain, in: () => chain, is: () => chain, not: () => chain,
      gte: () => chain, lte: () => chain, lt: () => chain, gt: () => chain, like: () => chain, ilike: () => chain,
      or: () => chain, order: () => chain, limit: () => chain, range: () => chain, contains: () => chain,
      insert: (p: unknown) => write('insert', p), update: (p: unknown) => write('update', p),
      upsert: (p: unknown) => write('upsert', p), delete: () => write('delete', null),
      single: async () => { const d = one(); return d ? { data: d, error: null, status: 200 } : { data: null, error: { code: 'PGRST116', message: 'no rows' }, status: 406 }; },
      maybeSingle: async () => ({ data: one(), error: null, status: 200 }),
      then: (ok: any, err?: any) => Promise.resolve({
        data: op === 'select' ? (dbState.rows[table] ?? []) : (one() ? [one()] : []), error: null, status: 200, count: 0,
      }).then(ok, err),
    };
    return chain;
  },
};

/** A recording fake CMS adapter: every method name called is pushed to __cmsCalls (answers an empty list). */
export const __cmsCalls: string[] = [];
export function __cmsCall(name: string) {
  return async () => { __cmsCalls.push(name); return []; };
}
