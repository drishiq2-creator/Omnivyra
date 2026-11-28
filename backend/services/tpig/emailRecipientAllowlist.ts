/**
 * TPIG notice recipient allowlist (Phase B, Workstream E).
 *
 * Decides whether a 'tpig_agreement_notice' email MAY be delivered to an address. It applies to the TPIG notice type
 * ONLY (invite delivery is untouched) and is enforced twice: at enqueue (a blocked recipient becomes a visible
 * 'skipped' email_jobs row, never a silent drop) and again in the drain immediately before the send.
 *
 * - Production is ONLY `VERCEL_ENV === 'production'` (exact, case-sensitive). Anything else - preview, development,
 *   local, a worker without VERCEL_ENV, 'Production' - is NOT production.
 * - Outside production an address is deliverable ONLY if it matches TPIG_TEST_EMAIL_ALLOWLIST: a comma / semicolon /
 *   whitespace separated list of exact addresses (`qa@example.test`) or whole domains (`@example.test`, exact domain,
 *   no subdomains, no wildcards). Unset or empty => NOTHING is deliverable.
 * - A malformed address is never deliverable, in any environment.
 */

export const TPIG_TEST_EMAIL_ALLOWLIST_ENV = 'TPIG_TEST_EMAIL_ALLOWLIST' as const;

export type RecipientBlockReason = 'invalid_address' | 'allowlist_unset' | 'not_allowlisted';
export type RecipientDecision = { deliverable: true } | { deliverable: false; reason: RecipientBlockReason };

type Env = Readonly<Record<string, string | undefined>>;

// One '@', a non-empty local part and a dotted domain; no whitespace, quotes, commas, angle brackets or semicolons.
const ADDRESS = /^[^\s@,;<>"'()]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

export function normaliseAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const a = raw.trim().toLowerCase();
  if (a.length < 3 || a.length > 320 || !ADDRESS.test(a)) return null;
  return a;
}

export function isProductionEnvironment(env: Env = process.env): boolean {
  return env.VERCEL_ENV === 'production';
}

export interface ParsedAllowlist { addresses: ReadonlySet<string>; domains: ReadonlySet<string> }

export function parseAllowlist(raw: string | undefined): ParsedAllowlist {
  const addresses = new Set<string>();
  const domains = new Set<string>();
  for (const token of (raw ?? '').split(/[\s,;]+/)) {
    const t = token.trim().toLowerCase();
    if (!t) continue;
    if (t.startsWith('@')) {
      const d = t.slice(1);
      // A domain entry must itself be a full domain (validated through a synthetic address).
      if (normaliseAddress(`x@${d}`)) domains.add(d);
    } else {
      const a = normaliseAddress(t);
      if (a) addresses.add(a);
    }
  }
  return { addresses, domains };
}

export function tpigRecipientDecision(rawAddress: unknown, env: Env = process.env): RecipientDecision {
  const address = normaliseAddress(rawAddress);
  if (!address) return { deliverable: false, reason: 'invalid_address' };
  if (isProductionEnvironment(env)) return { deliverable: true };
  const list = parseAllowlist(env[TPIG_TEST_EMAIL_ALLOWLIST_ENV]);
  if (list.addresses.size === 0 && list.domains.size === 0) return { deliverable: false, reason: 'allowlist_unset' };
  if (list.addresses.has(address)) return { deliverable: true };
  const domain = address.slice(address.lastIndexOf('@') + 1);
  if (list.domains.has(domain)) return { deliverable: true };
  return { deliverable: false, reason: 'not_allowlisted' };
}

export function isTpigRecipientDeliverable(rawAddress: unknown, env: Env = process.env): boolean {
  return tpigRecipientDecision(rawAddress, env).deliverable;
}
