/**
 * TPIG document signed-URL integration point (Phase B, Workstream F).
 *
 * The rendered-PDF signer is written by another workstream as
 * agreementDocumentStore.signedDocumentUrl(orgId, docId). The document route calls it ONLY through this provider so it
 * neither imports a module that may not exist yet nor needs it in tests. Until the integrator registers it, the route
 * answers the stored text record only (pdf: null) - it never fabricates a URL.
 *
 * The route has already verified (server side) that the document belongs to the caller's company and that the caller
 * is a Company Admin before the provider is called.
 */
export interface SignedDocumentUrl {
  url: string;
  expiresInSeconds?: number;
}

export type SignedDocumentUrlFn = (organizationId: string, documentId: string) => Promise<SignedDocumentUrl | string | null>;

let provider: SignedDocumentUrlFn | null = null;

export function registerSignedDocumentUrlProvider(fn: SignedDocumentUrlFn | null): void {
  if (fn !== null && typeof fn !== 'function') throw new Error('tpig: signed document url provider must be a function');
  provider = fn;
}

export function getSignedDocumentUrlProvider(): SignedDocumentUrlFn | null {
  return provider;
}
