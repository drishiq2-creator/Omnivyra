/**
 * T-10 (E2-B4, owner-approved 2026-11-29) — GET /api/engagement/capabilities
 * exposes the comment-hide declarations (ENGAGEMENT_MODERATION_DECLARATIONS)
 * ADDITIVELY, in the same shape as the matrix entries (status / executable /
 * reason / reason_code / dimensions / blocked_by). Hide is presentation only:
 * every entry is non-executable. The existing fields are asserted unchanged.
 */

export {};

jest.mock('../../../lib/platform/routeFactory', () => ({ createApiRoute: (h: unknown) => h }));

import capabilitiesHandler from '../../../pages/api/engagement/capabilities';
import {
  ENGAGEMENT_CAPABILITY_MATRIX,
  ENGAGEMENT_MODERATION_DECLARATIONS,
  ENGAGEMENT_PLATFORMS,
  VERIFIED_ENGAGEMENT_PLATFORMS,
  VERIFIED_PUBLISH_PLATFORMS,
} from '../../../lib/engagementCapabilities';

function mockRes() {
  const res: any = { statusCode: 0, body: null, headers: {} as Record<string, string> };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: unknown) => { res.body = JSON.parse(JSON.stringify(b)); return res; };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; return res; };
  return res;
}

async function get() {
  const res = mockRes();
  await (capabilitiesHandler as any)({ method: 'GET', headers: {} }, res);
  return res;
}

describe('T-10 capabilities route — hide declarations', () => {
  it('lists hide for every platform as non-executable, with its reason and reason_code', async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.body.moderation).sort()).toEqual([...ENGAGEMENT_PLATFORMS].sort());
    for (const p of ENGAGEMENT_PLATFORMS) {
      const hide = res.body.moderation[p].hide;
      expect(hide.status).toBe('unsupported');
      expect(hide.executable).toBe(false);
      expect(hide.mode).toBeUndefined();
      expect(typeof hide.reason).toBe('string');
      expect(hide.reason.length).toBeGreaterThan(20);
      expect(typeof hide.reason_code).toBe('string');
      expect(hide.blocked_by.length).toBeGreaterThan(0);
      expect(Object.keys(hide.dimensions).length).toBe(5);
    }
    expect(res.body.moderation.linkedin.hide.reason).toMatch(/no hide method/i);
    expect(res.body.moderation.linkedin.hide.reason_code).toBe('PROVIDER_CAPABILITY_BLOCKED');
    expect(res.body.moderation.facebook.hide.reason_code).toBe('CONNECTOR_NOT_IMPLEMENTED');
  });

  it('the hide entries are exactly the declarations (no second derivation)', async () => {
    const res = await get();
    expect(res.body.moderation).toEqual(JSON.parse(JSON.stringify(ENGAGEMENT_MODERATION_DECLARATIONS)));
  });

  it('control: the existing fields are unchanged in name and value', async () => {
    const res = await get();
    expect(res.body.engagement_platforms).toEqual([...VERIFIED_ENGAGEMENT_PLATFORMS]);
    expect(res.body.publish_platforms).toEqual([...VERIFIED_PUBLISH_PLATFORMS]);
    expect(res.body.matrix).toEqual(JSON.parse(JSON.stringify(ENGAGEMENT_CAPABILITY_MATRIX)));
    // The matrix keeps its four action keys: hide is NOT added to it.
    for (const p of ENGAGEMENT_PLATFORMS) {
      expect(Object.keys(res.body.matrix[p]).sort()).toEqual(['dm', 'like', 'post_create', 'reply']);
    }
    expect(Object.keys(res.body).sort()).toEqual(['engagement_platforms', 'matrix', 'moderation', 'publish_platforms']);
    expect(res.headers['Cache-Control']).toBe('public, max-age=300, s-maxage=300');
  });

  it('control: non-GET is still 405', async () => {
    const res = mockRes();
    await (capabilitiesHandler as any)({ method: 'POST', headers: {} }, res);
    expect(res.statusCode).toBe(405);
  });
});
