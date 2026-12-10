/**
 * Sales Navigator - the web app's client for the browser-session routes (route contract v0.3, group A).
 *
 * The web page is where a person ACCEPTS the LinkedIn-restriction text and STARTS a run (a9 / owner: "paste a Sales
 * Navigator list/search URL in Omnivyra, Extract, the extension navigates"). The extension never calls these: it finds
 * the started run via /runs/open. The ack is a human's acceptance, so it is only ever recorded from this browser
 * session, never from an extension-signed request.
 *
 * Thin apiFetch wrappers, no state, following components/prospects/import/importClient.ts.
 */
import { apiFetch } from '@/lib/apiFetch';

export class SalesNavApiError extends Error {
  constructor(message: string, readonly code: string | null, readonly status: number, readonly detail: Record<string, unknown>) {
    super(message);
    this.name = 'SalesNavApiError';
  }
}

async function readError(res: Response): Promise<SalesNavApiError> {
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const code = typeof body.error === 'string' ? body.error : null;
  return new SalesNavApiError(code ?? `The request failed (HTTP ${res.status}).`, code, res.status, body);
}

const q = (companyId: string, extra: Record<string, string> = {}) =>
  `?${new URLSearchParams({ companyId, ...extra }).toString()}`;

export interface SalesNavSetup {
  transport: string;
  ack: { version: string; textSha256: string; text: string; status: string };
  /** null = the acknowledgement ledger could not be read (never "not accepted"). */
  acked: boolean | null;
  gate: { allowed: boolean; reason: string };
  /** null = the binding could not be read (never "not connected"). */
  bound: boolean | null;
  /** 2026-12-01 (backend/services/salesNav/readiness.ts). Absent from an older server: the page says "couldn't check". */
  readiness?: SalesNavReadiness;
  /**
   * Round 32 (backend/services/salesNav/accountEligibilityRead.ts): the account signals + the saved-list request
   * readiness for THIS user. Absent (an older server) = "couldn't check": the request form keeps submit CLOSED.
   */
  eligibility?: SalesNavEligibility;
}

/** The request readiness the server computed (accountEligibility.evaluateRequestReadiness). Codes only - no ids. */
export interface SalesNavEligibility {
  signals: {
    omnivyraUser: string; companyMembership: string; linkedinOAuth: string; providerIdentity: string;
    subscription: { state: string; mechanism: string | null; verifiedAt: string | null; expiresAt: string | null };
    chromeSession: string; managedBrowserSession: string; agreement: string;
    providerAuthorisation: { extension: boolean; playwright: boolean }; integration: string;
  };
  readiness: {
    states: string[]; blockers: string[]; canSubmit: boolean;
    account: { eligible: boolean; refusal: string | null };
    engines: { chrome: { ready: boolean; why?: string }; managedBrowser: { ready: boolean; why?: string } };
  };
  /**
   * null = could not be read, or no account is associated (never "plenty"). The numbers are the server's own
   * (20270316000050 salesnav_allowance_status): this account's allowance, the company's aggregate, and why it is 0.
   */
  allowance: {
    dailyLimit: number; usedToday: number; remaining: number;
    companyCap?: number; companyRemaining?: number; refusal?: string | null;
  } | null;
  accountReadiness: { association: { state: string; reason?: string }; subscription: { state: string; reason?: string; verifiedAt?: string } };
  subscriptionVerification: { mechanism: 'none' | 'authorised' };
  quantityLimit: 'not_supported';
}

export type SalesNavReadinessReason =
  | 'legal_not_cleared' | 'tenant_flag_off' | 'notice_not_accepted' | 'notice_not_final' | 'gate_not_checked' | 'governance_off'
  | 'provider_agreement_draft' | 'provider_agreement_unavailable' | 'browser_login_disabled';

export interface SalesNavEngineReadiness { status: 'unavailable' | 'decided_at_submission'; reasons: SalesNavReadinessReason[] }

export interface SalesNavReadiness {
  providerAuthorisation: { extension: boolean; playwright: boolean };
  customerAgreement: {
    notice: { wordingStatus: string; accepted: boolean | null };
    providerAgreement: 'approved' | 'draft' | 'unavailable';
  };
  engines: { chrome: SalesNavEngineReadiness; playwright: SalesNavEngineReadiness };
}

export interface SalesNavRunView {
  runId: string; transport: string; urlKind: string; status: string; code: string | null;
  pagesRead: number; leadsRead: number; listTotal: number | null; added: number; updated: number;
  heldForReview: number; skippedAlreadyHave: number; dropped: number; notReadOverCap: number;
  retryAfterAt: string | null; startedAt: string; closedAt: string | null;
  /** A page may have been read and is waiting for a review in Omnivyra; Resume is refused until then. */
  reconciliationRequired?: boolean;
  /** Review 3 R3-9: provably never started (nothing read, no page ever reserved) - e.g. a queued run closed stale. */
  neverStarted?: boolean;
}

export async function getSalesNavSetup(companyId: string, transport = 'extension'): Promise<SalesNavSetup> {
  const res = await apiFetch(`/api/salesnav/setup${q(companyId, { transport })}`);
  if (!res.ok) throw await readError(res);
  return res.json();
}

/**
 * The acknowledgement is still RECORDED per transport (restrictionAck / 073). The page records it for the extension -
 * a fixed value, never a customer choice. (When Omnivyra's managed browser becomes eligible its gate needs an 'rpa'
 * acknowledgement too - see docs/automation-control-plane/RUNTIME-CONTROL-TOWER-BOUNDARY.md, open item.)
 */
export async function acceptSalesNavRestriction(companyId: string, shown: { version: string; textSha256: string }): Promise<void> {
  const res = await apiFetch(`/api/salesnav/ack${q(companyId)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ transport: 'extension', shownVersion: shown.version, shownTextSha256: shown.textSha256 }),
  });
  if (!res.ok) throw await readError(res);
}

/** What the Runtime Control Tower tells the customer (backend/services/automationControlPlane/customerExecutionStatus.ts). */
export interface SalesNavExecution {
  state: 'running' | 'starting' | 'needs_action' | 'paused' | 'finished' | 'not_started' | 'stopped' | 'legal_stop' | 'refused';
  engine: 'extension' | 'cloud_browser' | null;
  engineMessage: string | null;
  message: string;
  actions: Array<{ code: string; text: string }>;
}

export interface SalesNavExtractionView extends Omit<SalesNavRunView, 'transport'> { execution: SalesNavExecution }

/**
 * Submit a list URL to the Runtime Control Tower. The customer does NOT choose an engine: the Control Tower picks the
 * extension or Omnivyra's managed browser (or says what the customer must do first). A resubmit of the same list
 * returns the same run and re-checks how it can run ("Check again").
 */
export async function submitSalesNavExtraction(companyId: string, url: string): Promise<{ runId: string; idempotent: boolean; execution: SalesNavExecution }> {
  const res = await apiFetch(`/api/salesnav/extractions${q(companyId)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  if (!res.ok) throw await readError(res);
  return res.json();
}

export async function getSalesNavExtraction(companyId: string, runId: string): Promise<SalesNavExtractionView> {
  const res = await apiFetch(`/api/salesnav/extractions/${encodeURIComponent(runId)}${q(companyId)}`);
  if (!res.ok) throw await readError(res);
  return res.json();
}

/**
 * Gap (b): THIS user's recent Sales Navigator runs in the company (GET /api/salesnav/runs), newest first, at most 20,
 * in the same status view the monitor polls. Throws on a failed read (the page says "couldn't load", never "no runs").
 */
export async function listRecentSalesNavRuns(companyId: string): Promise<SalesNavRunView[]> {
  const res = await apiFetch(`/api/salesnav/runs${q(companyId)}`);
  if (!res.ok) throw await readError(res);
  const j = await res.json();
  if (!j || !Array.isArray(j.runs)) throw new SalesNavApiError('malformed recent runs', 'MALFORMED', 500, {});
  return j.runs as SalesNavRunView[];
}

/** LEGACY (transport-specific POST /api/salesnav/runs) - kept for existing callers; the Extract page no longer uses it. */
export async function startSalesNavRun(companyId: string, url: string): Promise<{ runId: string; kind: string; canonicalUrl: string }> {
  const res = await apiFetch(`/api/salesnav/runs${q(companyId)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ transport: 'extension', url }),
  });
  if (!res.ok) throw await readError(res);
  return res.json();
}

/** LEGACY status read (GET /api/salesnav/runs/:id); the Extract page reads getSalesNavExtraction. */
export async function getSalesNavRun(companyId: string, runId: string): Promise<SalesNavRunView> {
  const res = await apiFetch(`/api/salesnav/runs/${encodeURIComponent(runId)}${q(companyId)}`);
  if (!res.ok) throw await readError(res);
  return res.json();
}

export async function cancelSalesNavRun(companyId: string, runId: string): Promise<void> {
  const res = await apiFetch(`/api/salesnav/runs/${encodeURIComponent(runId)}/cancel${q(companyId)}`, { method: 'POST' });
  if (!res.ok) throw await readError(res);
}

export async function resumeSalesNavRun(companyId: string, runId: string): Promise<void> {
  const res = await apiFetch(`/api/salesnav/runs/${encodeURIComponent(runId)}/resume${q(companyId)}`, { method: 'POST' });
  if (!res.ok) throw await readError(res);
}
