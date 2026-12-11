/**
 * PUB-RDY-1: an Instagram image post stored as content_type 'feed_post' / 'post'
 * (BOLT, structured plans, the legacy IG form) mapped to the 'text' capability and
 * was refused before sending, because Instagram cannot publish text-only posts.
 * The publish-time content type is now taken from the single media file, ONLY on a
 * platform without text support. Rows that passed before are unchanged.
 */
jest.mock('@/config', () => ({ config: {} }), { virtual: true });

import { publishContentTypeFor } from '../../adapters/platformAdapter';
import { validatePlatformContentCompatibility } from '../../services/platformContentValidator';

const IMG = 'https://cdn.example/a.jpg';
const VID = 'https://cdn.example/clip.mp4?sig=1';

function validate(platform: string, contentType: string, media: string[]) {
  return validatePlatformContentCompatibility({
    platform,
    contentSignals: { contentType: publishContentTypeFor(platform, contentType, media) as string },
    payload: { hasText: true, mediaUrls: media },
  });
}

describe('PUB-RDY-1: generic posts with one media file on a no-text platform', () => {
  it('CRITICAL: an Instagram feed_post / post with one image is publishable (was refused as text)', () => {
    expect(validate('instagram', 'feed_post', [IMG]).ok).toBe(true);
    expect(validate('instagram', 'post', [IMG]).ok).toBe(true);
    expect(publishContentTypeFor('instagram', 'feed_post', [IMG])).toBe('image');
  });

  it('an Instagram feed_post with one video resolves to video', () => {
    expect(publishContentTypeFor('instagram', 'feed_post', [VID])).toBe('video');
    expect(validate('instagram', 'feed_post', [VID]).ok).toBe(true);
  });

  it('still refused: no media, several media (no IG carousel publishing), or a text-only type', () => {
    expect(validate('instagram', 'feed_post', []).ok).toBe(false);
    expect(validate('instagram', 'feed_post', [IMG, IMG]).ok).toBe(false);
    expect(validate('instagram', 'poll', [IMG]).ok).toBe(false);
  });

  it('CONTROL: platforms that support text keep the stored type (nothing that passed changes)', () => {
    for (const p of ['linkedin', 'x', 'facebook']) {
      expect(publishContentTypeFor(p, 'post', [IMG])).toBe('post');
      expect(publishContentTypeFor(p, 'feed_post', [IMG])).toBe('feed_post');
    }
  });

  it('CONTROL: specific types are never rewritten', () => {
    expect(publishContentTypeFor('instagram', 'reel', [VID])).toBe('reel');
    expect(publishContentTypeFor('instagram', 'carousel', [IMG, IMG])).toBe('carousel');
    expect(publishContentTypeFor('instagram', null, [IMG])).toBeNull();
  });
});
