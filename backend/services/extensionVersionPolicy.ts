/**
 * Minimum extension version - the SERVER half (Agent E, 2026-11-28). Client contract (extension repo,
 * docs/EXTENSION-ROLLOUT-PLAN.md section 4): every request either package sends or relays carries
 * `X-Omnivyra-Extension-Version: <manifest version>`; the Sales Navigator signed bodies also keep `extension_version`.
 * Released builds send the header only on the v15 GET, so A MISSING VERSION = A RELEASED (OLD) BUILD.
 *
 * ONE parser and ONE comparison, used by:
 *   - the Sales Navigator routes: a LEASE-MANAGED operation (lease claim / renew; /next and /pages of a lease-managed
 *     run) from a build below SALESNAV_EXTENSION_MIN_VERSION (default 1.0.1) is refused 409 EXTENSION_UPGRADE_REQUIRED
 *     before anything is reserved, read or ingested. Legacy (generation 0) runs and the stop calls (/pause, /close,
 *     /cancel, lease release) are never refused by version.
 *   - /api/extension/commands: WRITE commands are handed only to builds >= ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION
 *     (default 1.5.3); a refused write row stays UNCLAIMED (provably unsent). Read-only inbox syncs are unchanged.
 *
 * ENFORCEMENT IS OFF BY DEFAULT. Enforcing at deploy would refuse every released build at once (none sends the header
 * on these calls), so each surface has its own switch, enabled ONLY by the exact string 'true':
 *   SALESNAV_EXTENSION_MIN_VERSION_ENFORCED             (threshold SALESNAV_EXTENSION_MIN_VERSION, default 1.0.1)
 *   ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION_ENFORCED     (threshold ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION, default 1.5.3)
 * Switch on only after the new builds are distributed and telemetry shows the released ones are gone (rollout plan
 * section 4, step 5). An unparseable configured threshold falls back to the default (never "no minimum").
 */

/** The header, lower-cased as Node exposes it. */
export const EXTENSION_VERSION_HEADER = 'x-omnivyra-extension-version';

export const DEFAULT_SALESNAV_MIN_VERSION = '1.0.1';
export const DEFAULT_ENGAGEMENT_WRITE_MIN_VERSION = '1.5.3';

/** A Chrome manifest version: 1 to 4 dot-separated integers, each 0..65535, no leading zeros (Chrome's own rule). */
export type ExtensionVersion = readonly number[];

const PART = /^(0|[1-9]\d{0,4})$/;

export function parseExtensionVersion(raw: unknown): ExtensionVersion | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (!v || v.length > 23) return null;
  const parts = v.split('.');
  if (parts.length < 1 || parts.length > 4 || !parts.every((p) => PART.test(p))) return null;
  const nums = parts.map(Number);
  return nums.every((n) => n <= 65535) ? nums : null;
}

/** -1 / 0 / 1; missing trailing parts are 0 (Chrome: 1.0 == 1.0.0). */
export function compareExtensionVersions(a: ExtensionVersion, b: ExtensionVersion): -1 | 0 | 1 {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] ?? 0; const y = b[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

type HeaderBag = Record<string, string | string[] | undefined> | undefined;

/**
 * The version a request states: the header, else (Sales Navigator signed bodies) `extension_version`. Only a well-formed
 * version counts; anything else is "not stated" (= a released build).
 */
export function readExtensionVersion(req: { headers?: HeaderBag; body?: unknown }): ExtensionVersion | null {
  const h = req?.headers?.[EXTENSION_VERSION_HEADER];
  const fromHeader = parseExtensionVersion(Array.isArray(h) ? h[0] : h);
  if (fromHeader) return fromHeader;
  const b = req?.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : null;
  return b ? parseExtensionVersion(b.extension_version) : null;
}

export interface MinimumVersionPolicy {
  readonly enforced: boolean;
  readonly minimum: ExtensionVersion;
  /** The minimum as text (for the refusal body). */
  readonly minimumText: string;
}

function policyFrom(enforcedRaw: unknown, minRaw: unknown, fallback: string): MinimumVersionPolicy {
  const parsed = parseExtensionVersion(minRaw);
  const text = parsed ? String(minRaw).trim() : fallback;
  return { enforced: enforcedRaw === 'true', minimum: parsed ?? parseExtensionVersion(fallback)!, minimumText: text };
}

export function salesNavMinimumVersionPolicy(env: Record<string, string | undefined> = process.env): MinimumVersionPolicy {
  return policyFrom(env.SALESNAV_EXTENSION_MIN_VERSION_ENFORCED, env.SALESNAV_EXTENSION_MIN_VERSION, DEFAULT_SALESNAV_MIN_VERSION);
}

export function engagementWriteMinimumVersionPolicy(env: Record<string, string | undefined> = process.env): MinimumVersionPolicy {
  return policyFrom(env.ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION_ENFORCED, env.ENGAGEMENT_EXTENSION_WRITE_MIN_VERSION, DEFAULT_ENGAGEMENT_WRITE_MIN_VERSION);
}

export type VersionDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: 'version_missing' | 'version_below_minimum'; readonly minimumVersion: string };

/** Enforcement off -> allowed. On: a missing / malformed version (a released build) or a lower one is refused. */
export function meetsMinimumVersion(policy: MinimumVersionPolicy, version: ExtensionVersion | null): VersionDecision {
  if (!policy?.enforced) return { allowed: true };
  if (!version) return { allowed: false, reason: 'version_missing', minimumVersion: policy.minimumText };
  return compareExtensionVersions(version, policy.minimum) >= 0
    ? { allowed: true }
    : { allowed: false, reason: 'version_below_minimum', minimumVersion: policy.minimumText };
}

/** The fixed refusal body of a Sales Navigator lease-managed operation from a build below the minimum. */
export const EXTENSION_UPGRADE_REQUIRED = 'EXTENSION_UPGRADE_REQUIRED' as const;
