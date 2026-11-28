/**
 * TPIG wiring (CT integration, Phase B). Registers the post-commit hooks and the document signer that the API
 * workstream left as named slots, so the routes run, AFTER the ledger commit and in this order:
 *   document_render (WS-D) -> resolve_pending_request (built in) -> acceptance_email (WS-E)
 * and, after a real withdrawal: withdrawal_email (WS-E).
 * Imported for its side effect by the accept / withdraw / document routes. Idempotent: registering twice replaces.
 * Nothing here enables anything: the routes stay behind TPIG_ACCEPTANCE_ENABLED, and every notice is subject to the
 * TPIG test-recipient allowlist (emailRecipientAllowlist.ts).
 */
import { registerPostCommitHook } from './postCommitHooks';
import { registerSignedDocumentUrlProvider } from './documentUrlProvider';
import { documentRenderHook, signedDocumentUrl } from './agreementDocumentStore';
import { acceptanceNoticeHook, withdrawalNoticeHook } from './agreementNotificationService';

export function wireTpig(): void {
  registerPostCommitHook('document_render', () => documentRenderHook());
  registerPostCommitHook('acceptance_email', () => acceptanceNoticeHook());
  registerPostCommitHook('withdrawal_email', () => withdrawalNoticeHook());
  registerSignedDocumentUrlProvider(async (organizationId, documentId) => {
    const r = await signedDocumentUrl(organizationId, documentId, 60);
    return r.status === 'ok' ? { url: r.url, expiresInSeconds: r.expiresInSeconds } : null;
  });
}

wireTpig();
