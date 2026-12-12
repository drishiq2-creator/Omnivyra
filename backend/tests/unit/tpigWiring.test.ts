/**
 * CT integration: the routes' post-commit slots are filled by the real WS-D / WS-E hooks, in commit -> document ->
 * request -> email order, and the document signer is registered. Control: without the wiring the slots are empty.
 */
import {
  __resetPostCommitHooksForTests, acceptPostCommitHooks, registeredPostCommitSlots, withdrawPostCommitHooks,
} from '../../services/tpig/postCommitHooks';
import { getSignedDocumentUrlProvider, registerSignedDocumentUrlProvider } from '../../services/tpig/documentUrlProvider';

const actor = { userId: '33333333-3333-4333-8333-333333333333', organizationId: '11111111-1111-4111-8111-111111111111' };

describe('TPIG wiring', () => {
  it('CONTROL: without the wiring only the built-in slot is filled and no signer exists', () => {
    __resetPostCommitHooksForTests();
    registerSignedDocumentUrlProvider(null);
    expect(registeredPostCommitSlots()).toEqual(['resolve_pending_request']);
    expect(getSignedDocumentUrlProvider()).toBeNull();
  });

  it('wireTpig fills every slot in order and registers the signer', async () => {
    const { wireTpig } = await import('../../services/tpig/tpigWiring');
    __resetPostCommitHooksForTests();
    registerSignedDocumentUrlProvider(null);
    wireTpig();
    expect(registeredPostCommitSlots()).toEqual(['document_render', 'resolve_pending_request', 'acceptance_email', 'withdrawal_email', 'withdrawal_revoke_salesnav']);
    expect(acceptPostCommitHooks(actor).map((h) => h.name)).toEqual(['document_render', 'resolve_pending_request', 'acceptance_email']);
    // SN decision F: the Sales Navigator revoke runs AFTER the withdrawal notice is queued
    expect(withdrawPostCommitHooks(actor).map((h) => h.name)).toEqual(['withdrawal_email', 'withdrawal_revoke_salesnav']);
    expect(typeof getSignedDocumentUrlProvider()).toBe('function');
  });

  it('every accept/withdraw/document route imports the wiring', () => {
    const { readFileSync } = jest.requireActual('fs') as typeof import('fs');
    for (const r of ['accept', 'withdraw', 'document']) {
      const src = readFileSync(`${process.cwd()}/pages/api/integration-governance/${r}.ts`, 'utf8');
      expect(src).toContain("import '../../../backend/services/tpig/tpigWiring';");
    }
  });
});
