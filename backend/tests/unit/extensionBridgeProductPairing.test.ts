/**
 * WS3 B1 (server half): the Sales Navigator extension redeems ONLY claim codes
 * addressed `product: 'salesnav'` (extension content_scripts/commandCenterBridge.js:
 * `productInfo.answersPageProduct(msg.product)`), and stamps `product` on every reply.
 * The web app sent no product, so the SN package could never pair.
 */
import { readFileSync } from 'fs';
import { buildClaimCodeMessage, isReplyFor } from '../../../hooks/useExtensionBridge';

describe('claim-code message addressing', () => {
  it('a salesnav pairing is addressed to the salesnav extension', () => {
    expect(buildClaimCodeMessage('CODE-1', 'salesnav')).toEqual({
      type: 'OMNIVYRA_CLAIM_CODE', product: 'salesnav', data: { claim_code: 'CODE-1' },
    });
  });

  it('CONTROL: without a product the legacy engagement message is unchanged (no product key at all)', () => {
    const msg = buildClaimCodeMessage('CODE-1');
    expect(msg).toEqual({ type: 'OMNIVYRA_CLAIM_CODE', data: { claim_code: 'CODE-1' } });
    expect('product' in msg).toBe(false);
  });
});

describe('reply matching: only the addressed extension answers', () => {
  const T = 'OMNIVYRA_CLAIM_CODE_RESULT';
  it('a salesnav pairing accepts the salesnav reply', () => {
    expect(isReplyFor({ type: T, product: 'salesnav', data: { success: true } }, T, 'salesnav')).toBe(true);
  });
  it("a salesnav pairing ignores the engagement extension's reply and an unstamped reply", () => {
    expect(isReplyFor({ type: T, product: 'linkedin_engagement', data: { success: true } }, T, 'salesnav')).toBe(false);
    expect(isReplyFor({ type: T, data: { success: true } }, T, 'salesnav')).toBe(false);
  });
  it('CONTROL: an unaddressed (legacy) wait accepts any reply of the type, and never another type', () => {
    expect(isReplyFor({ type: T, product: 'linkedin_engagement' }, T)).toBe(true);
    expect(isReplyFor({ type: T }, T)).toBe(true);
    expect(isReplyFor({ type: 'OTHER' }, T)).toBe(false);
    expect(isReplyFor(null, T)).toBe(false);
  });
});

describe('review 2 S4-10: the replies that can LEGITIMATELY answer an addressed message (the extension’s own rule)', () => {
  const T = 'OMNIVYRA_CLAIM_CODE_RESULT';
  // extension shared/product.js answersPageProduct @ ext/ws3-control-plane-20261128: the combined source build answers
  // ENGAGEMENT-addressed messages only, and replies product: 'combined' (REPLY_PRODUCT = PRODUCT)
  it("an engagement-addressed wait accepts the combined build's reply (it does answer those)", () => {
    expect(isReplyFor({ type: T, product: 'combined', data: { success: true } }, T, 'linkedin_engagement')).toBe(true);
    expect(isReplyFor({ type: T, product: 'linkedin_engagement' }, T, 'linkedin_engagement')).toBe(true);
  });
  it("a salesnav-addressed wait accepts ONLY the Sales Navigator package (combined never answers it, so its reply is not one)", () => {
    expect(isReplyFor({ type: T, product: 'combined' }, T, 'salesnav')).toBe(false);
    expect(isReplyFor({ type: T, product: 'salesnav' }, T, 'salesnav')).toBe(true);
  });
  it('an engagement-addressed wait still refuses the Sales Navigator package, an unstamped and a non-string product', () => {
    expect(isReplyFor({ type: T, product: 'salesnav' }, T, 'linkedin_engagement')).toBe(false);
    expect(isReplyFor({ type: T }, T, 'linkedin_engagement')).toBe(false);
    expect(isReplyFor({ type: T, product: ['combined'] }, T, 'linkedin_engagement')).toBe(false);
  });
});

describe('the hook uses both (source pin)', () => {
  const src = readFileSync('hooks/useExtensionBridge.ts', 'utf8');
  it('redeemWithClaimCode posts the addressed message and waits for the addressed reply', () => {
    expect(src).toMatch(/window\.postMessage\(buildClaimCodeMessage\(claimCode, product\)/);
    // 2026-12-07 (1C): the wait is a parameter; its default stays the legacy 15 s (the engagement path is unchanged)
    expect(src).toMatch(/redeemWithClaimCode\(claimCode: string, product\?: ExtensionProduct, timeoutMs: number = AUTH_RESPONSE_TIMEOUT_MS\)/);
    expect(src).toMatch(/'OMNIVYRA_CLAIM_CODE_RESULT',\s*timeoutMs,\s*product,/);
    expect(src).toMatch(/const AUTH_RESPONSE_TIMEOUT_MS = 15000;/);
    expect(src).toMatch(/isReplyFor\(event\.data, responseType, product\)/);
  });
});
