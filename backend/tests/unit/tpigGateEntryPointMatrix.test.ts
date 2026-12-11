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
import { callSitesOf, gateCallsIn, scanSeamCalls, SEAMS } from '../helpers/tpigSeamScan';

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const GATE_CALLS = [
  'refuseIfNoIntegrationAgreement', 'redirectIfNoIntegrationAgreement', 'assertIntegrationAgreements',
  'assertIntegrationAgreement', 'integrationUseDecision', 'integrationUseDecisionFor',
];
/** Every central-gate adapter call (used by the controls and the scans). */
const ANY_GATE_CALL = /\b(refuseIfNoIntegrationAgreement|redirectIfNoIntegrationAgreement|assertIntegrationAgreements?|integrationUseDecision(For)?)\(/;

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
  // Threads' own OAuth (TH-01): start (before the provider redirect), callback (before the app credentials / token
  // exchange) and the persistence seam (before any social_accounts read or write; it saves via setToken).
  { ...social('threads', 'pages/api/auth/threads.ts', 'res.redirect('), needs: ["'social:threads'", "'oauth:threads'", 'THREADS_OAUTH_SCOPES'], entryPoints: ['oauth:threads'] },
  { ...social('threads', 'pages/api/auth/threads/callback.ts', 'resolveThreadsAppCredentials('), fn: 'handler (callback)', needs: ["'social:threads'", "'oauth:threads'", 'organizationId: companyId ?? undefined'], entryPoints: ['oauth:threads'] },
  { cat: '1 social OAuth (seam)', file: 'backend/services/threadsOAuthService.ts', fn: 'persistThreadsConnection', needs: ["'social:threads'", "'oauth:threads'", 'organizationId: companyId', 'requestedScopes: c.grantedScopes'], guarded: ".from('social_accounts')", providers: ['social:threads'], entryPoints: ['oauth:threads'] },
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
  { cat: '10 workers', file: 'backend/services/engagementIngestionService.ts', fn: 'ingestComments', needs: ['socialProviderKey(post.platform)', 'resolvePublishingOrganization({ socialAccountId: post.social_account_id'], guarded: 'getToken(post.social_account_id)', providers: [] },
  // ── review follow-up (B-1 a/c/d) ──
  { cat: '10 workers', file: 'backend/services/publishNowService.ts', fn: 'publishNow', needs: ['socialProviderKey(scheduledPost.platform)', 'resolvePublishingOrganization('], guarded: 'publishThread({', providers: [] },
  { cat: '1b analytics OAuth', file: 'pages/api/analytics/connect/google.ts', fn: 'handler', needs: ['`analytics:${capability}`', '`oauth:${capability}`'], guarded: 'await connector(', providers: ['analytics:google_analytics', 'analytics:google_search_console'], entryPoints: ['oauth:google_analytics', 'oauth:google_search_console'] },
  { cat: '1b analytics OAuth', file: 'pages/api/analytics/connect/google/callback.ts', fn: 'handler', needs: ['`analytics:${tpigCapability}`', 'decodedState.companyId'], guarded: 'handleGoogleOAuthCallback({', providers: [] },
  { cat: '4b WordPress plugin', file: 'pages/api/wordpress-plugin/register.ts', fn: 'handler', needs: ["'cms:wordpress_plugin'", "'wordpress_plugin:connect'"], guarded: 'registerWordPressPlugin({', providers: ['cms:wordpress_plugin'], entryPoints: ['wordpress_plugin:connect'] },
  { cat: '4b WordPress plugin', file: 'pages/api/wordpress-plugin/setup-session.ts', fn: 'handler', needs: ["'cms:wordpress_plugin'"], guarded: 'createWordPressSetupSession({', providers: ['cms:wordpress_plugin'] },
  { cat: '4b WordPress plugin', file: 'backend/services/wordpressPluginSetupService.ts', fn: 'consumeWordPressSetupSession', needs: ["'cms:wordpress_plugin'", '(session as any).company_id'], guarded: 'createWebsite({', providers: ['cms:wordpress_plugin'] },
  { cat: '4b WordPress plugin', file: 'backend/services/wordpressPluginService.ts', fn: 'exchangeWordPressPluginToken', needs: ["'cms:wordpress_plugin'", '(data as any).company_id'], guarded: "ownedDbTable('wordpress_plugin_registrations')\n    .update", providers: ['cms:wordpress_plugin'] },
  { cat: '4b WordPress plugin', file: 'backend/services/wordpressPluginService.ts', fn: 'syncWordPressPluginEvent', needs: ["'cms:wordpress_plugin'", 'auth.companyId'], guarded: "ownedDbTable('wordpress_plugin_events')", providers: ['cms:wordpress_plugin'] },
  { cat: '5b use: lead webhook', file: 'backend/services/intelligence/outboundCrmSyncService.ts', fn: 'syncToCrm', needs: ["'integration:lead_webhook'"], guarded: 'resolveWebhookDestination(companyId)', providers: ['webhook:lead_webhook'], entryPoints: ['integration:lead_webhook'] },
  { cat: '5b use: lead webhook', file: 'backend/services/integrationService.ts', fn: 'sendLead', needs: ["'integration:lead_webhook'"], guarded: "getActiveIntegration(companyId, 'lead_webhook')", providers: [] },
  { cat: '4c use: CMS publishing', file: 'backend/services/integrationService.ts', fn: 'publishBlog', needs: ['`integration:${type}`'], guarded: 'adapter.publishPost(', providers: [] },
  { cat: '4c use: CMS publishing', file: 'backend/services/publishingJobService.ts', fn: 'executeClaimedPublishingJob', needs: ['job.company_id', '`integration:${job.provider}`'], guarded: 'getCmsAdapter(job.provider)', providers: [] },
  { cat: '4c use: CMS publishing', file: 'backend/services/intelligence/cmsReconciliationService.ts', fn: 'buildCmsReconciliationReport', needs: ['`integration:${cmsProvider}`'], guarded: 'getCmsAdapter(cmsProvider)', providers: [] },
  { cat: '6b use: custom API', file: 'backend/services/externalApi/execution.ts', fn: 'executeWithAccountLoop', needs: ['input.source.company_id', "'custom_api:tenant_defined'"], guarded: 'fetchWithRetry(', providers: ['custom_api:tenant_defined'] },
  { cat: '8b use: data vendor', file: 'backend/services/enrichment/providers/credentials.ts', fn: 'makeTenantCredentialPort', needs: ['`lead_source:${'], guarded: 'const state = await resolveCredentialState(input);', providers: [] },
  { cat: '2b use: community connectors', file: 'backend/services/platformTokenService.ts', fn: 'getToken', needs: ['communityProviderKey(normalized)', 'organization_id'], guarded: 'resolveSocialAccountIdForOrg(organization_id', providers: [] },
  { cat: '10 workers', file: 'backend/services/providerReconciliation/reconcileRow.ts', fn: 'reconcileRow', needs: ['socialProviderKey(row.platform)', 'row.social_account_id'], guarded: 'verifyPublishedPost({', providers: [] },
  { cat: '10 workers', file: 'pages/api/accounts/[platform]/test.ts', fn: 'handler', needs: ['account.company_id'], guarded: 'getToken(account.id)', providers: [] },
  { cat: '10 workers', file: 'backend/services/whatsappBroadcastService.ts', fn: 'processBatch', needs: ["'social:whatsapp'", 'account.company_id'], guarded: 'getValidAccessToken(broadcast.social_account_id)', providers: ['social:whatsapp'] },
];
/** Where the search for the gate call starts (a stable line of the function, never the gate call itself). */
const anchorFor = (_src: string, r: Row): string => {
  if (r.fn.includes('community-ai')) return 'const userId = sessionUser.id;';
  if (r.fn === 'handler (is_enabled / overrides)') return 'const tpigOverrides';
  if (r.fn === 'handler (default set)') return 'const existingSet';
  if (r.fn === 'handler approve') return "if (resolvedAction === 'approve'";
  if (r.fn === 'handleExternalApisPost (tenant)') return 'const resolvedApiKeyEnv';
  if (r.fn === 'getToken') return 'export const getToken = async (';
  if (r.fn === 'makeTenantCredentialPort') return 'async resolveCredential(input)';
  if (r.fn === 'executeWithAccountLoop') return 'export async function executeWithAccountLoop(';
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
    const removed = src.slice(0, start) + src.slice(start).replace(new RegExp(ANY_GATE_CALL.source, 'g'), 'noGate(');
    expect(pin(removed, a, r.needs, r.guarded)).toMatch(/no central-gate call/);
    // wrong key: the first needed token replaced
    expect(pin(src.split(r.needs[0]).join('WRONG_TOKEN'), a, r.needs, r.guarded)).toMatch(/no central-gate call/);
    // moved: the guarded operation inserted right after the anchor (i.e. before the gate)
    const moved = src.slice(0, start + a.length) + `\n${r.guarded}\n` + src.slice(start + a.length);
    expect(pin(moved, a, r.needs, r.guarded)).toMatch(/BEFORE the gate call/);
  });
});

describe('publishNow: the gate runs on BOTH paths before any claim or provider call', () => {
  const src = read('backend/services/publishNowService.ts');
  const body = src.slice(src.indexOf('export async function publishNow('));
  const order = (b: string) => ({
    thread: [b.indexOf('await tpigRefusal()'), b.indexOf('publishThread({')],
    single: [b.lastIndexOf('await tpigRefusal()'), b.indexOf('claimScheduledPostForPublish(')],
  });
  it('pin: refusal checked before publishThread and before the post-level claim', () => {
    const o = order(body);
    expect(o.thread[0]).toBeGreaterThan(0);
    expect(o.thread[0]).toBeLessThan(o.thread[1]);
    expect(o.single[0]).toBeGreaterThan(o.thread[1]);
    expect(o.single[0]).toBeLessThan(o.single[1]);
  });
  it('failing control: removing the single-row check is detected', () => {
    const i = body.lastIndexOf('await tpigRefusal()');
    const mutated = body.slice(0, i) + 'await noGate()' + body.slice(i + 'await tpigRefusal()'.length);
    const o = order(mutated);
    expect(o.single[0] > o.thread[1] && o.single[0] < o.single[1]).toBe(false);
  });
});

describe('ingestComments is gated for EVERY caller (no caller-supplied company)', () => {
  it('pin + control', () => {
    const src = read('backend/services/engagementIngestionService.ts');
    const fn = src.slice(src.indexOf('export async function ingestComments('));
    const gate = callText(fn, 'integrationUseDecisionFor');
    expect(gate).not.toBeNull();
    expect(gate!.text).not.toMatch(/opts\./);
    expect(fn.slice(0, gate!.at)).not.toMatch(/if \(opts\./);
    const mutated = fn.replace('const tpigUse = await integrationUseDecisionFor(', 'if (opts.organizationId) await integrationUseDecisionFor(');
    expect(mutated.slice(0, callText(mutated, 'integrationUseDecisionFor')!.at)).toMatch(/if \(opts\./);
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
const hasGate = (src: string) => ANY_GATE_CALL.test(src);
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

// ── B-1 e / N-4: PER-CALL scan of the provider-USE seams ────────────────────────────────────────────────────────
// Every call of publishToPlatform / publishThread / resumeThreadPublish / getToken / getCmsAdapter / getValidAccessToken
// (aliases included) must be preceded by a central-gate call INSIDE ITS OWN enclosing function, or that function must
// be allow-listed here with its reason. A gate elsewhere in the same file exempts nothing.
const USE_ALLOWLIST: Record<string, string> = {
  'backend/auth/tokenRefreshFlows.ts::refreshExpiringSocialAccountsForCompany>anon@560': 'token REFRESH - renewing access must always work',
  'backend/auth/metaAuthService.ts::getSocialAccountAuthContext': 'Meta token read/refresh behind getValidAccessToken; every getValidAccessToken caller is gated (scanned)',
  'backend/services/tenantCredentialDisconnect.ts::disconnectSocialAccounts': 'DISCONNECT - removing access must always work',
  'backend/adapters/platformAdapter.ts::publishToPlatform': 'the publish adapter itself; every publishToPlatform caller is gated or internal-only (scanned)',
  'backend/services/socialPlatformPublisher.ts::publishScheduledPost': 'deprecated module with no importer (asserted below)',
  'backend/services/integrationHealthService.ts::runIntegrationHealthCheck': 'credential-validity diagnostic (health check), same class as token refresh: verifies access, moves no tenant content',
  'backend/services/integrations/healthProbeService.ts::runHealthProbeSweep>anon@143': 'credential-validity probe (same class as token refresh)',
  'pages/api/social-accounts/verify-config.ts::handler': 'credential-validity diagnostic for the connect screen',
  'pages/api/super-admin/linkedin-media-smoke-test.ts::handler': 'platform-operator smoke test (Super Admin), not tenant use',
  'pages/api/super-admin/threads/[threadId]/resume.ts::handler': 'resumeThreadPublish gates the TENANT agreement itself (company from the thread account) - pinned in the matrix and tested',
  'backend/services/communityAiActionExecutorContracts.ts::resolveExecutionMode': 'community token via platformTokenService.getToken, which is gated (scanned: its getTokenFromStore call is gated)',
  'backend/services/communityAiActionExecutorContracts.ts::runApiExecution': 'community token via platformTokenService.getToken, which is gated',
  'backend/services/communityAiScheduler.ts::runCommunityAiScheduler': 'community token via platformTokenService.getToken, which is gated',
  'backend/services/connectors/redditListeningConnector.ts::fetchOAuthToken': 'community token via platformTokenService.getToken, which is gated',
  'backend/services/providerReconciliation/providers/facebookReconciliation.ts::lookup': 'provider lookup reached only via reconcileRow, which is gated',
  'backend/services/providerReconciliation/providers/instagramReconciliation.ts::lookup': 'provider lookup reached only via reconcileRow, which is gated',
  'backend/services/providerReconciliation/providers/linkedinReconciliation.ts::lookup': 'provider lookup reached only via reconcileRow, which is gated',
  'backend/services/providerReconciliation/providers/twitterReconciliation.ts::lookup': 'provider lookup reached only via reconcileRow, which is gated',
  // internal helpers: allowed ONLY because their single caller is gated (asserted by INTERNAL_ONLY below)
  'backend/services/integrationService.ts::testConnection': 'internal helper of validateIntegration (gated) - single caller asserted',
  'backend/services/publishNowService.ts::runSingleRowPublish': 'internal helper of publishNow (gated before the claim) - single caller asserted',
  'backend/services/threadRuntime/threadPublishOrchestrator.ts::publishOneNode': 'internal helper of publishThread, whose callers are gated - single caller asserted',
};
/** helper -> the ONLY function allowed to call it (and that function must itself be gated or a gated seam). */
const INTERNAL_ONLY: Array<[string, string, string]> = [
  ['backend/services/integrationService.ts', 'testConnection', 'validateIntegration'],
  ['backend/services/publishNowService.ts', 'runSingleRowPublish', 'publishNow'],
  ['backend/services/threadRuntime/threadPublishOrchestrator.ts', 'publishOneNode', 'publishThread'],
];

const ungatedCalls = (files: Array<[string, string]>) =>
  files.flatMap(([f, src]) => scanSeamCalls(f, src))
    .filter((c) => !c.gated && !(`${c.file}::${c.fn}` in USE_ALLOWLIST))
    .map((c) => `${c.file}::${c.fn} ${c.seam} L${c.line}`);

describe('N-4: every provider-use seam CALL is gated in its own function, or its function is allow-listed', () => {
  const files = [...walk('pages/api'), ...walk('backend'), ...walk('lib')]
    .filter((f) => !f.endsWith('.d.ts'))
    .map((f) => [relative(ROOT, join(ROOT, f)).replace(/\\/g, '/'), read(f)] as [string, string]);
  const all = files.flatMap(([f, src]) => scanSeamCalls(f, src));
  it('the scan is not vacuous', () => {
    expect(all.length).toBeGreaterThanOrEqual(25);
    expect(all.filter((c) => c.gated).length).toBeGreaterThanOrEqual(8);
  });
  it('no ungated, un-allow-listed seam call', () => {
    expect(ungatedCalls(files)).toEqual([]);
  });
  it('every allow-list entry is still a real, ungated seam call site (no stale exemptions)', () => {
    const ungated = new Set(all.filter((c) => !c.gated).map((c) => `${c.file}::${c.fn}`));
    for (const k of Object.keys(USE_ALLOWLIST)) expect([k, ungated.has(k)]).toEqual([k, true]);
  });
  it.each(INTERNAL_ONLY)('%s: %s is called ONLY from %s, which is itself gated (or a scanned seam)', (file, helper, caller) => {
    expect(callSitesOf(file, read(file), helper)).toEqual([caller]);
    expect(gateCallsIn(file, read(file), caller) > 0 || SEAMS.includes(caller)).toBe(true);
  });
  it('the deprecated socialPlatformPublisher has no importer', () => {
    expect(files.filter(([f, s2]) => f !== 'backend/services/socialPlatformPublisher.ts' && /socialPlatformPublisher['"]/.test(s2)).map(([f]) => f)).toEqual([]);
  });
  it('failing controls: a SECOND, ungated seam call in an otherwise-gated file is caught; aliases and comments handled', () => {
    const gatedThenUngated = [
      "import { integrationUseDecision } from './tpig/integrationGate';",
      "import { getToken as readTok } from '../auth/tokenStore';",
      'export async function a(o: string) { const u = await integrationUseDecision({ organizationId: o }); if (u.use) await readTok(o); }',
      'export async function b(o: string) { await readTok(o); }',
      '// getToken( in a comment is not a call',
      "const label = 'getToken(';",
    ].join('\n');
    expect(ungatedCalls([['backend/services/newPoller.ts', gatedThenUngated]])).toEqual(['backend/services/newPoller.ts::b getToken L4']);
    // a gate AFTER the seam call does not count
    expect(ungatedCalls([['backend/services/late.ts', "export async function c(o: string) { await getToken(o); await integrationUseDecision({ organizationId: o }); }"]]))
      .toEqual(['backend/services/late.ts::c getToken L1']);
    // the real integrationService: removing validateIntegration's gate makes its internal helper's caller ungated
    const svc = read('backend/services/integrationService.ts');
    expect(gateCallsIn('i.ts', svc, 'validateIntegration')).toBeGreaterThan(0);
    const vi = svc.indexOf('export async function validateIntegration(');
    const gi = svc.indexOf('await integrationUseDecision(', vi);
    const mutated = svc.slice(0, gi) + 'await noGate(' + svc.slice(gi + 'await integrationUseDecision('.length);
    expect(mutated).not.toBe(svc);
    expect(gateCallsIn('i.ts', mutated, 'validateIntegration')).toBe(0);
  });
});
