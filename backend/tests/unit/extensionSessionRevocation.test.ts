/**
 * Server-side extension session revocation (EXTENSION-SESSION-REVOCATION-DESIGN.md section 3 tests; owner priority 1).
 * Each refusal has a passing control. Synthetic tokens and in-memory stores only.
 */
process.env.EXTENSION_SESSION_SECRET = 'test-extension-session-secret-not-production';
import { Readable } from 'stream';
import { createHash, createHmac, randomBytes } from 'crypto';

const mockNonces = new Set<string>();
jest.mock('../../db/supabaseClient', () => ({
  supabase: {
    rpc: async (fn: string, a: any) => {
      if (fn !== 'extension_request_nonce_record') return { data: null, error: { message: 'unexpected' } };
      if (mockNonces.has(a.p_nonce_key)) return { data: false, error: null };
      mockNonces.add(a.p_nonce_key);
      return { data: true, error: null };
    },
    from: () => { throw new Error('reads go through the revocation ports override'); },
  },
}));
const mockMembership = { ok: true as boolean };
jest.mock('../../services/extensionMembershipService', () => ({
  checkExtensionMembership: async () => (mockMembership.ok ? { ok: true } : { ok: false, outcome: 'denied', reason: 'NOT_A_MEMBER' }),
}));

import { requireExtensionAuth, setExtensionRevocationPortsForTests } from '../../middleware/extensionAuthMiddleware';
import { withExtensionRawBody } from '../../middleware/extensionRawBody';
import {
  deriveExtensionHmacSecret, issueExtensionSessionToken, sessionIssuedAt, verifyExtensionSessionToken,
  EXTENSION_SESSION_LIFETIME_MS, type ExtensionSessionPayload,
} from '../../services/extensionSessionService';
import { checkExtensionSessionRevocation, supabaseRevocationPorts, type RevocationPorts } from '../../services/extensionSessionRevocation';

const ORG = 'org-1';
const OTHER_ORG = 'org-2';
const U1 = 'user-1';

// ------------------------------------------------------------------ revocation store (in memory, design semantics)
type Rev = { org: string; user: string | null; product: string | null; at: number };
const store = { revs: [] as Rev[], userEpoch: new Map<string, number>(), deleted: new Set<string>(), down: false, absent: false };
const memPorts: RevocationPorts = {
  strongestWatermark: async (org, user, product) => {
    if (store.down) return 'unreadable';
    if (store.absent) return 'absent';
    const hits = store.revs.filter((r) => r.org === org && (r.user === null || r.user === user) && (r.product === null || product === null || r.product === product));
    return hits.length ? Math.max(...hits.map((h) => h.at)) : null;
  },
  userRevokedAfter: async (user) => (store.down ? 'unreadable' : store.deleted.has(user) ? 'no_user' : store.userEpoch.get(user) ?? null),
};
beforeEach(() => {
  store.revs = []; store.userEpoch.clear(); store.deleted.clear(); store.down = false; store.absent = false; mockMembership.ok = true; mockNonces.clear();
  setExtensionRevocationPortsForTests(memPorts as any);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { setExtensionRevocationPortsForTests(null); jest.restoreAllMocks(); });

// ------------------------------------------------------------------ signed requests through the real middleware
function mint(over: Partial<ExtensionSessionPayload> = {}) {
  const issuedAt = Date.now() - 60_000;
  const s: ExtensionSessionPayload = { userId: U1, orgId: ORG, issuedAt, expiresAt: issuedAt + EXTENSION_SESSION_LIFETIME_MS, hmacNonce: randomBytes(6).toString('hex'), product: 'salesnav', ...over };
  return { s, token: issueExtensionSessionToken(s), secret: deriveExtensionHmacSecret({ ...s, nonce: s.hmacNonce! }) };
}
async function call(t: ReturnType<typeof mint>, path = '/api/extension/validate', body = '{}', options: any = {}) {
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString('hex');
  const bodyHash = createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex');
  const sig = createHmac('sha256', t.secret).update(`POST\n${path}\n${ts}\n${nonce}\n${bodyHash}`).digest('hex');
  const req: any = Readable.from([Buffer.from(body, 'utf8')]);
  Object.assign(req, { method: 'POST', url: path, query: {}, headers: {
    authorization: `Bearer ${t.token}`, 'content-type': 'application/json', 'x-omnivyra-timestamp': ts, 'x-omnivyra-nonce': nonce, 'x-omnivyra-signature': sig } });
  const out = { status: 0, body: undefined as any, membership: null as string | null };
  const res: any = { status: (c: number) => { out.status = c; return res; }, json: (b: unknown) => { out.body = b; return res; }, setHeader: () => res };
  await withExtensionRawBody(async (rq: any, rs: any) => {
    const a = await requireExtensionAuth(rq, rs, options);
    if (!a) return;
    out.membership = a.membership;
    rs.status(200).json({ ok: true });
  })(req, res);
  return out;
}
const revoke = (r: Partial<Rev> = {}) => store.revs.push({ org: ORG, user: null, product: null, at: Date.now(), ...r });

describe('the watermark through requireExtensionAuth', () => {
  it('CONTROL: no revocation -> the signed request passes', async () => {
    expect((await call(mint())).status).toBe(200);
  });
  it('a token issued BEFORE the watermark -> 401 INVALID_SESSION / SESSION_REVOKED (the extension signs out)', async () => {
    const t = mint();
    revoke({ user: U1 });
    expect(await call(t)).toMatchObject({ status: 401, body: { error: 'INVALID_SESSION', reason: 'SESSION_REVOKED' } });
  });
  it('re-pairing AFTER the revocation works (a token issued later passes)', async () => {
    revoke({ user: U1, at: Date.now() - 30_000 });
    expect((await call(mint({ issuedAt: Date.now() - 1000, expiresAt: Date.now() - 1000 + EXTENSION_SESSION_LIFETIME_MS })))).toMatchObject({ status: 200 });
  });
  it('scope: another user / the other product / another company are unaffected', async () => {
    revoke({ user: 'someone-else' });
    revoke({ user: U1, product: 'linkedin_engagement' });
    store.revs.push({ org: OTHER_ORG, user: null, product: null, at: Date.now() });
    expect((await call(mint())).status).toBe(200);                                     // salesnav session of U1 in ORG
    expect((await call(mint({ product: 'linkedin_engagement' }))).status).toBe(401);   // CONTROL: the revoked product
  });
  it('a company-wide revocation revokes every user and product of that company', async () => {
    revoke();
    expect((await call(mint())).status).toBe(401);
    expect((await call(mint({ userId: 'user-2', product: 'linkedin_engagement' }))).status).toBe(401);
  });
  it('a LEGACY token without issuedAt is revocable (issued = expiresAt - 12 h)', async () => {
    const t = mint({ issuedAt: undefined, expiresAt: Date.now() + 2 * 3600_000 });
    expect(sessionIssuedAt(t.s)).toBe(t.s.expiresAt - EXTENSION_SESSION_LIFETIME_MS);
    expect((await call(t)).status).toBe(200);                                          // CONTROL
    revoke({ user: U1 });
    expect((await call(t)).status).toBe(401);
  });
  it('web "sign out everywhere" (users.session_revoked_after) revokes the extension sessions too', async () => {
    const t = mint();
    store.userEpoch.set(U1, Date.now());
    expect(await call(t)).toMatchObject({ status: 401, body: { reason: 'SESSION_REVOKED' } });
  });
  it('a store read error FAILS CLOSED (503, retryable - not a sign-out)', async () => {
    store.down = true;
    expect(await call(mint())).toMatchObject({ status: 503, body: { error: 'SESSION_REVOCATION_LOOKUP_ERROR', retryable: true } });
  });
  it('before the migration is applied (table absent) only the web epoch applies - no lockout', async () => {
    store.absent = true;
    expect((await call(mint())).status).toBe(200);
    store.userEpoch.set(U1, Date.now());
    expect((await call(mint())).status).toBe(401);
  });
  it('an OUTCOME REPORT for work the session holds is still recorded (report-only), never new work', async () => {
    const t = mint();
    revoke({ user: U1 });
    const report = await call(t, '/api/extension/action-result', '{"command_id":"c1"}', { membership: 'report-outcome' });
    expect(report).toMatchObject({ status: 200, membership: 'report-only' });
    const work = await call(t, '/api/extension/commands', '{}', { membership: 'report-outcome' });
    expect(work.status).toBe(401);                                                      // outside the allowlist
  });
  it('the revocation check runs BEFORE membership (a revoked session never reaches the membership read)', async () => {
    mockMembership.ok = false;
    revoke({ user: U1 });
    expect((await call(mint())).status).toBe(401);
  });
});

describe('token: issuedAt is signed and validated', () => {
  it('round-trips; a malformed or after-expiry issuedAt is refused', () => {
    const now = Date.now();
    expect(verifyExtensionSessionToken(issueExtensionSessionToken({ userId: U1, orgId: ORG, issuedAt: now, expiresAt: now + 1000 }))).toMatchObject({ issuedAt: now });
    expect(verifyExtensionSessionToken(issueExtensionSessionToken({ userId: U1, orgId: ORG, issuedAt: now + 5000, expiresAt: now + 1000 }))).toBeNull();
    expect(verifyExtensionSessionToken(issueExtensionSessionToken({ userId: U1, orgId: ORG, issuedAt: 'x' as any, expiresAt: now + 1000 }))).toBeNull();
  });
});

describe('checkExtensionSessionRevocation (pure)', () => {
  const base = { orgId: ORG, userId: U1, product: 'salesnav' as const, issuedAtMs: 1000 };
  it('ties go to the revocation; a later token passes', async () => {
    const p = (w: number | null): RevocationPorts => ({ strongestWatermark: async () => w, userRevokedAfter: async () => null });
    expect(await checkExtensionSessionRevocation(base, p(1000))).toBe('revoked');
    expect(await checkExtensionSessionRevocation(base, p(999))).toBe('active');
  });
  it('a throwing port or a non-finite issue time -> unreadable', async () => {
    expect(await checkExtensionSessionRevocation(base, { strongestWatermark: async () => { throw new Error('x'); }, userRevokedAfter: async () => null })).toBe('unreadable');
    expect(await checkExtensionSessionRevocation({ ...base, issuedAtMs: NaN }, memPorts)).toBe('unreadable');
  });
});

describe('supabaseRevocationPorts', () => {
  const from = (answers: Record<string, any>) => (t: string) => {
    const q: any = new Proxy({}, { get(_x, prop) { if (prop === 'then') return (res: any) => Promise.resolve(answers[t]).then(res); return () => q; } });
    return q;
  };
  it('the strongest APPLICABLE watermark (user/product scoping applied); none -> null', async () => {
    const at = (iso: string) => ({ revoked_before: iso });
    const p = supabaseRevocationPorts(from({ extension_session_revocations: { data: [
      { ...at('2026-12-02T10:00:00Z'), user_id: null, product: null },
      { ...at('2026-12-02T12:00:00Z'), user_id: 'someone-else', product: null },
      { ...at('2026-12-02T11:00:00Z'), user_id: U1, product: 'linkedin_engagement' },
      { ...at('2026-12-02T10:30:00Z'), user_id: U1, product: 'salesnav' },
    ], error: null, status: 200 } }));
    expect(await p.strongestWatermark(ORG, U1, 'salesnav')).toBe(Date.parse('2026-12-02T10:30:00Z'));
    const none = supabaseRevocationPorts(from({ extension_session_revocations: { data: [], error: null, status: 200 } }));
    expect(await none.strongestWatermark(ORG, U1, 'salesnav')).toBeNull();
  });
  it('table absent -> absent; an error or a malformed row -> unreadable (never "not revoked")', async () => {
    expect(await supabaseRevocationPorts(from({ extension_session_revocations: { data: null, error: { code: '42P01' } } })).strongestWatermark(ORG, U1, null)).toBe('absent');
    expect(await supabaseRevocationPorts(from({ extension_session_revocations: { data: null, error: { message: 'x' } } })).strongestWatermark(ORG, U1, null)).toBe('unreadable');
    expect(await supabaseRevocationPorts(from({ extension_session_revocations: { data: [{ revoked_before: 'garbage', user_id: null, product: null }], error: null, status: 200 } })).strongestWatermark(ORG, U1, null)).toBe('unreadable');
  });
  it('users.session_revoked_after: null -> never; a deleted user -> no_user; an error -> unreadable', async () => {
    expect(await supabaseRevocationPorts(from({ users: { data: [{ session_revoked_after: null }], error: null, status: 200 } })).userRevokedAfter(U1)).toBeNull();
    expect(await supabaseRevocationPorts(from({ users: { data: [], error: null, status: 200 } })).userRevokedAfter(U1)).toBe('no_user');
    expect(await supabaseRevocationPorts(from({ users: { data: null, error: { message: 'x' } } })).userRevokedAfter(U1)).toBe('unreadable');
  });
});

describe('Agent G conditions on ab12e4df6', () => {
  it('G-2: a product revoke also revokes a LEGACY product-less token (it can act as either product); CONTROL: before the revoke it works', async () => {
    const t = mint({ product: undefined });
    expect((await call(t)).status).toBe(200);
    revoke({ user: U1, product: 'salesnav' });
    expect((await call(t)).status).toBe(401);
  });
  it('G-2 (port): a product-less token matches product-specific rows', async () => {
    const from = (answers: Record<string, any>) => (tb: string) => { const q: any = new Proxy({}, { get(_x, prop) { if (prop === 'then') return (res: any) => Promise.resolve(answers[tb]).then(res); return () => q; } }); return q; };
    const p = supabaseRevocationPorts(from({ extension_session_revocations: { data: [{ revoked_before: '2026-12-02T10:00:00Z', user_id: U1, product: 'salesnav' }], error: null, status: 200 } }));
    expect(await p.strongestWatermark(ORG, U1, null)).toBe(Date.parse('2026-12-02T10:00:00Z'));
  });
  it('G-8 (pure): a deleted user is the distinct verdict user_missing', async () => {
    expect(await checkExtensionSessionRevocation({ orgId: ORG, userId: U1, product: 'salesnav', issuedAtMs: 1 },
      { strongestWatermark: async () => null, userRevokedAfter: async () => 'no_user' })).toBe('user_missing');
  });
  it('G-8: a token whose user was deleted is revoked (sign-out), not 503 forever', async () => {
    store.deleted.add(U1);
    expect(await call(mint())).toMatchObject({ status: 401, body: { reason: 'SESSION_REVOKED' } });
  });
  it('G-6: a revoked session reporting an outcome is report-only WITH reason session_revoked', async () => {
    const t = mint();
    revoke({ user: U1 });
    let reason: string | undefined;
    const path = '/api/extension/action-result';
    const ts = String(Math.floor(Date.now() / 1000)); const nonce = randomBytes(16).toString('hex'); const body = '{"command_id":"c1"}';
    const sig = createHmac('sha256', t.secret).update(`POST
${path}
${ts}
${nonce}
${createHash('sha256').update(body).digest('hex')}`).digest('hex');
    const req: any = Readable.from([Buffer.from(body)]);
    Object.assign(req, { method: 'POST', url: path, query: {}, headers: { authorization: `Bearer ${t.token}`, 'content-type': 'application/json', 'x-omnivyra-timestamp': ts, 'x-omnivyra-nonce': nonce, 'x-omnivyra-signature': sig } });
    const res: any = { status: () => res, json: () => res, setHeader: () => res };
    await withExtensionRawBody(async (rq: any, rs: any) => { const a = await requireExtensionAuth(rq, rs, { membership: 'report-outcome' }); reason = a?.reportOnlyReason; })(req, res);
    expect(reason).toBe('session_revoked');
  });
  it('G-7b: a client-supplied issue time in a HEADER is ignored too', async () => {
    const t = mint();
    revoke({ user: U1 });
    const path = '/api/extension/validate'; const body = '{}';
    const ts = String(Math.floor(Date.now() / 1000)); const nonce = randomBytes(16).toString('hex');
    const sig = createHmac('sha256', t.secret).update(`POST
${path}
${ts}
${nonce}
${createHash('sha256').update(body).digest('hex')}`).digest('hex');
    const req: any = Readable.from([Buffer.from(body)]);
    const later = String(Date.now() + 3600_000);
    Object.assign(req, { method: 'POST', url: path, query: { issuedAt: later }, headers: { authorization: `Bearer ${t.token}`, 'content-type': 'application/json',
      'x-omnivyra-timestamp': ts, 'x-omnivyra-nonce': nonce, 'x-omnivyra-signature': sig, 'x-omnivyra-issued-at': later, 'x-issued-at': later, issuedat: later } });
    const out = { status: 0 };
    const res: any = { status: (c: number) => { out.status = c; return res; }, json: () => res, setHeader: () => res };
    await withExtensionRawBody(async (rq: any, rs: any) => { const a = await requireExtensionAuth(rq, rs); if (a) rs.status(200).json({}); })(req, res);
    expect(out.status).toBe(401);
  });
  it('G-7b: a client-supplied issue time (header / body) is ignored - only the SIGNED token counts', async () => {
    const t = mint();
    revoke({ user: U1 });
    const out = await call(t, '/api/extension/validate', JSON.stringify({ issuedAt: Date.now() + 3600_000, issued_at: Date.now() + 3600_000 }));
    expect(out.status).toBe(401);
  });
});
