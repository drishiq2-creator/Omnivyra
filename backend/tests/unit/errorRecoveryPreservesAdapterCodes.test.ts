/**
 * G pass (b) item 6 (2026-12-09): categorizeError re-labelled structured adapter refusals from substrings: a story
 * refusal whose message mentions "media"/"image" became LINKEDIN_MEDIA_ERROR (retryable), losing the real code and
 * reason. The new codes (FORMAT_NOT_PUBLISHABLE, PLATFORM_PUBLISH_UNSUPPORTED, PINTEREST_MULTI_IMAGE_UNSUPPORTED,
 * and X_CREDITS_EXHAUSTED) keep their code and message and are never retryable. Pure function, no I/O.
 */
import { categorizeError } from '../../services/errorRecoveryService';

describe('categorizeError preserves structured adapter codes', () => {
  it.each([
    ['linkedin', 'FORMAT_NOT_PUBLISHABLE', 'A story with an image cannot be published to LinkedIn; nothing was sent.'],
    ['linkedin', 'PLATFORM_PUBLISH_UNSUPPORTED', 'Story media is not supported by this platform adapter.'],
    ['pinterest', 'PINTEREST_MULTI_IMAGE_UNSUPPORTED', 'Pinterest pins take one image; this post has 3 images.'],
    ['x', 'X_CREDITS_EXHAUSTED', 'X refused the media upload: the X API credits are exhausted.'],
  ])('CRITICAL: %s %s keeps its code and message, not retryable', (platform, code, message) => {
    const r = categorizeError(platform, { code, message, retryable: false });
    expect(r).toMatchObject({ code, message, user_message: message, retryable: false });
  });

  it('CONTROL: an unstructured LinkedIn media error is still categorised as before', () => {
    expect(categorizeError('linkedin', { message: 'image too large' })).toMatchObject({ code: 'LINKEDIN_MEDIA_ERROR' });
  });
  it('CONTROL: an unknown code is not preserved (the existing categorisation applies)', () => {
    expect(categorizeError('linkedin', { code: 'SOMETHING_ELSE', message: 'media upload failed' }).code).toBe('LINKEDIN_MEDIA_ERROR');
  });
});
