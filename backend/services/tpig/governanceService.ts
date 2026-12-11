/**
 * TPIG central governance service (owner directive 2026-11-27, Phase B). THE one place that decides whether a
 * company's legal acceptance covers an integration. Every entry point consumes decideIntegrationAgreement /
 * assertIntegrationAgreement; no caller writes its own acceptance rule.
 *
 * SEPARATION (directive §2): this answers ONLY "is the provider agreement accepted, current and in scope?". It never
 * grants access and never replaces Super Admin approval, OAuth permission, credentials, security approval, technical
 * readiness, feature flags or a legal activation switch (e.g. SALESNAV_<T>_LEGAL_CLEARED) - those stay separate,
 * independent conditions at each entry point. `allowed: true` here is necessary, never sufficient.
 *
 * FAIL CLOSED (directive §6): tenant or provider unresolved, agreement missing or draft, ledger unreadable, no
 * acceptance, withdrawn, superseded (material new version), wording changed under the same version, scope outside
 * the accepted scopes -> allowed:false. The ONLY allowed states are 'current', 'current_immaterial_update' and
 * 'transition_grace' (D-4 mechanism, inactive until the owner sets a duration).
 */
import {
  type AgreementCatalogue, type AgreementVersion, type ProviderCategory, type ProviderEntry, agreementKeyFor, declared, getAgreementCatalogue, isUmbrellaKey,
  PROVIDER_CATEGORIES, resolveAgreement, resolveProvider, resolveProviderForEntryPoint, tpigProviderPlatform, TPIG_GENERAL_PLATFORM,
} from './agreementCatalogue';
import {
  LEDGER_UNREADABLE, type LedgerUnreadable, readCurrentPairRows, readTpigRows, TPIG_GENERAL_CAPABILITY, TPIG_PROVIDER_CAPABILITY,
  TPIG_ROW_WINDOW, type TpigCapability, type TpigLedgerRow,
} from './integrationAgreementLedger';
import { transitionGrace, type TransitionContext } from './transitionPolicy';

export type TpigState =
  | 'current' | 'current_immaterial_update' | 'transition_grace'
  | 'tenant_unresolved' | 'provider_unresolved' | 'agreement_unavailable' | 'draft_agreement'
  | 'unreadable' | 'required' | 'withdrawn' | 'superseded' | 'text_changed' | 'scope_not_accepted';

const ALLOWED_STATES: ReadonlySet<TpigState> = new Set(['current', 'current_immaterial_update', 'transition_grace']);

export interface TpigDecision {
  allowed: boolean;
  state: TpigState;
  providerKey: string | null;
  agreementId: string | null;
  agreementVersion: string | null;
  acceptedVersion: string | null;
  consentRecordId: string | null;
  acceptedAt: string | null;
  graceEndsAt: string | null;
  /** Requested scopes the acceptance does not cover (material change). */
  missingScopes: readonly string[];
  /**
   * P1b C2: WHY a decision is 'unreadable' - 'catalogue' (the agreement catalogue could not be loaded: a broken deploy,
   * logged at ERROR), 'ledger' (the acceptance ledger read failed) or 'internal' (anything else inside decide). The
   * state stays 'unreadable' (503 INTEGRATION_AGREEMENT_UNREADABLE, never "accept"); this only tells them apart.
   */
  unreadableSource?: 'catalogue' | 'ledger' | 'internal';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const meta = (r: TpigLedgerRow): Record<string, unknown> =>
  (r.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata) ? r.metadata : {}) as Record<string, unknown>;
const scopesOf = (r: TpigLedgerRow): string[] =>
  Array.isArray(r.scope_snapshot) ? (r.scope_snapshot as unknown[]).filter((s): s is string => typeof s === 'string') : [];

function decision(state: TpigState, base: Partial<TpigDecision> = {}): TpigDecision {
  return {
    allowed: ALLOWED_STATES.has(state), state,
    providerKey: null, agreementId: null, agreementVersion: null, acceptedVersion: null, consentRecordId: null,
    acceptedAt: null, graceEndsAt: null, missingScopes: [], ...base,
  };
}

/**
 * THE "current acceptance" rule (owner option (i), 2026-12-08) - the ONE place it is written; decideFromRows, the
 * acceptance pre-check (acceptanceService) and the history view all use it. An acceptance is current when ANY LIVE row
 * (revoked_at null) is an approved acceptance of THIS agreement whose (consent_version, metadata.text_sha256) equals the
 * catalogue's CURRENT (version, textSha256) - the same key as the database index uq_consent_tpig_live_version
 * (20270316000100), not only the newest row. A withdrawn row never matches. Rows newest first: the newest match wins.
 */
export function findCurrentAcceptance(
  agreement: Pick<AgreementVersion, 'agreementId' | 'version' | 'textSha256'>, rows: readonly TpigLedgerRow[],
): TpigLedgerRow | null {
  for (const r of rows) {
    if (!r || r.revoked_at) continue;
    const m = meta(r);
    if (r.consent_version === agreement.version && m.text_sha256 === agreement.textSha256
        && m.agreement_status === 'approved' && m.agreement_id === agreement.agreementId) return r;
  }
  return null;
}

/**
 * The rows a decision (or the acceptance pre-check) is made from: the newest-row window, plus - ONLY when the window
 * is full (TPIG_ROW_WINDOW rows, so it may not hold every row) and holds no current acceptance - the bounded read of
 * exactly the current (version, text) pair, appended after the window (older than every window row, so the newest-row
 * states are unchanged). Either read unreadable -> LEDGER_UNREADABLE (fail closed; never "not current").
 */
export async function readRowsForDecision(
  organizationId: string, capability: TpigCapability, platform: string,
  agreement: Pick<AgreementVersion, 'agreementId' | 'version' | 'textSha256'>,
  deps: { read?: typeof readTpigRows; readPair?: typeof readCurrentPairRows } = {},
): Promise<TpigLedgerRow[] | LedgerUnreadable> {
  const rows = await (deps.read ?? readTpigRows)(organizationId, capability, platform);
  if (rows === LEDGER_UNREADABLE || !Array.isArray(rows)) return LEDGER_UNREADABLE;
  if (rows.length < TPIG_ROW_WINDOW || findCurrentAcceptance(agreement, rows)) return rows;
  const pair = await (deps.readPair ?? readCurrentPairRows)(organizationId, capability, platform, agreement.version, agreement.textSha256);
  if (pair === LEDGER_UNREADABLE || !Array.isArray(pair)) return LEDGER_UNREADABLE;
  const seen = new Set(rows.map((r) => r?.id));
  return [...rows, ...pair.filter((r) => r && !seen.has(r.id))];
}

/**
 * PURE: the decision for one agreement given the ledger rows (newest first, withdrawn included).
 * `requestedScopes` = the scopes/functionality the entry point is about to establish (empty = the agreement's own).
 */
export function decideFromRows(input: {
  agreement: AgreementVersion | null;
  providerKey: string | null;
  rows: readonly TpigLedgerRow[] | LedgerUnreadable;
  requestedScopes?: readonly string[];
  transition?: TransitionContext | null;
  now: Date;
}): TpigDecision {
  const a = input.agreement;
  const base: Partial<TpigDecision> = { providerKey: input.providerKey, agreementId: a?.agreementId ?? null, agreementVersion: a?.version ?? null };
  if (!a) return decision('agreement_unavailable', base);
  // round 32: a placeholder text is never a valid instrument, whatever its declared status
  if (a.status !== 'approved' || a.placeholder === true) return decision('draft_agreement', base);
  if (input.rows === LEDGER_UNREADABLE || !Array.isArray(input.rows)) return decision('unreadable', { ...base, unreadableSource: 'ledger' });

  const grace = () => {
    const g = input.transition ? transitionGrace(input.transition, input.now) : null;
    return g ? decision('transition_grace', { ...base, graceEndsAt: g.endsAt }) : null;
  };

  // Option (i): a live acceptance of the CURRENT (version, text) is current, whichever row is newest.
  const live = findCurrentAcceptance(a, input.rows);
  if (live) {
    const liveAccepted = { ...base, acceptedVersion: live.consent_version, consentRecordId: live.id, acceptedAt: live.granted_at };
    const haveLive = new Set(scopesOf(live));
    const missingLive = (input.requestedScopes ?? []).filter((s) => !haveLive.has(s));
    if (missingLive.length > 0) return decision('scope_not_accepted', { ...liveAccepted, missingScopes: missingLive });
    return decision('current', liveAccepted);
  }

  // No live row matches the current pair: every other state (withdrawn / required / superseded /
  // current_immaterial_update / text_changed / transition grace / scope) is decided from the NEWEST row exactly as
  // before option (i).
  const newest = input.rows[0];
  if (!newest) return grace() ?? decision('required', base);
  const accepted = { ...base, acceptedVersion: newest.consent_version, consentRecordId: newest.id, acceptedAt: newest.granted_at };
  if (newest.revoked_at) return decision('withdrawn', accepted);

  const m = meta(newest);
  // Only an acceptance of an APPROVED text counts (a recorded draft acceptance, should one ever exist, never does).
  if (m.agreement_status !== 'approved' || m.agreement_id !== a.agreementId) return decision('required', accepted);

  let state: TpigState;
  if (newest.consent_version === a.version) {
    // Same version, live, approved, this agreement: had the text matched, findCurrentAcceptance would have returned it.
    state = 'text_changed';
  } else {
    // A NEWER version than the one accepted: material -> renewed acceptance (grace only if the owner configured
    // one and the provider allows it); immaterial -> the earlier acceptance stays current.
    state = a.material ? 'superseded' : 'current_immaterial_update';
  }
  if (state === 'superseded') {
    const g = grace();
    if (g) return { ...g, acceptedVersion: accepted.acceptedVersion, consentRecordId: accepted.consentRecordId, acceptedAt: accepted.acceptedAt };
    return decision('superseded', accepted);
  }
  if (state === 'text_changed') return decision('text_changed', accepted);

  const have = new Set(scopesOf(newest));
  const missing = (input.requestedScopes ?? []).filter((s) => !have.has(s));
  if (missing.length > 0) return decision('scope_not_accepted', { ...accepted, missingScopes: missing });
  return decision(state, accepted);
}

export interface DecideRequest {
  organizationId: unknown;
  /** Either the provider key or the entry point id (resolved through the catalogue; ambiguity fails closed). */
  providerKey?: string;
  entryPoint?: string;
  requestedScopes?: readonly string[];
  transition?: TransitionContext | null;
}

export interface GovernanceDeps {
  catalogue?: AgreementCatalogue;
  read?: typeof readTpigRows;
  /** The bounded current-pair read (default readCurrentPairRows). Tests only. */
  readPair?: typeof readCurrentPairRows;
  now?: () => Date;
}

function resolveRequestProvider(c: AgreementCatalogue, req: DecideRequest): ProviderEntry | null {
  if (req.providerKey && req.entryPoint) {
    const p = resolveProvider(c, req.providerKey);
    return p && p.entryPoints.includes(req.entryPoint) ? p : null;
  }
  if (req.providerKey) return resolveProvider(c, req.providerKey);
  if (req.entryPoint) return resolveProviderForEntryPoint(c, req.entryPoint);
  return null;
}

/**
 * P1b C2: the catalogue read, narrowed so ONLY its failure is labelled 'catalogue'. A committed catalogue that cannot
 * load is a broken deploy, not a missing acceptance: it is logged at ERROR (inside its own try - logging never decides)
 * and answered with the existing 'unreadable' state, never a prompt to accept.
 */
function readCatalogueForDecision(deps: GovernanceDeps, where: string): AgreementCatalogue | null {
  try {
    return deps.catalogue ?? getAgreementCatalogue();
  } catch (e) {
    try {
      console.error('[tpig] catalogue unreadable', JSON.stringify({ where, unreadableSource: 'catalogue', error: e instanceof Error ? e.message : String(e) }));
    } catch { /* logging never decides */ }
    return null;
  }
}

/** THE decision for a provider integration. Never throws: every failure is a closed state. */
export async function decideIntegrationAgreement(req: DecideRequest, deps: GovernanceDeps = {}): Promise<TpigDecision> {
  try {
    if (typeof req.organizationId !== 'string' || !UUID.test(req.organizationId)) return decision('tenant_unresolved');
    const c = readCatalogueForDecision(deps, 'decideIntegrationAgreement');
    if (!c) return decision('unreadable', { providerKey: req.providerKey ?? null, unreadableSource: 'catalogue' });
    const p = resolveRequestProvider(c, req);
    if (!p) return decision('provider_unresolved', { providerKey: req.providerKey ?? null });
    // G S3: an umbrella key ('social:all') is an agreement handle, never a platform - a bogus platform 'all'
    // (socialProviderKey('all') = 'social:all') must not be covered by the umbrella. No wildcard.
    if (isUmbrellaKey(c, p.key)) return decision('provider_unresolved', { providerKey: p.key });
    const a = resolveAgreement(c, p.agreementId);
    // P1b: a provider in an umbrella category (social, incl. community connectors) is decided under the umbrella key -
    // ONE acceptance ('tpig:social:all') answers every provider of the category; other categories use their own key.
    const agreementKey = agreementKeyFor(c, p);
    if (!a || a.kind !== 'provider' || a.providerKey !== agreementKey) {
      return decision('agreement_unavailable', { providerKey: p.key, agreementId: p.agreementId });
    }
    if (a.status !== 'approved') return decideFromRows({ agreement: a, providerKey: p.key, rows: [], now: new Date(0) });
    const rows = await readRowsForDecision(req.organizationId, TPIG_PROVIDER_CAPABILITY, tpigProviderPlatform(agreementKey), a, deps);
    const transition = req.transition && !p.immediateSuspension ? { ...req.transition, policy: req.transition.policy ?? c.transition } : null;
    return decideFromRows({
      agreement: a, providerKey: p.key, rows, requestedScopes: req.requestedScopes, transition,
      now: (deps.now ?? (() => new Date()))(),
    });
  } catch {
    // Anything AFTER the catalogue loaded (provider resolution, the ledger reader throwing, the decision itself).
    return decision('unreadable', { providerKey: req.providerKey ?? null, unreadableSource: 'internal' });
  }
}

/** The general TPIG acknowledgement (onboarding) decision for a company. Never throws. */
export async function decideGeneralAcknowledgement(organizationId: unknown, deps: GovernanceDeps = {}): Promise<TpigDecision> {
  try {
    if (typeof organizationId !== 'string' || !UUID.test(organizationId)) return decision('tenant_unresolved');
    const c = readCatalogueForDecision(deps, 'decideGeneralAcknowledgement');
    if (!c) return decision('unreadable', { unreadableSource: 'catalogue' });
    const a = resolveAgreement(c, c.generalAgreementId);
    if (!a || a.kind !== 'general') return decision('agreement_unavailable', { agreementId: c.generalAgreementId });
    if (a.status !== 'approved') return decideFromRows({ agreement: a, providerKey: null, rows: [], now: new Date(0) });
    const rows = await readRowsForDecision(organizationId, TPIG_GENERAL_CAPABILITY, TPIG_GENERAL_PLATFORM, a, deps);
    return decideFromRows({ agreement: a, providerKey: null, rows, now: (deps.now ?? (() => new Date()))() });
  } catch {
    return decision('unreadable', { unreadableSource: 'internal' });
  }
}

// ── Enforcement ──────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Rollout mode (no Production enforcement change in Phase B, directive §3/§16):
 *   'enforce' - a closed decision refuses the operation (TpigAgreementRequired / TpigAgreementUnreadable);
 *   'observe' - the decision is computed and logged (counts/states only), the operation proceeds;
 *   'off'     - DEFAULT, and any other value: the gate is not consulted at all (today's behaviour, unchanged).
 * Only the exact strings 'enforce' / 'observe' select those modes.
 */
export type TpigEnforcementMode = 'off' | 'observe' | 'enforce';
export function tpigEnforcementMode(env: Record<string, string | undefined> = process.env): TpigEnforcementMode {
  try {
    const v = env.TPIG_ENFORCEMENT_MODE;
    return v === 'enforce' ? 'enforce' : v === 'observe' ? 'observe' : 'off';
  } catch {
    return 'off';
  }
}

/**
 * P1a (SN switch-on, CT decision C 2026-12-11) - enforcement PER CATEGORY. TPIG_ENFORCED_CATEGORIES is a
 * comma-separated list of catalogue categories (PROVIDER_CATEGORIES; each token trimmed, matched EXACTLY - no case
 * folding; unknown tokens ignored). FAIL-SAFE: unset / empty = NO category is enforced, even with
 * TPIG_ENFORCEMENT_MODE=enforce, so setting the mode alone can never close every integration (only four agreement
 * texts exist). A listed category takes TPIG_ENFORCEMENT_MODE; an unlisted one behaves exactly as 'off'.
 * NOTE: 'off' for salesnav still means Sales Navigator is CLOSED (salesNavTpigCondition: not_evaluated).
 * G F2: an unknown token is NOT silent - it is logged once per process (per configured value) at warn, with the
 * effective set; tpigEnforcementStatus exposes the same effective configuration for an internal ops read.
 */
export function tpigEnforcedCategories(env: Record<string, string | undefined> = process.env): ReadonlySet<ProviderCategory> {
  return new Set(parseEnforcedCategories(env).enforced);
}

const warnedCategoryValues = new Set<string>();
function parseEnforcedCategories(env: Record<string, string | undefined>): { enforced: ProviderCategory[]; ignored: string[] } {
  let raw: unknown;
  try { raw = env.TPIG_ENFORCED_CATEGORIES; } catch { return { enforced: [], ignored: [] }; }
  if (typeof raw !== 'string' || !raw.trim()) return { enforced: [], ignored: [] };
  const known = new Set<string>(PROVIDER_CATEGORIES);
  const tokens = raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  const enforced = [...new Set(tokens.filter((s): s is ProviderCategory => known.has(s)))].sort();
  const ignored = [...new Set(tokens.filter((s) => !known.has(s)))].sort();
  if (ignored.length && !warnedCategoryValues.has(raw)) {
    warnedCategoryValues.add(raw);
    try {
      console.warn('[tpig] TPIG_ENFORCED_CATEGORIES has unknown tokens (ignored)', JSON.stringify({ ignored, enforced }));
    } catch { /* logging never decides */ }
  }
  return { enforced, ignored };
}

/** G F2: the effective enforcement configuration (internal / ops only - never sent to tenants). Pure; no reads. */
export function tpigEnforcementStatus(env: Record<string, string | undefined> = process.env): {
  mode: TpigEnforcementMode; enforcedCategories: ProviderCategory[]; ignoredTokens: string[];
} {
  const { enforced, ignored } = parseEnforcedCategories(env);
  return { mode: tpigEnforcementMode(env), enforcedCategories: enforced, ignoredTokens: ignored };
}

/** The mode for ONE category: TPIG_ENFORCEMENT_MODE when the category is listed, else 'off'. Null category = 'off'. */
export function tpigEnforcementModeFor(
  category: string | null | undefined, env: Record<string, string | undefined> = process.env,
): TpigEnforcementMode {
  if (typeof category !== 'string' || !tpigEnforcedCategories(env).has(category as ProviderCategory)) return 'off';
  return tpigEnforcementMode(env);
}

/**
 * The KNOWN category a request belongs to, from the catalogue ONLY (pure; no ledger, no company): the resolved
 * provider's category, else the provider key's prefix when that prefix IS a category ('salesnav:somebody' ->
 * 'salesnav', so an unknown key in a listed category is still decided). Otherwise NULL = "cannot be placed": an
 * unresolvable entry point, a null / blank key, a prefix that is no category - and ANY catalogue read failure (G F1:
 * a catalogue that cannot be read never maps a request to "unlisted").
 * G F6 - a FAILED catalogue load is deliberately not cached: the catalogue is bundled JSON (static imports in
 * agreementCatalogue.ts, no I/O), so a failure is deterministic for the deploy and a retry is an in-memory re-parse;
 * caching the failure would add process state without changing any answer (every request fails closed either way).
 */
export function tpigRequestCategory(req: Pick<DecideRequest, 'providerKey' | 'entryPoint'>, c?: AgreementCatalogue): ProviderCategory | null {
  try {
    const cat = c ?? getAgreementCatalogue();
    const p = resolveRequestProvider(cat, req as DecideRequest);
    if (p) return (PROVIDER_CATEGORIES as readonly string[]).includes(p.category) ? p.category as ProviderCategory : null;
    if (typeof req.providerKey !== 'string' || !req.providerKey.includes(':')) return null;
    const raw = req.providerKey.split(':')[0].trim();
    // P1b C2b (TH-01, agreed with SN-82): the prefix goes through the catalogue's declared alias (community -> social),
    // so an UNKNOWN community:foo is decided under 'social' (provider_unresolved, closed) when social is listed.
    const prefix = declared(cat.categoryAliases, raw) ?? raw; // G N1: own entries only (never Object.prototype)
    return (PROVIDER_CATEGORIES as readonly string[]).includes(prefix) ? prefix as ProviderCategory : null;
  } catch {
    return null;
  }
}

/**
 * The mode for ONE request, cheapest test first, so mode 'off' keeps its contract of reading NOTHING (no ledger, and
 * no catalogue either): the global mode, then the listed categories (both env only), and only when both could enforce
 * is the request's category resolved from the catalogue.
 * G F1 (fail closed): a request that cannot be placed in a known category (tpigRequestCategory null, incl. a catalogue
 * read failure) takes the GLOBAL mode - it is decided and closes (unreadable / provider_unresolved), never 'off'.
 * Named cost: while the catalogue cannot be read and any category is listed, EVERY TPIG-wrapped integration closes
 * (CMS/CRM too) - a committed catalogue that does not load is a broken deploy (CT 2026-12-11).
 */
export function tpigModeForRequest(
  req: Pick<DecideRequest, 'providerKey' | 'entryPoint'>, c?: AgreementCatalogue, env: Record<string, string | undefined> = process.env,
): TpigEnforcementMode {
  if (tpigEnforcementMode(env) === 'off' || tpigEnforcedCategories(env).size === 0) return 'off';
  const category = tpigRequestCategory(req, c);
  return category === null ? tpigEnforcementMode(env) : tpigEnforcementModeFor(category, env);
}

export class TpigAgreementRequired extends Error {
  constructor(readonly decision: TpigDecision) {
    super(`integration agreement required (${decision.providerKey ?? 'unknown provider'}: ${decision.state})`);
    this.name = 'TpigAgreementRequired';
  }
}
export class TpigAgreementUnreadable extends Error {
  constructor(readonly decision: TpigDecision) {
    super(`integration agreement could not be verified (${decision.providerKey ?? 'unknown provider'})`);
    this.name = 'TpigAgreementUnreadable';
  }
}

export interface AssertResult { mode: TpigEnforcementMode; decision: TpigDecision | null }

/**
 * THE enforcement call for every entry point. In 'enforce' a closed decision throws; 'unreadable' throws the
 * distinct TpigAgreementUnreadable (503, never "not accepted"). In 'off' nothing is read.
 */
export async function assertIntegrationAgreement(
  req: DecideRequest,
  deps: GovernanceDeps & { env?: Record<string, string | undefined>; log?: (line: Record<string, unknown>) => void } = {},
): Promise<AssertResult> {
  // P1a: the mode of THIS request's category (unlisted -> 'off': nothing is read, nothing refused).
  const mode = tpigModeForRequest(req, deps.catalogue, deps.env);
  if (mode === 'off') return { mode, decision: null };
  const d = await decideIntegrationAgreement(req, deps);
  if (mode === 'observe') {
    try { (deps.log ?? ((l) => console.info('[tpig] observe', JSON.stringify(l))))({ provider: d.providerKey, state: d.state, allowed: d.allowed }); } catch { /* logging never decides */ }
    return { mode, decision: d };
  }
  if (d.allowed) return { mode, decision: d };
  if (d.state === 'unreadable') throw new TpigAgreementUnreadable(d);
  throw new TpigAgreementRequired(d);
}

/** Map an enforcement error to an HTTP answer (routes use this; never leaks another tenant's data). */
export function tpigErrorResponse(e: unknown): { status: number; body: Record<string, unknown> } | null {
  if (e instanceof TpigAgreementUnreadable) {
    return { status: 503, body: { error: 'INTEGRATION_AGREEMENT_UNREADABLE', provider: e.decision.providerKey } };
  }
  if (e instanceof TpigAgreementRequired) {
    return {
      status: 403,
      body: {
        error: 'INTEGRATION_AGREEMENT_REQUIRED', provider: e.decision.providerKey, state: e.decision.state,
        agreementId: e.decision.agreementId, agreementVersion: e.decision.agreementVersion,
        ...(e.decision.missingScopes.length ? { missingScopes: e.decision.missingScopes } : {}),
      },
    };
  }
  return null;
}
