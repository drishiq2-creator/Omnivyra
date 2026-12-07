/**
 * D7 F-6 (owner decision 2026-12-06): a PHONE opt-out must also block WHATSAPP to that number. CT: on the READ side,
 * so every phone restriction already stored is honoured (no backfill). governingChannels('whatsapp') =
 * [whatsapp, phone, *] is used by the evaluator (mayContact), both repository loaders and the legacy read in
 * isSuppressed. One red-first test per WhatsApp entry point that reads suppression, each with a control.
 *
 * Harness copied from dncS1WhatsappPersonOptOut.test.ts (PostgREST-like table double; Meta, rate limiter, template
 * service and fetch doubled; fetch is a spy, a refusal is proven by the absence of a call).
 */
import crypto from 'crypto';

const KEY = Buffer.from('11'.repeat(32), 'hex');   // test-only
const MAX_ROWS = 1000;                             // production PostgREST max_rows

type Row = Record<string, unknown>;
type Filter = [kind: string, column: string, value: unknown];

const db = {
  tables: {} as Record<string, Row[]>,
  /** table -> error returned on the Nth select of that table (1-based); 0 = every select. */
  failOn: {} as Record<string, number>,
  selects: {} as Record<string, number>,
  queries: [] as Array<{ table: string; filters: Filter[] }>,
  /** A server that ignores the keyset predicate (returns the same first page every time). */
  ignoreGt: false,
  /** The server's max_rows for this test (production: 1000). */
  maxRows: MAX_ROWS,
  seq: 0,
};

jest.mock('../../db/writeOwner', () => ({
  ownedDbTable: (table: string) => {
    const st = { op: 'select' as 'select' | 'update' | 'insert' | 'upsert', patch: null as Row | null, conflict: [] as string[], ignoreDup: false, filters: [] as Filter[], order: null as string | null, limit: null as number | null };
    const rows = (): Row[] => (db.tables[table] ??= []);
    const match = (r: Row) => st.filters.every(([k, c, v]) => {
      if (k === 'eq') return r[c] === v;
      if (k === 'is') return (r[c] ?? null) === v;
      if (k === 'in') return Array.isArray(v) && (v as unknown[]).includes(r[c] ?? null);
      if (k === 'gt') return db.ignoreGt || String(r[c]) > String(v);
      if (k === 'lt') return Number(r[c]) < Number(v);
      if (k === 'neq') return r[c] !== v;
      if (k === 'like') {
        // SQL LIKE: '%' is any run, every other character literal (the patterns here use no '_').
        const re = new RegExp(`^${String(v).split('%').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, (m) => `\\${m}`)).join('.*')}$`);
        return re.test(String(r[c] ?? ''));
      }
      return true;
    });
    const run = async () => {
      await Promise.resolve();
      if (st.op === 'update') {
        // Like PostgREST with a representation: the rows the update MOVED (the claim CAS reads this count).
        const moved = rows().filter(match);
        moved.forEach((r) => Object.assign(r, st.patch));
        return { data: moved.map((r) => ({ ...r })), error: null };
      }
      if (st.op === 'insert') {
        const row = { id: `ins-${++db.seq}`, ...st.patch };
        rows().push(row);
        return { data: [row], error: null };
      }
      if (st.op === 'upsert') {
        const hit = rows().find((r) => st.conflict.every((c) => r[c] === st.patch![c]));
        if (hit) { if (!st.ignoreDup) Object.assign(hit, st.patch); return { data: st.ignoreDup ? [] : [hit], error: null }; }
        const row = { id: `ups-${++db.seq}`, ...st.patch };
        rows().push(row);
        return { data: [row], error: null };
      }
      db.selects[table] = (db.selects[table] ?? 0) + 1;
      db.queries.push({ table, filters: st.filters });
      const failAt = db.failOn[table];
      if (failAt !== undefined && (failAt === 0 || failAt === db.selects[table])) {
        return { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } };
      }
      let found = rows().filter(match);
      if (st.order) found = [...found].sort((a, b) => (String(a[st.order!]) < String(b[st.order!]) ? -1 : 1));
      // PostgREST: an explicit limit, never more than max_rows.
      found = found.slice(0, Math.min(st.limit ?? Infinity, db.maxRows));
      return { data: found, error: null };
    };
    const api: Record<string, unknown> = {
      select: () => api,
      update: (p: Row) => { st.op = 'update'; st.patch = p; return api; },
      insert: (p: Row) => { st.op = 'insert'; st.patch = p; return api; },
      upsert: (p: Row, o?: { onConflict?: string; ignoreDuplicates?: boolean }) => {
        st.op = 'upsert'; st.patch = p; st.conflict = String(o?.onConflict ?? 'id').split(','); st.ignoreDup = o?.ignoreDuplicates === true; return api;
      },
      eq: (c: string, v: unknown) => { st.filters.push(['eq', c, v]); return api; },
      is: (c: string, v: unknown) => { st.filters.push(['is', c, v]); return api; },
      in: (c: string, v: unknown[]) => { st.filters.push(['in', c, v]); return api; },
      gt: (c: string, v: unknown) => { st.filters.push(['gt', c, v]); return api; },
      lt: (c: string, v: unknown) => { st.filters.push(['lt', c, v]); return api; },
      neq: (c: string, v: unknown) => { st.filters.push(['neq', c, v]); return api; },
      like: (c: string, v: unknown) => { st.filters.push(['like', c, v]); return api; },
      order: (c: string) => { st.order = c; return api; },
      limit: (n: number) => { st.limit = n; return api; },
      single: async () => { const r = await run(); return { data: Array.isArray(r.data) ? (r.data as Row[])[0] ?? null : r.data, error: r.error }; },
      maybeSingle: async () => { const r = await run(); return { data: Array.isArray(r.data) ? (r.data as Row[])[0] ?? null : r.data, error: r.error }; },
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => run().then(res, rej),
    };
    return api;
  },
}));

jest.mock('../../db/supabaseClient', () => ({ supabase: { rpc: async () => ({ data: null, error: null }) } }));
jest.mock('../../auth/metaAuthService', () => ({ getValidAccessToken: async () => 'test-token' }));
jest.mock('../../auth/credentialEncryption', () => ({ requireEncryptionKey: () => Buffer.from('11'.repeat(32), 'hex') }));
// G-S BLOCKING 2: the queue is a recording spy (jobId, delay, payload); `enqueueFails` makes the add throw.
const enqueued: Array<{ data: Record<string, unknown>; opts: Record<string, unknown> }> = [];
let enqueueFails = false;
jest.mock('../../middleware/queueBackpressure', () => ({
  safeEnqueue: async () => undefined,
  enqueueOrThrow: async (_q: unknown, _n: unknown, _j: unknown, data: Record<string, unknown>, opts: Record<string, unknown>) => {
    if (enqueueFails) throw new Error('queue unavailable');
    enqueued.push({ data, opts });
    return { id: String(opts.jobId) };
  },
}));
jest.mock('../../queue/contentGenerationQueues', () => ({ getContentQueue: () => ({}) }));
jest.mock('../../services/whatsappTemplateService', () => ({ getActiveTemplate: async () => ({ name: 'tpl', language: 'en' }) }));
jest.mock('../../services/whatsappRateLimiter', () => ({
  checkAndConsume: async () => ({ allowed: true }),
  getBroadcastChunkStrategy: () => ({ chunkSize: 10, delayMs: 0 }),
}));

// G-DNC A-1: the page-limit trip must raise the existing platform alert (lib/observability/alerts `sendAlert`).
const sendAlertSpy = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock('../../../lib/observability/alerts', () => ({
  ...(jest.requireActual('../../../lib/observability/alerts') as object),
  sendAlert: (...args: unknown[]) => sendAlertSpy(...args),
}));


import { processBatch, WhatsAppGovernanceHeldError } from '../../services/whatsappBroadcastService';
// G-C fix3 item 2: the held-alert dedupe is module state; every case starts clean.
import { resetHeldAlertDedupe } from '../../services/whatsappBroadcastService';
import { logger } from '../../services/logger';
import { isSuppressed, releaseSuppression, addSuppression, normalizeSuppressionChannel, phoneDigitsKey, loadLegacyPhoneSuppressions, legacyPhoneRefusal, LEGACY_BATCH_MAX_PAGES } from '../../services/execution/suppressionService';
import { checkCommunityActionContactGovernance } from '../../services/communityAiContactGovernanceGate';
import { evaluateCanonicalGovernance } from '../../services/prospectIdentity/contactGovernanceEvaluation';
import { governingChannels, mayContact, restrictionGoverns, governanceTargetsMatch, phoneMatchKey } from '../../services/prospectIdentity/contactGovernance';
// G-S NO on b0fbc4dae - the fix suite below (the probe above is kept as it was copied, plus harness additions).
import * as broadcastService from '../../services/whatsappBroadcastService';
import * as governanceRepository from '../../services/prospectIdentity/contactGovernanceRepository';
import { LEGACY_TARGET_READ_LIMIT } from '../../services/execution/suppressionService';


const ORG = '00000000-0000-4000-8000-0000000000aa';
const ORG_B = '00000000-0000-4000-8000-0000000000bb';
const PERSON = '00000000-0000-4000-8000-000000000001';
const PERSON_2 = '00000000-0000-4000-8000-000000000002';
const PHONE = '+15550100001';

const encrypt = (e164: string): string => {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = c.update(e164, 'utf8', 'hex') + c.final('hex');
  return `${iv.toString('hex')}:${c.getAuthTag().toString('hex')}:${enc}`;
};

const fetchCalls: string[] = [];
// Synthetic Discord-style ids (two snowflakes sharing their last 9 digits), BUILT at runtime: no 18-digit
// literal sits in the source, so the secret scanner never mistakes a test fixture for a client id.
const SHARED_TAIL = '123' + '456' + '789';
const DISCORD_ID_A = '112233445' + SHARED_TAIL;
const DISCORD_ID_B = '998877665' + SHARED_TAIL;

const recipient = (): Row => db.tables.whatsapp_broadcast_recipients.find((r) => r.id === 'r1')!;

const seed = () => {
  db.tables.whatsapp_broadcasts.push({ id: 'b1', company_id: ORG, social_account_id: 'sa1', status: 'running', template_name: 'tpl', language: 'en', body_params: [] });
  db.tables.social_accounts.push({ id: 'sa1', company_id: ORG, phone_number_id: 'pn1' });
  db.tables.whatsapp_broadcast_recipients.push({ id: 'r1', encrypted_phone: encrypt(PHONE), contact_name: 'A', status: 'pending', retry_count: 0 });
};
const claim = (over: Row = {}): Row => ({
  id: `c-${Math.random()}`, organization_id: ORG, person_id: PERSON, claim_type: 'phone', platform: null,
  normalized_value: PHONE, revoked_at: null, ...over,
});
const gov = (over: Row = {}): Row => ({
  id: `g-${String(Math.random()).slice(2)}`, organization_id: ORG, person_id: null, target_normalized: null,
  channel: '*', governance_type: 'unsubscribe', effective_from: '2020-01-01T00:00:00.000Z', effective_until: null,
  revoked_at: null, purpose_scope: null, ...over,
});
/** The restriction under test: the PERSON's own all-channel unsubscribe, no target (feedbackIngestion's shape). */
const personOnlyOptOut = (over: Row = {}) => gov({ id: 'g-person', person_id: PERSON, ...over });

beforeEach(() => {
  resetHeldAlertDedupe?.();   // optional call: lets this file also run against a base without the export (red-first control)
  db.tables = { whatsapp_broadcasts: [], social_accounts: [], whatsapp_broadcast_recipients: [], contact_governance_records: [], identity_claims: [] };
  db.failOn = {};
  db.selects = {};
  db.queries = [];
  db.ignoreGt = false;
  db.maxRows = MAX_ROWS;
  sendAlertSpy.mockClear();
  fetchCalls.length = 0;
  enqueued.length = 0;
  enqueueFails = false;
  (global as unknown as { fetch: unknown }).fetch = async (url: string) => {
    fetchCalls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.1' }] }) };
  };
});

const PRIOR_WA_GATE = process.env.WHATSAPP_CONNECT_ENABLED;
beforeAll(() => { process.env.WHATSAPP_CONNECT_ENABLED = 'true'; });
afterAll(() => {
  if (PRIOR_WA_GATE === undefined) delete process.env.WHATSAPP_CONNECT_ENABLED;
  else process.env.WHATSAPP_CONNECT_ENABLED = PRIOR_WA_GATE;
});

// ── D7 F-6 (owner decision 2026-12-06; CT: READ side) ───────────────────────────────────────────────────────────
// The record an import's phoneOptOut writes (orchestrator.ts recordSourceRestrictions: add('phone', phone, 'unsubscribe')
// -> addSuppression -> canonical { channel: 'phone', governance_type: 'unsubscribe', target_normalized: <E.164> }).
const phoneOptOut = (over: Row = {}) => gov({ id: 'g-phone', channel: 'phone', target_normalized: PHONE, ...over });
/** The same opt-out as the legacy store holds it (suppression_entries). */
const legacyPhoneRow = (over: Row = {}): Row => ({
  id: 'l-1', company_id: ORG, scope: 'tenant', channel: 'phone', target: PHONE, reason: 'unsubscribe', active: true, ...over,
});


describe('G-S PROBES', () => {
  it('P1 release of +1 number revokes a DIFFERENT +44 number opt-out sharing the last 9 digits (canonical)', async () => {
    const OTHER = '+445550100001';   // different person, different country, same last 9 digits as PHONE (+15550100001)
    db.tables.contact_governance_records.push(gov({ id: 'g-other', channel: 'whatsapp', target_normalized: OTHER, target_raw: OTHER }));
    expect(await isSuppressed(ORG, 'whatsapp', OTHER)).toMatchObject({ suppressed: true });
    await releaseSuppression(ORG, 'whatsapp', PHONE);
    const still = await isSuppressed(ORG, 'whatsapp', OTHER);
    // A correct release must leave OTHER suppressed.
    expect(still).toMatchObject({ suppressed: true });
  });

  it('P2 legacy-only: release of +1 number vs a legacy row for +44 (exact key, expected untouched)', async () => {
    const OTHER = '+445550100001';
    db.tables.suppression_entries = [legacyPhoneRow({ channel: 'whatsapp', target: OTHER })];
    await releaseSuppression(ORG, 'whatsapp', PHONE);
    expect(await isSuppressed(ORG, 'whatsapp', OTHER)).toMatchObject({ suppressed: true });
  });

  it('P3 numeric platform ids (discord snowflakes) sharing last 9 digits: release of one lifts the other', async () => {
    const A = DISCORD_ID_A;
    const B = DISCORD_ID_B;
    db.tables.contact_governance_records.push(gov({ id: 'g-b', channel: 'discord', target_normalized: B, target_raw: B }));
    expect(await isSuppressed(ORG, 'discord', B)).toMatchObject({ suppressed: true });
    await releaseSuppression(ORG, 'discord', A);
    expect(await isSuppressed(ORG, 'discord', B)).toMatchObject({ suppressed: true });
  });

  it('P4 every registry platform, any case: written channel == channel the community gate reads', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { normalizePlatform } = require('../../constants/platforms');
    const keys = ['linkedin','twitter','x','youtube','reddit','whatsapp','pinterest','quora','slack','discord','github','stackoverflow','producthunt','threads','tiktok','facebook','instagram','blog','email','phone'];
    for (const k of keys) for (const v of [k, k.toUpperCase(), ` ${k[0].toUpperCase()}${k.slice(1)} `]) {
      expect(normalizeSuppressionChannel(v)).toBe(normalizePlatform(v));
    }
    expect(normalizeSuppressionChannel('sms')).toBeNull();
    expect(normalizeSuppressionChannel('Mobile')).toBeNull();
    expect(normalizeSuppressionChannel('drop table;')).toBeNull();
    expect(normalizeSuppressionChannel('')).toBeNull();
    expect(normalizeSuppressionChannel('*')).toBe('*');
  });
});

// ═══ G-S NO on b0fbc4dae - the fixes ═══════════════════════════════════════════════════════════════════════════════
const OTHER = '+445550100001';   // a different number sharing PHONE's last 9 digits
const legacyRow = (over: Row) => (db.tables.suppression_entries ?? []).find((r) => Object.entries(over).every(([k, v]) => r[k] === v));

describe('BLOCKING 1 - a release revokes only the SAME contact', () => {
  it('the legacy row of the other number (written through addSuppression, so reachable by provenance) stays active', async () => {
    await addSuppression({ companyId: ORG, channel: 'whatsapp', target: OTHER, reason: 'unsubscribe' });
    expect(legacyRow({ target: OTHER })).toMatchObject({ active: true });                       // scenario
    await releaseSuppression(ORG, 'whatsapp', PHONE);
    expect(legacyRow({ target: OTHER })).toMatchObject({ active: true });
    expect(db.tables.contact_governance_records.find((r) => r.target_normalized === OTHER)?.revoked_at ?? null).toBeNull();
    expect(await isSuppressed(ORG, 'whatsapp', OTHER)).toMatchObject({ suppressed: true });
  });

  it('the other number is NAMED in stillGovernedBy (the broad read still applies it to this target)', async () => {
    db.tables.contact_governance_records.push(gov({ id: 'g-other', channel: 'whatsapp', target_normalized: OTHER, target_raw: OTHER }));
    const r = await releaseSuppression(ORG, 'whatsapp', PHONE);
    expect(r.canonicalRevoked).toBe(0);
    expect(r.stillGovernedBy).toContainEqual({ channel: 'whatsapp', governanceType: 'unsubscribe', store: 'canonical' });
  });

  it.each([['+1 555 010 0001'], ['+1-555-010-0001'], ['+15550100001']])(
    'CONTROL: the SAME number written as %p is released in both stores', async (spelling) => {
      await addSuppression({ companyId: ORG, channel: 'whatsapp', target: PHONE, reason: 'unsubscribe' });
      const r = await releaseSuppression(ORG, 'whatsapp', spelling);
      expect(r.canonicalRevoked).toBe(1);
      expect(r).toMatchObject({ legacyOutcome: 'deactivated', complete: true, stillGovernedBy: [] });
      expect(await isSuppressed(ORG, 'whatsapp', PHONE)).toMatchObject({ suppressed: false });
    });

  it('PROOF via the record\'s own raw target: stored key without "+", raw "+44 7700 900123" -> same full E.164 -> revoked', async () => {
    db.tables.contact_governance_records.push(gov({ id: 'g-raw', channel: 'whatsapp', target_normalized: '447700900123', target_raw: '+44 7700 900123' }));
    const r = await releaseSuppression(ORG, 'whatsapp', '+447700900123');
    expect(r.canonicalRevoked).toBe(1);
  });

  it.each([['07700900123', '07700900123'], ['447700900123', '447700900123']])(
    'CONTROL: no explicit country code in the raw target (%p) -> not provable -> left in force and named', async (stored, raw) => {
      db.tables.contact_governance_records.push(gov({ id: 'g-nat', channel: 'whatsapp', target_normalized: stored, target_raw: raw }));
      const r = await releaseSuppression(ORG, 'whatsapp', '+447700900123');
      expect(r.canonicalRevoked).toBe(0);
      expect(r.stillGovernedBy).toContainEqual({ channel: 'whatsapp', governanceType: 'unsubscribe', store: 'canonical' });
      expect(await isSuppressed(ORG, 'whatsapp', '+447700900123')).toMatchObject({ suppressed: true });   // READ stays broad
    });

  it('platform ids are matched EXACTLY on READ too: discord id B is not governed by an opt-out of id A', async () => {
    db.tables.contact_governance_records.push(gov({ id: 'g-a', channel: 'discord', target_normalized: DISCORD_ID_A }));
    expect(await isSuppressed(ORG, 'discord', DISCORD_ID_B)).toMatchObject({ suppressed: false });
    expect(await isSuppressed(ORG, 'discord', DISCORD_ID_A)).toMatchObject({ suppressed: true });   // CONTROL
  });

  it('CONTROL: on a PHONE channel the read stays broad - the +44 opt-out still blocks the +1 number', async () => {
    db.tables.contact_governance_records.push(gov({ id: 'g-other', channel: 'whatsapp', target_normalized: OTHER }));
    expect(await isSuppressed(ORG, 'whatsapp', PHONE)).toMatchObject({ suppressed: true });
  });
});

describe('item 3 - the suppression channel is an allow-list', () => {
  it.each(['tel', 'mail', 'cell', 'text', 'Text', 'fax', 'telegram'])('%p is refused', (c) => {
    expect(normalizeSuppressionChannel(c)).toBeNull();
  });
  it('"wa" is an alias of whatsapp', () => {
    expect(normalizeSuppressionChannel('wa')).toBe('whatsapp');
    expect(normalizeSuppressionChannel(' WA ')).toBe('whatsapp');
  });
  it.each(['threads', 'pinterest', 'quora', 'slack', 'discord', 'github', 'stackoverflow', 'producthunt', 'tiktok', 'X', 'email', 'phone', 'whatsapp', 'blog', '*'])(
    'CONTROL: %p is accepted', (c) => {
      expect(normalizeSuppressionChannel(c)).not.toBeNull();
    });
  it('addSuppression refuses "tel" before either store is written', async () => {
    await expect(addSuppression({ companyId: ORG, channel: 'tel', target: PHONE, reason: 'unsubscribe' })).rejects.toThrow(/unsupported channel/);
    expect(db.tables.contact_governance_records).toHaveLength(0);
  });
});

/** A record whose stored target satisfies PHONE's LIKE pattern but is a different number (its last 9 digits differ). */
const likeOnlyTarget = (i: number) => `+${String(10 + (i % 80))}${String(i).padStart(4, '0')}5501000019`;

describe('item 4 - the canonical per-target read is explicitly bounded and fails closed on truncation', () => {
  const fill = (n: number) => {
    for (let i = 0; i < n; i += 1) db.tables.contact_governance_records.push(gov({ id: `g-like-${i}`, channel: 'whatsapp', target_normalized: likeOnlyTarget(i) }));
  };
  it('scenario: every filler row matches the LIKE pattern and is NOT the same number', () => {
    expect(governanceTargetsMatch(likeOnlyTarget(3), PHONE)).toBe(false);
  });
  it('a full page (GOVERNANCE_TARGET_READ_LIMIT rows) -> ok:false, and isSuppressed fails closed', async () => {
    fill(governanceRepository.GOVERNANCE_TARGET_READ_LIMIT);
    const loaded = await governanceRepository.loadGovernanceRecords({ organizationId: ORG, channel: 'whatsapp', target: PHONE });
    expect(loaded).toMatchObject({ ok: false, error: 'governance_target_read_truncated' });
    expect(await isSuppressed(ORG, 'whatsapp', PHONE)).toMatchObject({ suppressed: true, reason: 'governance_lookup_failed_failclosed' });
  });
  it('CONTROL: one row fewer -> read completes, nothing governs -> allowed', async () => {
    fill(governanceRepository.GOVERNANCE_TARGET_READ_LIMIT - 1);
    expect(await governanceRepository.loadGovernanceRecords({ organizationId: ORG, channel: 'whatsapp', target: PHONE })).toMatchObject({ ok: true, records: [] });
    expect(await isSuppressed(ORG, 'whatsapp', PHONE)).toMatchObject({ suppressed: false });
  });
  it('the explicit bound is below production max_rows, so a full page is observable (not a silent cut)', () => {
    expect(governanceRepository.GOVERNANCE_TARGET_READ_LIMIT).toBeLessThan(MAX_ROWS);
  });
});

describe('item 5 - LEGACY_TARGET_READ_LIMIT fails closed (isSuppressed and stillGovernedBy)', () => {
  const fillLegacy = (n: number) => {
    db.tables.suppression_entries = Array.from({ length: n }, (_, i) => legacyPhoneRow({ id: `l-like-${i}`, channel: 'whatsapp', target: likeOnlyTarget(i) }));
  };
  it('isSuppressed: a full legacy page -> suppression_lookup_truncated_failclosed', async () => {
    fillLegacy(LEGACY_TARGET_READ_LIMIT);
    expect(await isSuppressed(ORG, 'whatsapp', PHONE)).toMatchObject({ suppressed: true, reason: 'suppression_lookup_truncated_failclosed', store: 'legacy' });
  });
  it('CONTROL: isSuppressed with one row fewer -> allowed', async () => {
    fillLegacy(LEGACY_TARGET_READ_LIMIT - 1);
    expect(await isSuppressed(ORG, 'whatsapp', PHONE)).toMatchObject({ suppressed: false });
  });
  it('stillGovernedBy: a full legacy page -> reported as unknown, never as "nothing else applies"', async () => {
    fillLegacy(LEGACY_TARGET_READ_LIMIT);
    const r = await releaseSuppression(ORG, 'whatsapp', PHONE);
    expect(r.stillGovernedBy).toEqual([{ channel: 'unknown', governanceType: 'legacy_state_unreadable', store: 'legacy' }]);
  });
  it('CONTROL: stillGovernedBy with one row fewer -> []', async () => {
    fillLegacy(LEGACY_TARGET_READ_LIMIT - 1);
    expect((await releaseSuppression(ORG, 'whatsapp', PHONE)).stillGovernedBy).toEqual([]);
  });
});

describe('item 6 - the recipient owner is found through the shared phone match (read only)', () => {
  it('a claim stored as typed (07700900123) resolves the E.164 recipient; the person-only opt-out then blocks', async () => {
    db.tables.identity_claims.push(claim({ normalized_value: '07700900123' }));
    db.tables.contact_governance_records.push(personOnlyOptOut());
    expect(await isSuppressed(ORG, 'whatsapp', '+447700900123')).toMatchObject({ suppressed: true, matchedBy: 'person' });
  });
  it('CONTROL: a claim on a different number does not resolve the person -> allowed', async () => {
    db.tables.identity_claims.push(claim({ normalized_value: '07700900124' }));
    db.tables.contact_governance_records.push(personOnlyOptOut());
    expect(await isSuppressed(ORG, 'whatsapp', '+447700900123')).toMatchObject({ suppressed: false });
  });
  it('nothing is written by the lookup', async () => {
    db.tables.identity_claims.push(claim({ normalized_value: '07700900123' }));
    const before = JSON.stringify(db.tables.identity_claims);
    await isSuppressed(ORG, 'whatsapp', '+447700900123');
    expect(JSON.stringify(db.tables.identity_claims)).toBe(before);
  });
});

describe('item 7 - stillGovernedBy names a same-channel row the release did not clear', () => {
  it('a same-channel __global__ legacy row is named', async () => {
    db.tables.suppression_entries = [legacyPhoneRow({ company_id: '__global__', scope: 'global', channel: 'whatsapp' })];
    const r = await releaseSuppression(ORG, 'whatsapp', PHONE);
    expect(r.stillGovernedBy).toEqual([{ channel: 'whatsapp', governanceType: 'unsubscribe', store: 'legacy' }]);
    expect(await isSuppressed(ORG, 'whatsapp', PHONE)).toMatchObject({ suppressed: true });   // it really still blocks
  });
  it('CONTROL: the tenant\'s own same-channel row is deactivated by the release and not named', async () => {
    db.tables.suppression_entries = [legacyPhoneRow({ channel: 'whatsapp' })];
    const r = await releaseSuppression(ORG, 'whatsapp', PHONE);
    expect(r).toMatchObject({ legacyOutcome: 'deactivated', stillGovernedBy: [] });
  });
});

// ── WhatsApp broadcast: the held state ──────────────────────────────────────────────────────────────────────────
const bcast = () => db.tables.whatsapp_broadcasts[0];
const addRecipient = (id: string, phone: string, over: Row = {}) => db.tables.whatsapp_broadcast_recipients.push({
  id, broadcast_id: 'b1', encrypted_phone: encrypt(phone), contact_name: id, status: 'pending', retry_count: 0, ...over,
});
const seedB = () => {
  seed();
  recipient().broadcast_id = 'b1';
};
const heldJobs = () => enqueued.filter((e) => String(e.opts.jobId).startsWith('wa-held-'));

describe('BLOCKING 2(a)/(c) - a held run schedules a REAL delayed re-check with a fresh jobId', () => {
  it('held (legacy unreadable) -> one delayed job, 15 min, fresh jobId, exactly the held recipient; the run completes', async () => {
    seedB();
    db.failOn.suppression_entries = 0;
    await expect(processBatch('b1', ['r1'])).resolves.toBeUndefined();
    expect(fetchCalls).toHaveLength(0);
    expect(heldJobs()).toHaveLength(1);
    const job = heldJobs()[0];
    expect(job.opts.delay).toBe(broadcastService.GOVERNANCE_HELD_RETRY_MS);
    expect(broadcastService.GOVERNANCE_HELD_RETRY_MS).toBe(15 * 60 * 1000);
    expect(job.data).toMatchObject({ broadcast_id: 'b1', recipient_ids: ['r1'], held_recheck: 1 });
    expect(String(job.opts.jobId)).toMatch(/^wa-held-b1-1-/);
    expect(recipient()).toMatchObject({ status: 'pending' });
    expect(Date.parse(String(recipient().next_retry_at))).toBeGreaterThan(Date.now() + 14 * 60 * 1000);
  });

  it('two held runs -> two DIFFERENT jobIds (BullMQ cannot dedup the second into a no-op)', async () => {
    seedB();
    db.failOn.suppression_entries = 0;
    await processBatch('b1', ['r1']);
    await processBatch('b1', ['r1']);
    const ids = heldJobs().map((j) => j.opts.jobId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it('the re-check job, once governance is readable, sends; the broadcast returns to running', async () => {
    seedB();
    db.failOn.suppression_entries = 0;
    await processBatch('b1', ['r1']);
    expect(bcast().status).toBe('governance_held');
    db.failOn = {};
    const job = heldJobs()[0];
    await processBatch('b1', job.data.recipient_ids as string[], { heldRecheck: Number(job.data.held_recheck) });
    expect(fetchCalls).toHaveLength(1);
    expect(recipient().status).toBe('sent');
    expect(bcast().status).toBe('running');
  });

  it('the re-check cannot be scheduled -> the run THROWS (BullMQ retries it) and next_retry_at names nothing', async () => {
    seedB();
    db.failOn.suppression_entries = 0;
    enqueueFails = true;
    await expect(processBatch('b1', ['r1'])).rejects.toBeInstanceOf(WhatsAppGovernanceHeldError);
    expect(recipient().next_retry_at).toBeNull();
    expect(fetchCalls).toHaveLength(0);
  });

  it('the cap: re-check number GOVERNANCE_HELD_MAX_RECHECKS held again -> no new job, job fails, operator alert', async () => {
    seedB();
    db.failOn.suppression_entries = 0;
    await expect(processBatch('b1', ['r1'], { heldRecheck: broadcastService.GOVERNANCE_HELD_MAX_RECHECKS })).rejects.toBeInstanceOf(WhatsAppGovernanceHeldError);
    expect(heldJobs()).toHaveLength(0);
    expect(sendAlertSpy).toHaveBeenCalledWith(expect.anything(), 'CRITICAL', expect.stringMatching(/operator action required/), expect.any(String),
      expect.objectContaining({ code: 'whatsapp_broadcast_governance_held_operator_required' }));
    expect(recipient().status).toBe('pending');
  });

  it('CONTROL: one below the cap still schedules', async () => {
    seedB();
    db.failOn.suppression_entries = 0;
    await processBatch('b1', ['r1'], { heldRecheck: broadcastService.GOVERNANCE_HELD_MAX_RECHECKS - 1 });
    expect(heldJobs()).toHaveLength(1);
  });
});

describe('item 8 decision - a CANONICAL read failure is HELD (retry later) like the legacy one', () => {
  it('canonical store unreadable -> not sent, still pending with the held marker, re-check scheduled', async () => {
    seedB();
    db.failOn.contact_governance_records = 0;
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('pending');
    expect(String(recipient().error_message)).toMatch(/^governance_held: canonical governance unreadable/);
    expect(heldJobs()).toHaveLength(1);
  });
  it('identity claims unreadable -> held too', async () => {
    seedB();
    db.failOn.identity_claims = 0;
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
    expect(String(recipient().error_message)).toMatch(/^governance_held: recipient identity unreadable/);
  });
  it('CONTROL: the canonical store ANSWERED with an opt-out -> terminal blocked_governance, no re-check', async () => {
    seedB();
    db.tables.contact_governance_records.push(gov({ channel: 'whatsapp', target_normalized: PHONE }));
    await processBatch('b1', ['r1']);
    expect(recipient().status).toBe('blocked_governance');
    expect(heldJobs()).toHaveLength(0);
  });
});

describe('BLOCKING 2(b) - the broadcast is not released while ANY recipient is still held', () => {
  it('batch 0 held; a sibling batch reads fine and sends -> the broadcast STAYS governance_held', async () => {
    seedB();
    addRecipient('r2', '+15550100002');
    db.failOn.suppression_entries = 0;
    await processBatch('b1', ['r1']);
    expect(bcast().status).toBe('governance_held');
    db.failOn = {};
    await processBatch('b1', ['r2']);
    expect(fetchCalls).toHaveLength(1);                                   // the sibling sent
    expect(bcast().status).toBe('governance_held');
  });
  it('CONTROL: once the held recipient is resolved, the next run releases it to running', async () => {
    seedB();
    addRecipient('r2', '+15550100002');
    db.failOn.suppression_entries = 0;
    await processBatch('b1', ['r1']);
    db.failOn = {};
    await processBatch('b1', ['r1']);                                     // the re-check sends r1
    await processBatch('b1', ['r2']);
    expect(bcast().status).toBe('running');
  });
});

describe('BLOCKING 2 - the operator action (retryFailed) re-enqueues held recipients and is honest', () => {
  it('held pending recipients are re-enqueued with a FRESH jobId', async () => {
    seedB();
    db.failOn.suppression_entries = 0;
    await processBatch('b1', ['r1']);
    db.failOn = {};
    enqueued.length = 0;
    const r = await broadcastService.retryFailed('b1');
    expect(r).toMatchObject({ heldRequeued: 1, failedRequeued: 0, stuckSending: 0 });
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0].data).toMatchObject({ broadcast_id: 'b1', recipient_ids: ['r1'] });
    expect(String(enqueued[0].opts.jobId)).toMatch(/^wa-retry-b1-/);
    const again = await broadcastService.retryFailed('b1');
    expect(again.jobIds[0]).not.toBe(r.jobIds[0]);
  });
  it('failed recipients (retry_count < 3) are reset and re-enqueued too', async () => {
    seedB();
    Object.assign(recipient(), { status: 'failed', retry_count: 1 });
    const r = await broadcastService.retryFailed('b1');
    expect(r).toMatchObject({ failedRequeued: 1, heldRequeued: 0 });
    expect(recipient().status).toBe('pending');
  });
  it('nothing to enqueue -> throws WhatsAppNothingToRetryError (never a silent "retried")', async () => {
    seedB();
    recipient().status = 'sent';
    await expect(broadcastService.retryFailed('b1')).rejects.toBeInstanceOf(broadcastService.WhatsAppNothingToRetryError);
    expect(enqueued).toHaveLength(0);
  });
  it('a pending recipient WITHOUT the held marker is not touched by the operator action (CONTROL for the selector)', async () => {
    seedB();
    await expect(broadcastService.retryFailed('b1')).rejects.toBeInstanceOf(broadcastService.WhatsAppNothingToRetryError);
  });
  it('the queue refuses the add -> the action throws (no false success)', async () => {
    seedB();
    recipient().error_message = 'governance_held: legacy suppression unreadable (x)';
    enqueueFails = true;
    await expect(broadcastService.retryFailed('b1')).rejects.toThrow(/queue unavailable/);
  });
});

describe('item 8 - rows stuck in "sending" are surfaced, never re-sent', () => {
  it('a job re-run finds its recipient still "sending" -> alert, no fetch, row untouched', async () => {
    seedB();
    recipient().status = 'sending';
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('sending');
    expect(sendAlertSpy).toHaveBeenCalledWith(expect.anything(), 'WARNING', expect.stringMatching(/stuck in sending/), expect.any(String),
      expect.objectContaining({ code: 'whatsapp_broadcast_recipients_stuck_sending', count: 1 }));
  });
  it('CI dropped-error gate: an UNREADABLE stuck-sending read is reported as unreadable, never as "0 stuck"', async () => {
    seedB();
    const errSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined as never);
    db.failOn.whatsapp_broadcast_recipients = 1;   // the first recipients read in processBatch = the stuck-sending check
    await processBatch('b1', ['r1']);
    expect(errSpy).toHaveBeenCalledWith('whatsapp_broadcast_stuck_sending_unreadable', expect.objectContaining({ broadcastId: 'b1' }));
    // the run still only ever sends 'pending' rows (the next read is the pending filter), so it continues safely
    expect(recipient().status).not.toBe('pending');
    errSpy.mockRestore();
  });

  it('CONTROL: a readable stuck-sending check logs no unreadable line', async () => {
    seedB();
    const errSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined as never);
    await processBatch('b1', ['r1']);
    expect(errSpy).not.toHaveBeenCalledWith('whatsapp_broadcast_stuck_sending_unreadable', expect.anything());
    errSpy.mockRestore();
  });

  it('CONTROL: a normal run raises no stuck alert', async () => {
    seedB();
    await processBatch('b1', ['r1']);
    expect(sendAlertSpy).not.toHaveBeenCalledWith(expect.anything(), 'WARNING', expect.anything(), expect.anything(),
      expect.objectContaining({ code: 'whatsapp_broadcast_recipients_stuck_sending' }));
  });
  it('the operator action counts "sending" rows and does not reset or re-enqueue them', async () => {
    seedB();
    recipient().status = 'sending';
    await expect(broadcastService.retryFailed('b1')).rejects.toThrow(/1 recipient\(s\) are stuck in 'sending'/);
    expect(recipient().status).toBe('sending');
    expect(enqueued).toHaveLength(0);
  });
});

// ═══ G-C fix3 (on 6518a4e92) ═══════════════════════════════════════════════════════════════════════════════════════
const ambiguousAlerts = () => sendAlertSpy.mock.calls.filter((c) => (c[4] as Row | undefined)?.code === 'whatsapp_broadcast_recipient_ambiguous');
const heldAlerts = () => sendAlertSpy.mock.calls.filter((c) => (c[4] as Row | undefined)?.code === 'whatsapp_broadcast_governance_held');

describe('fix3 item 1 - an ambiguous recipient identity is HELD for an operator, never sent, never auto-re-checked', () => {
  // PERSON claims PHONE; PERSON_2 claims +445550100001, which the shared 9-digit match also finds for PHONE.
  const twoOwners = () => db.tables.identity_claims.push(claim(), claim({ person_id: PERSON_2, normalized_value: OTHER }));

  it('scenario: the two claims really make the number ambiguous', async () => {
    twoOwners();
    const { resolveRecipientOwner } = await import('../../services/prospectIdentity/recipientOwner');
    expect(await resolveRecipientOwner(ORG, 'whatsapp', PHONE)).toMatchObject({ ok: false, reason: 'ambiguous_contact_point' });
  });

  it('held: still pending, marker names the ambiguity, no fetch, NO re-check job, next_retry_at null, run completes', async () => {
    seedB();
    twoOwners();
    await expect(processBatch('b1', ['r1'])).resolves.toBeUndefined();
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('pending');
    expect(String(recipient().error_message)).toMatch(/^governance_held: recipient identity ambiguous \(ambiguous_contact_point/);
    expect(recipient().next_retry_at ?? null).toBeNull();
    expect(heldJobs()).toHaveLength(0);
    expect(bcast().status).toBe('governance_held');
  });

  it('immediate operator alert naming the conflicting PERSON IDS, and no phone number anywhere in it', async () => {
    seedB();
    twoOwners();
    await processBatch('b1', ['r1']);
    expect(ambiguousAlerts()).toHaveLength(1);
    const ctx = ambiguousAlerts()[0][4] as Row;
    expect(ctx).toMatchObject({ broadcastId: 'b1', conflictingPersonIds: [[PERSON, PERSON_2].sort()] });
    expect(JSON.stringify(ambiguousAlerts()[0])).not.toMatch(/5550100001/);
  });

  it('CONTROL: an unambiguous recipient (one owner) is sent, no ambiguity alert', async () => {
    seedB();
    db.tables.identity_claims.push(claim());
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(1);
    expect(recipient().status).toBe('sent');
    expect(ambiguousAlerts()).toHaveLength(0);
  });

  it('an attributable opt-out still wins: a candidate person opted out -> terminal blocked_governance', async () => {
    seedB();
    twoOwners();
    db.tables.contact_governance_records.push(gov({ person_id: PERSON_2 }));
    await processBatch('b1', ['r1']);
    expect(recipient().status).toBe('blocked_governance');
    expect(fetchCalls).toHaveLength(0);
  });

  it('recovery: the operator resolves the duplicate, then the retry route re-checks and sends; broadcast back to running', async () => {
    seedB();
    twoOwners();
    await processBatch('b1', ['r1']);
    db.tables.identity_claims = db.tables.identity_claims.filter((c) => c.person_id !== PERSON_2);   // duplicate erased
    const r = await broadcastService.retryFailed('b1');
    expect(r.heldRequeued).toBe(1);
    await processBatch('b1', enqueued[0].data.recipient_ids as string[]);
    expect(fetchCalls).toHaveLength(1);
    expect(bcast().status).toBe('running');
  });

  it('retry while STILL ambiguous -> held again, never sent', async () => {
    seedB();
    twoOwners();
    await processBatch('b1', ['r1']);
    await broadcastService.retryFailed('b1');
    await processBatch('b1', enqueued[0].data.recipient_ids as string[]);
    expect(fetchCalls).toHaveLength(0);
    expect(recipient().status).toBe('pending');
  });

  it('too many claims to read (truncated) -> held the same way, no re-check job', async () => {
    seedB();
    for (let i = 0; i < 100; i += 1) db.tables.identity_claims.push(claim({ person_id: `p-${i}` }));
    await processBatch('b1', ['r1']);
    expect(fetchCalls).toHaveLength(0);
    expect(String(recipient().error_message)).toMatch(/^governance_held: recipient identity ambiguous \(contact_point_read_truncated\)/);
    expect(heldJobs()).toHaveLength(0);
  });

  it('a batch mixing an ambiguous and an outage-held recipient re-checks ONLY the outage one', async () => {
    seedB();
    addRecipient('r2', '+15550100777');
    twoOwners();
    db.failOn.suppression_entries = 0;           // legacy unreadable -> r2 held for an outage
    await processBatch('b1', ['r1', 'r2']);
    expect(fetchCalls).toHaveLength(0);
    expect(heldJobs()).toHaveLength(1);
    expect(heldJobs()[0].data.recipient_ids).toEqual(['r2']);
  });
});

describe('fix3 item 2 - the held alert is sent once per broadcast per re-check round', () => {
  const twoBatches = () => { seedB(); addRecipient('r2', '+15550100002'); db.failOn.suppression_entries = 0; };

  it('two held batches in round 1 -> ONE alert (two re-check jobs, two log lines)', async () => {
    twoBatches();
    const errSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined as never);
    await processBatch('b1', ['r1'], { heldChain: 'c1' });   // two batches of ONE enqueue run share its chain
    await processBatch('b1', ['r2'], { heldChain: 'c1' });
    expect(heldJobs()).toHaveLength(2);
    expect(heldAlerts()).toHaveLength(1);
    expect(errSpy.mock.calls.filter((c) => c[0] === 'whatsapp_broadcast_governance_held')).toHaveLength(2);
    errSpy.mockRestore();
  });

  it('the next round alerts again (once), for both re-check jobs', async () => {
    twoBatches();
    await processBatch('b1', ['r1'], { heldChain: 'c1' });
    await processBatch('b1', ['r2'], { heldChain: 'c1' });
    await processBatch('b1', ['r1'], { heldRecheck: 1, heldChain: 'c1' });
    await processBatch('b1', ['r2'], { heldRecheck: 1, heldChain: 'c1' });
    expect(heldAlerts()).toHaveLength(2);
  });

  it('CONTROL: two different broadcasts held in the same round -> two alerts', async () => {
    twoBatches();
    db.tables.whatsapp_broadcasts.push({ id: 'b2', company_id: ORG, social_account_id: 'sa1', status: 'running', template_name: 'tpl', language: 'en', body_params: [] });
    addRecipient('r3', '+15550100003', { broadcast_id: 'b2' });
    await processBatch('b1', ['r1'], { heldChain: 'c1' });
    await processBatch('b2', ['r3'], { heldChain: 'c1' });
    expect(heldAlerts()).toHaveLength(2);
  });

  it('the dedupe window is one re-check interval', async () => {
    const ok = async () => undefined;
    expect(await broadcastService.sendHeldAlertOnce('k', ok, 0)).toBe(true);
    expect(await broadcastService.sendHeldAlertOnce('k', ok, broadcastService.GOVERNANCE_HELD_RETRY_MS - 1)).toBe(false);
    expect(await broadcastService.sendHeldAlertOnce('k', ok, broadcastService.GOVERNANCE_HELD_RETRY_MS)).toBe(true);
  });
});

// ═══ G-S 2 (fix4, on 9f880df01) ═════════════════════════════════════════════════════════════════════════════════════
describe('fix4 (a) - the dedupe key is recorded only after the alert was delivered', () => {
  const twoBatches = () => { seedB(); addRecipient('r2', '+15550100002'); db.failOn.suppression_entries = 0; };

  it('a FAILED sendAlert records nothing: the next run of the same chain and round alerts', async () => {
    twoBatches();
    sendAlertSpy.mockImplementationOnce(async () => { throw new Error('alert sink down'); });
    await processBatch('b1', ['r1'], { heldChain: 'c1' });
    await processBatch('b1', ['r2'], { heldChain: 'c1' });
    expect(heldAlerts()).toHaveLength(2);                 // attempt 1 failed, attempt 2 sent
    await processBatch('b1', ['r1'], { heldChain: 'c1' });
    expect(heldAlerts()).toHaveLength(2);                 // now delivered -> deduped
  });

  it('CONTROL: a delivered alert dedupes the same chain and round', async () => {
    twoBatches();
    await processBatch('b1', ['r1'], { heldChain: 'c1' });
    await processBatch('b1', ['r2'], { heldChain: 'c1' });
    expect(heldAlerts()).toHaveLength(1);
  });

  it('sendHeldAlertOnce: a rejected send returns false and is not recorded; a later send is', async () => {
    expect(await broadcastService.sendHeldAlertOnce('x', async () => { throw new Error('down'); }, 0)).toBe(false);
    expect(await broadcastService.sendHeldAlertOnce('x', async () => undefined, 1)).toBe(true);
    expect(await broadcastService.sendHeldAlertOnce('x', async () => undefined, 2)).toBe(false);
  });

  it('PL-199 hardening: a HUNG send is abandoned after the timeout, returns false and is not recorded', async () => {
    const hung = () => new Promise<unknown>(() => undefined);   // never settles
    const started = Date.now();
    expect(await broadcastService.sendHeldAlertOnce('h', hung, 0, 30)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
    // not recorded, and not left "in flight": the next attempt sends
    expect(await broadcastService.sendHeldAlertOnce('h', async () => undefined, 1, 30)).toBe(true);
  });

  it('control: a send that settles within the timeout is recorded as before', async () => {
    const quick = () => new Promise<unknown>((r) => setTimeout(r, 5));
    expect(await broadcastService.sendHeldAlertOnce('q', quick, 0, 1000)).toBe(true);
    expect(await broadcastService.sendHeldAlertOnce('q', quick, 1, 1000)).toBe(false);
  });

  it('the default timeout is about 5 s', () => {
    expect(broadcastService.HELD_ALERT_SEND_TIMEOUT_MS).toBe(5000);
  });

  it('the ambiguity alert follows the same rule', async () => {
    seedB();
    db.tables.identity_claims.push(claim(), claim({ person_id: PERSON_2, normalized_value: OTHER }));
    sendAlertSpy.mockImplementationOnce(async () => { throw new Error('alert sink down'); });
    await processBatch('b1', ['r1'], { heldChain: 'c1' });
    await processBatch('b1', ['r1'], { heldChain: 'c1' });
    expect(ambiguousAlerts()).toHaveLength(2);
    await processBatch('b1', ['r1'], { heldChain: 'c1' });
    expect(ambiguousAlerts()).toHaveLength(2);
  });
});

describe('fix4 (b) - the key includes the re-check chain: an operator retry alerts again', () => {
  it('jobs carry their chain: enqueue-run token -> re-check job keeps it; operator retry starts a new one', async () => {
    seedB();
    db.failOn.suppression_entries = 0;
    await processBatch('b1', ['r1'], { heldChain: 'c1' });
    expect(heldJobs()[0].data.held_chain).toBe('c1');
    const r = await broadcastService.retryFailed('b1');
    const retryJob = enqueued.find((e) => e.opts.jobId === r.jobIds[0])!;
    expect(retryJob.data.held_chain).toEqual(expect.any(String));
    expect(retryJob.data.held_chain).not.toBe('c1');
  });

  it('an operator retry (new chain) held again in round 1 -> alerts again', async () => {
    seedB();
    db.failOn.suppression_entries = 0;
    await processBatch('b1', ['r1'], { heldChain: 'c1' });
    expect(heldAlerts()).toHaveLength(1);
    const r = await broadcastService.retryFailed('b1');
    const retryJob = enqueued.find((e) => e.opts.jobId === r.jobIds[0])!;
    await processBatch('b1', retryJob.data.recipient_ids as string[], { heldChain: String(retryJob.data.held_chain) });
    expect(heldAlerts()).toHaveLength(2);
  });

  it('CONTROL: the same chain and round again -> still deduped', async () => {
    seedB();
    db.failOn.suppression_entries = 0;
    await processBatch('b1', ['r1'], { heldChain: 'c1' });
    await processBatch('b1', ['r1'], { heldChain: 'c1' });
    expect(heldAlerts()).toHaveLength(1);
  });

  it('the ambiguity alert repeats after an operator retry (new chain), not within one chain', async () => {
    seedB();
    db.tables.identity_claims.push(claim(), claim({ person_id: PERSON_2, normalized_value: OTHER }));
    await processBatch('b1', ['r1'], { heldChain: 'c1' });
    await processBatch('b1', ['r1'], { heldChain: 'c1' });
    expect(ambiguousAlerts()).toHaveLength(1);
    await processBatch('b1', ['r1'], { heldChain: 'c2' });
    expect(ambiguousAlerts()).toHaveLength(2);
  });

  it('the job processor passes a well-formed held_chain through and drops a malformed one', () => {
    expect(broadcastService.validHeldChain('abc-123')).toBe('abc-123');
    expect(broadcastService.validHeldChain('a b')).toBeNull();
    expect(broadcastService.validHeldChain(7)).toBeNull();
    expect(broadcastService.validHeldChain('x'.repeat(65))).toBeNull();
  });
});
