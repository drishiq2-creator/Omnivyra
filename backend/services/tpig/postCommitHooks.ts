/**
 * TPIG post-commit hook registry (Phase B, Workstream F).
 *
 * acceptIntegrationAgreement / withdrawIntegrationAgreement run their `afterCommit` hooks AFTER the ledger commit,
 * never before; a hook failure is reported ('failed') and never undoes or duplicates the acceptance. The routes do
 * not build hooks inline: they ask this registry for the hooks BY NAME, so every route runs the same set in the same
 * order.
 *
 * Slots (fixed names, fixed order):
 *   accept:   document_render -> resolve_pending_request -> acceptance_email
 *   withdraw: withdrawal_email -> withdrawal_revoke_salesnav
 *
 * 'withdrawal_revoke_salesnav' (SN decision F, salesNav/agreementWithdrawalRevoke.ts): after the notice is queued,
 * revoke the company's Sales Navigator read sessions and close its open runs - only for a real withdrawal of the
 * Sales Navigator provider agreement (it reads the identity itself; any other agreement is a no-op).
 *
 * 'resolve_pending_request' is built in (acceptanceService.resolvePendingRequestHook). 'document_render',
 * 'acceptance_email' and 'withdrawal_email' are INTEGRATION POINTS owned by another workstream
 * (agreementDocumentStore.documentRenderHook, agreementNotificationService hooks): until a factory is registered for a
 * slot, the slot is simply absent from the list (it is never faked here). The integrator registers them with
 * registerPostCommitHook(...) from a server-only module that is loaded before the routes run.
 */
import { type PostCommitContext, resolvePendingRequestHook } from './acceptanceService';

export interface PostCommitHook {
  name: string;
  run: (ctx: PostCommitContext) => Promise<unknown>;
}

/** The verified actor of the acceptance / withdrawal (from the server-side tenant guard, never the body). */
export interface PostCommitActor {
  userId: string;
  organizationId: string;
}

export type PostCommitHookFactory = (actor: PostCommitActor) => PostCommitHook;

export const ACCEPT_HOOK_SLOTS = ['document_render', 'resolve_pending_request', 'acceptance_email'] as const;
export const WITHDRAW_HOOK_SLOTS = ['withdrawal_email', 'withdrawal_revoke_salesnav'] as const;
export type AcceptHookSlot = (typeof ACCEPT_HOOK_SLOTS)[number];
export type WithdrawHookSlot = (typeof WITHDRAW_HOOK_SLOTS)[number];
/** Slots another workstream fills. 'resolve_pending_request' is built in and cannot be replaced. */
export type RegistrableHookSlot = 'document_render' | 'acceptance_email' | 'withdrawal_email' | 'withdrawal_revoke_salesnav';

const BUILT_IN: Readonly<Partial<Record<AcceptHookSlot | WithdrawHookSlot, PostCommitHookFactory>>> = {
  resolve_pending_request: (actor) => resolvePendingRequestHook(actor.userId),
};

const registered = new Map<RegistrableHookSlot, PostCommitHookFactory>();

const REGISTRABLE: ReadonlySet<string> = new Set(['document_render', 'acceptance_email', 'withdrawal_email', 'withdrawal_revoke_salesnav']);

/** Register the factory for an integration slot. Replaces any earlier registration of the same slot. */
export function registerPostCommitHook(slot: RegistrableHookSlot, factory: PostCommitHookFactory): void {
  if (!REGISTRABLE.has(slot)) throw new Error(`tpig post-commit: '${String(slot)}' is not a registrable slot`);
  if (typeof factory !== 'function') throw new Error(`tpig post-commit: factory for '${slot}' must be a function`);
  registered.set(slot, factory);
}

/** Which slots currently have a hook (built in or registered). For diagnostics and tests. */
export function registeredPostCommitSlots(): string[] {
  return [...ACCEPT_HOOK_SLOTS, ...WITHDRAW_HOOK_SLOTS].filter((s) => !!(BUILT_IN[s] ?? registered.get(s as RegistrableHookSlot)));
}

function build(slots: readonly string[], actor: PostCommitActor): PostCommitHook[] {
  const out: PostCommitHook[] = [];
  for (const slot of slots) {
    const f = BUILT_IN[slot as AcceptHookSlot] ?? registered.get(slot as RegistrableHookSlot);
    if (!f) continue;
    const hook = f(actor);
    // The reported name is ALWAYS the slot name, so postCommit results are keyed consistently.
    out.push({ name: slot, run: hook.run });
  }
  return out;
}

/** The hooks an acceptance runs after its commit, in slot order. */
export function acceptPostCommitHooks(actor: PostCommitActor): PostCommitHook[] {
  return build(ACCEPT_HOOK_SLOTS, actor);
}

/** The hooks a withdrawal runs after its commit, in slot order. */
export function withdrawPostCommitHooks(actor: PostCommitActor): PostCommitHook[] {
  return build(WITHDRAW_HOOK_SLOTS, actor);
}

/** TEST ONLY: drop every registered (non built-in) hook. */
export function __resetPostCommitHooksForTests(): void {
  registered.clear();
}
