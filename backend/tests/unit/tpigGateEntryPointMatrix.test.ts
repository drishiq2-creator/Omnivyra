/**
 * TPIG Phase B, WS-C - the ENTRY-POINT MATRIX (all ten categories).
 *
 * Behaviour is proven per category in the behavioural suites (tpigGateSocialOAuth, tpigGateTenantIntegrations,
 * tpigGateWorkers, tpigGatePublishWorker, tpigSalesNavCondition). This file is the INDEX that keeps the set complete:
 *   1. every category names the function that must call THE central gate, with its provider key / entry point, and
 *      a source pin keyed FROM THE CALL proves the gate call carries those values and comes BEFORE the operation it
 *      guards (each pin is paired with failing controls: call removed, call moved after the operation, wrong key);
 *   2. every provider key / entry point named here resolves in the repository catalogue (no invented keys);
 *   3. a scan keyed from the persistence CALL: every route that saves an OAuth/connector token or social account
 *      also calls the gate - a new callback that forgets it fails here.
 */
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import { loadAgreementCatalogue, resolveProvider } from '../../services/tpig/agreementCatalogue';

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const GATE_CALLS = ['refuseIfNoIntegrationAgreement', 'assertIntegrationAgreements', 'assertIntegrationAgreement', 'integrationUseDecision'];

/** The text of the first call to `callee(` starting at `from`, up to its balanced closing paren. */
function callText(src: string, callee: string, from = 0): { at: number; text: string } | null {
  const re = new RegExp(`\\b${callee}\\(`, 'g');
  re.lastIndex = from;
  const m = re.exec(src);
  if (!m) return null;
  let depth = 0;
  for (let i = m.index + callee.length; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) return { at: m.index, text: src.slice(m.index, i + 1) };
  }
  return null;
}

/**
 * PIN: inside `src` (from the anchor onward), a central-gate call whose argument text contains every `needs` token
 * occurs BEFORE the first `guarded` operation that follows it. Returns a reason string on failure, null on success.
 */
function pin(src: string, anchor: string, needs: readonly string[], guarded: string): string | null {
  const start = src.indexOf(anchor);
  if (start < 0) return `anchor not found: ${anchor}`;
  for (const callee of GATE_CALLS) {
    let from = start;
    for (let c = callText(src, callee, from); c; c = callText(src, callee, from)) {
      from = c.at + 1;
      if (!needs.every((n) => c.text.includes(n))) continue;
      const op = src.indexOf(guarded, c.at + c.text.length);
      if (op < 0) return `guarded operation '${guarded}' not found after the gate call`;
      const firstOp = src.indexOf(guarded, start);
      if (firstOp >= 0 && firstOp < c.at) return `'${guarded}' runs BEFORE the gate call`;
      return null;
    }
  }
  return `no central-gate call with ${needs.join(', ')} after ${anchor}`;
}

type Row = { cat: string; file: string; fn: string; needs: string[]; guarded: string; providers: string[]; entryPoints?: string[] };
const social = (p: string, file: string, guarded: string, extra: string[] = []): Row => ({
  cat: '1 social OAuth', file, fn: 'handler', needs: [`'social:${p}'`, ...extra], guarded, providers: [`social:${p}`, ...extra.filter((e) => e.startsWith("'social:")).map((e) => e.slice(1, -1))],
});
const MATRIX: Row[] = [
  // 1. social OAuth: starts (before the provider redirect) and callbacks (before the token exchange / persistence)
  { ...social('linkedin', 'pages/api/auth/linkedin.ts', 'res.redirect(oauthUrl)'), needs: ["'social:linkedin'", "'oauth:linkedin'", 'LINKEDIN_SCOPES'], entryPoints: ['oauth:linkedin'] },
  { ...social('x', 'pages/api/auth/x.ts', 'res.redirect('), needs: ["'social:x'", "'oauth:x'", 'X_SCOPES'], entryPoints: ['oauth:x'] },
  { ...social('youtube', 'pages/api/auth/youtube.ts', 'res.redirect(oauthUrl)'), needs: ["'social:youtube'", "'oauth:youtube'", 'YOUTUBE_SCOPES'], entryPoints: ['oauth:youtube'] },
  { cat: '1 social OAuth', file: 'pages/api/auth/instagram.ts', fn: 'handler', needs: ["'social:instagram'", "'oauth:instagram'", "'social:threads'", "'oauth:threads'", 'INSTAGRAM_SCOPES'], guarded: 'res.redirect(', providers: ['social:instagram', 'social:threads'], entryPoints: ['oauth:instagram', 'oauth:threads'] },
  { ...social('facebook', 'pages/api/auth/facebook/index.ts', 'res.redirect('), needs: ["'social:facebook'", "'oauth:facebook'", 'FACEBOOK_SCOPES'], entryPoints: ['oauth:facebook'] },
  { ...social('pinterest', 'pages/api/auth/pinterest/index.ts', 'res.redirect('), needs: ["'social:pinterest'", "'oauth:pinterest'", 'PINTEREST_SCOPES'], entryPoints: ['oauth:pinterest'] },
  { ...social('tiktok', 'pages/api/auth/tiktok/index.ts', 'res.redirect('), needs: ["'social:tiktok'", "'oauth:tiktok'", 'TIKTOK_SCOPES'], entryPoints: ['oauth:tiktok'] },
  ...(['linkedin', 'x', 'youtube', 'facebook', 'pinterest', 'tiktok', 'spotify'] as const).map((p) =>
    ({ ...social(p, `pages/api/auth/${p}/callback.ts`, 'getOAuthCredentialsForPlatform('), fn: 'handler (callback)', entryPoints: [`oauth:${p}`] })),
  { cat: '1 social OAuth', file: 'pages/api/auth/instagram/callback.ts', fn: 'handler (callback)', needs: ["'social:instagram'", "'social:threads'"], guarded: 'getOAuthCredentialsForPlatform(', providers: ['social:instagram', 'social:threads'] },
  { cat: '1 social OAuth (seam)', file: 'backend/auth/tokenStore.ts', fn: 'dualWriteSocialAccount', needs: ['socialProviderKey(platform)'], guarded: "ownedDbTable('social_accounts')", providers: [] },
  { cat: '1 social OAuth (seam)', file: 'backend/services/metaDerivedAccountsService.ts', fn: 'syncInstagramAndThreadsFromMeta', needs: ["'social:instagram'", "'social:threads'"], guarded: 'fetch(', providers: ['social:instagram', 'social:threads'] },
  // 2. community-ai connectors
  ...(['linkedin', 'x', 'youtube', 'reddit'] as const).map((p): Row => ({
    cat: '2 community connectors', file: `pages/api/community-ai/connectors/${p}/auth.ts`, fn: 'handler', needs: [`'community:${p}'`, `'social:${p}'`], guarded: 'res.redirect(', providers: [`community:${p}`, `social:${p}`], entryPoints: [`community:${p}`],
  })),
  { cat: '2 community connectors', file: 'pages/api/community-ai/connectors/meta/auth.ts', fn: 'handler', needs: ["'community:meta'", "'social:facebook'"], guarded: "getOAuthCredentialsForPlatform('meta')", providers: ['community:meta', 'social:facebook'], entryPoints: ['community:meta'] },
  ...(['meta', 'reddit', 'linkedin'] as const).map((p): Row => ({
    cat: '2 community connectors', file: `pages/api/community-ai/connectors/${p}/callback.ts`, fn: 'handler (callback)', needs: [`'community:${p}'`], guarded: 'getOAuthCredentialsForPlatform(', providers: [`community:${p}`],
  })),
  ...(['linkedin', 'x', 'youtube'] as const).map((p): Row => ({
    cat: '2 community connectors (shared callback)', file: `pages/api/auth/${p}/callback.ts`, fn: 'handler (community-ai flow)', needs: [`'community:${p}'`, "'community-ai'"], guarded: 'getOAuthCredentialsForPlatform(', providers: [`community:${p}`],
  })),
  // 3-5. CRM / CMS / webhook
  { cat: '3-5 CRM/CMS/webhook', file: 'backend/services/integrationService.ts', fn: 'createIntegration', needs: ['`integration:${type}`'], guarded: 'upsertConnectionCredentials(', providers: [] },
  { cat: '3-5 CRM/CMS/webhook', file: 'backend/services/integrationService.ts', fn: 'updateIntegration', needs: ['`integration:${existing.type}`'], guarded: 'upsertConnectionCredentials(', providers: [] },
  // 6. custom APIs
  { cat: '6 custom API', file: 'backend/apiHandlers/externalApis/indexMutations.ts', fn: 'handleExternalApisPost (tenant)', needs: ["'custom_api:tenant_defined'", "'external_api:tenant'"], guarded: ".from('external_api_sources')", providers: ['custom_api:tenant_defined'], entryPoints: ['external_api:tenant'] },
  { cat: '6 custom API', file: 'pages/api/external-apis/access.ts', fn: 'handler (default set)', needs: ["'custom_api:tenant_defined'", "'external_api:enable'"], guarded: ".upsert(configRows", providers: ['custom_api:tenant_defined'], entryPoints: ['external_api:enable'] },
  { cat: '6 custom API', file: 'pages/api/external-apis/access.ts', fn: 'handler (is_enabled / overrides)', needs: ["'custom_api:tenant_defined'", "'external_api:enable'"], guarded: "from('company_api_configs').upsert(", providers: ['custom_api:tenant_defined'] },
  { cat: '6 custom API', file: 'pages/api/external-apis/company-config.ts', fn: 'handler PUT', needs: ["'external_api:enable'"], guarded: '.upsert(row', providers: ['custom_api:tenant_defined'] },
  // 7. Super Admin approval
  { cat: '7 approval', file: 'pages/api/external-apis/requests/[id].ts', fn: 'handler approve', needs: ["'external_api:request_approval'", 'organizationId: tenantCompanyId'], guarded: 'saveTenantPlatformConfig({', providers: ['custom_api:tenant_defined'], entryPoints: ['external_api:request_approval'] },
  // 8. sending domains (+ data vendors)
  { cat: '8 sending domain', file: 'pages/api/sending-domains/index.ts', fn: 'handler POST', needs: ["'sending_domain:ses'", "'sending_domain:register'"], guarded: 'registerSendingDomain({', providers: ['sending_domain:ses'], entryPoints: ['sending_domain:register'] },
  { cat: '8+ data vendor', file: 'pages/api/prospect-sources/credentials.ts', fn: 'handler PUT', needs: ['`lead_source:${'], guarded: 'configureProviderCredential({', providers: [] },
  // 9. Sales Navigator (pure composer; wiring after PR #471)
  // (pinned in tpigSalesNavCondition.test.ts; listed for completeness below)
  // 10. background workers
  { cat: '10 workers', file: 'backend/queue/jobProcessors/publishProcessor.ts', fn: 'processPublishJobInner', needs: ['params.organizationId', 'socialProviderKey(scheduledPost.platform)'], guarded: 'publishToPlatform(scheduled_post_id', providers: [] },
  { cat: '10 workers', file: 'backend/jobs/analyticsIngestionJob.ts', fn: 'runDailyGrowthIngestion', needs: ['account.company_id', 'socialProviderKey(account.platform)'], guarded: 'getToken(account.id)', providers: [] },
  { cat: '10 workers', file: 'backend/jobs/analyticsIngestionJob.ts', fn: 'runPendingPostPolls', needs: ['poll.company_id', 'socialProviderKey(platform)'], guarded: 'getToken(accountId)', providers: [] },
  { cat: '10 workers', file: 'backend/services/engagementIngestionService.ts', fn: 'ingestComments', needs: ['opts.organizationId', 'socialProviderKey(post.platform)'], guarded: 'getToken(post.social_account_id)', providers: [] },
  { cat: '10 workers', file: 'backend/queue/jobProcessors/engagementPollingProcessor.ts', fn: 'processEngagementPollingJob', needs: [], guarded: '', providers: [] },
  { cat: '10 workers', file: 'backend/services/whatsappBroadcastService.ts', fn: 'processBatch', needs: ["'social:whatsapp'", 'account.company_id'], guarded: 'getValidAccessToken(broadcast.social_account_id)', providers: ['social:whatsapp'] },
];
/** Where the search for the gate call starts (a stable line of the function, never the gate call itself). */
const anchorFor = (_src: string, r: Row): string => {
  if (r.fn.includes('community-ai')) return 'const userId = sessionUser.id;';
  if (r.fn === 'handler (is_enabled / overrides)') return 'const tpigOverrides';
  if (r.fn === 'handler (default set)') return 'const existingSet';
  if (r.fn === 'handler approve') return "if (resolvedAction === 'approve'";
  if (r.fn === 'handleExternalApisPost (tenant)') return 'const resolvedApiKeyEnv';
  if (r.fn.startsWith('handler')) return 'async function handler(';
  return `function ${r.fn}(`;
};

describe('the ten categories are all present in the matrix', () => {
  it('categories 1-8 and 10 have pinned rows; 9 is covered by tpigSalesNavCondition', () => {
    const cats = new Set(MATRIX.map((r) => r.cat.split(' ')[0]));
    for (const c of ['1', '2', '3-5', '6', '7', '8', '8+', '10']) expect(cats.has(c)).toBe(true);
    expect(read('backend/services/tpig/salesNavTpigCondition.ts')).toContain('export function composeSalesNavWithTpig(');
  });

  it('every provider key and entry point named in the matrix exists in the repository catalogue', () => {
    const cat = loadAgreementCatalogue();
    for (const r of MATRIX) {
      for (const p of r.providers) expect([r.file, p, resolveProvider(cat, p)?.key]).toEqual([r.file, p, p]);
      for (const e of r.entryPoints ?? []) expect(cat.providers.some((p) => p.entryPoints.includes(e))).toBe(true);
    }
  });
});

describe.each(MATRIX.filter((r) => r.guarded))('$cat | $file : $fn', (r) => {
  const src = read(r.file);
  it('calls the central gate with its provider/entry point BEFORE the guarded operation', () => {
    expect(pin(src, anchorFor(src, r), r.needs, r.guarded)).toBeNull();
  });
  it('failing controls: the pin detects a removed call, a call moved after the operation, and a wrong key', () => {
    const a = anchorFor(src, r);
    const start = src.indexOf(a);
    expect(start).toBeGreaterThanOrEqual(0);
    // removed: every central-gate call after the anchor renamed away
    const removed = src.slice(0, start) + src.slice(start).replace(/\b(refuseIfNoIntegrationAgreement|assertIntegrationAgreements?|integrationUseDecision)\(/g, 'noGate(');
    expect(pin(removed, a, r.needs, r.guarded)).toMatch(/no central-gate call/);
    // wrong key: the first needed token replaced
    expect(pin(src.split(r.needs[0]).join('WRONG_TOKEN'), a, r.needs, r.guarded)).toMatch(/no central-gate call/);
    // moved: the guarded operation inserted right after the anchor (i.e. before the gate)
    const moved = src.slice(0, start + a.length) + `\n${r.guarded}\n` + src.slice(start + a.length);
    expect(pin(moved, a, r.needs, r.guarded)).toMatch(/BEFORE the gate call/);
  });
});

describe('engagement polling passes the server-resolved org into the gated ingestComments', () => {
  it('pin + control', () => {
    const src = read('backend/queue/jobProcessors/engagementPollingProcessor.ts');
    const re = /ingestComments\(postId, \{ refreshBudget, organizationId: orgId \}\)/;
    expect(src).toMatch(re);
    expect(src.replace('organizationId: orgId', '')).not.toMatch(re);
  });
});

// ── scan keyed from the persistence call ────────────────────────────────────────────────────────────────────────
const PERSIST = /\b(setToken|dualWriteSocialAccount|saveToken|saveCommunityAiToken)\(/;
/** Token REFRESH / re-encryption paths: they renew access the company already has and must never be blocked. */
const REFRESH_ALLOWLIST = new Set([
  'backend/auth/tokenStore.ts', // the seam itself (dualWriteSocialAccount is gated inside; setToken is shared with refresh)
  'backend/auth/metaAuthService.ts', 'backend/auth/tokenRefreshCore.ts', 'backend/auth/tokenRefreshFlows.ts',
]);
function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(join(ROOT, dir))) {
    const p = `${dir}/${n}`;
    if (n === 'node_modules' || n === 'tests') continue;
    if (statSync(join(ROOT, p)).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(n)) out.push(p);
  }
  return out;
}
const hasGate = (src: string) => /\b(refuseIfNoIntegrationAgreement|assertIntegrationAgreements?)\(/.test(src);
const ungated = (files: Array<[string, string]>) => files.filter(([f, s]) => PERSIST.test(s) && !REFRESH_ALLOWLIST.has(f) && !hasGate(s)).map(([f]) => f);

describe('every token / social-account persistence caller is gated (keyed from the call)', () => {
  const files = [...walk('pages/api'), ...walk('backend')].map((f) => [relative(ROOT, join(ROOT, f)).replace(/\\/g, '/'), read(f)] as [string, string]);
  it('finds the persistence callers (the scan is not vacuous)', () => {
    expect(files.filter(([, s]) => PERSIST.test(s)).length).toBeGreaterThanOrEqual(12);
  });
  it('no ungated caller', () => {
    expect(ungated(files)).toEqual([]);
  });
  it('failing control: a synthetic callback that saves a token without the gate is reported', () => {
    expect(ungated([['pages/api/auth/newprovider/callback.ts', "await setToken(accountId, tokenObj);"]])).toEqual(['pages/api/auth/newprovider/callback.ts']);
    expect(ungated([['pages/api/auth/newprovider/callback.ts', "if (await refuseIfNoIntegrationAgreement(res, {})) return;\nawait setToken(a, t);"]])).toEqual([]);
  });
});
