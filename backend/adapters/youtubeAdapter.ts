/**
 * YouTube Adapter
 * 
 * Publishes videos to YouTube using the YouTube Data API v3.
 * 
 * IMPORTANT: YouTube posts are videos, not text posts!
 * This adapter uploads videos and creates video metadata.
 * 
 * API Documentation: https://developers.google.com/youtube/v3/docs/videos/insert
 * 
 * Required OAuth Scopes:
 * - https://www.googleapis.com/auth/youtube.upload
 * - https://www.googleapis.com/auth/youtube
 * 
 * To obtain credentials:
 * 1. Create Google Cloud project at https://console.cloud.google.com/
 * 2. Enable YouTube Data API v3
 * 3. Create OAuth 2.0 credentials (Web application)
 * 4. Configure redirect URI: {BASE_URL}/api/auth/youtube/callback
 * 5. Get Client ID and Client Secret
 * 
 * Environment Variables:
 * - YOUTUBE_CLIENT_ID
 * - YOUTUBE_CLIENT_SECRET
 * - USE_MOCK_PLATFORMS=true (for testing)
 * 
 * Note: YouTube videos require actual video file uploads.
 * For URL-based videos, you'll need to download and re-upload them.
 */

import axios from 'axios';
import type { PublishResult } from './platformAdapterTypes';
import { formatContentForPlatform } from '../utils/contentFormatter';
import { config } from '@/config';
import { generateBrandedYouTubeThumbnail, setYouTubeThumbnail } from './youtubeThumbnail';
import { resolveCoverBrand } from './mediaCover';

interface ScheduledPost {
  id: string;
  platform: string;
  content: string; // Video description
  title?: string; // Video title (required)
  hashtags?: string[];
  media_urls?: string[]; // Video file URLs (required)
  scheduled_for: string;
  youtube_privacy?: string | null; // 'public' | 'unlisted' | 'private' — per-video visibility
}

/** Coerce a stored visibility value into a valid YouTube privacyStatus. */
function resolveYouTubeVisibility(value: unknown): YouTubeVisibility {
  const v = String(value ?? '').trim().toLowerCase();
  return v === 'unlisted' || v === 'private' ? v : 'public';
}

interface SocialAccount {
  id: string;
  platform: string;
  platform_user_id: string; // YouTube Channel ID
  username?: string;
}

interface Token {
  access_token: string;
  token_type?: string;
}

/**
 * Turn a YouTube response that axios did NOT throw on into an error that still
 * carries the provider status.
 *
 * The resumable-upload calls pass `validateStatus: () => true`, so axios never
 * throws and a failure was re-raised as a bare `new Error(message)`. That error
 * has no `.response`, and publishToYouTube classifies purely on
 * `error.response?.status` — so EVERY upload-path failure, including 401 auth,
 * 403 quota and 400 validation, collapsed into YOUTUBE_API_ERROR with
 * retryable: true. A revoked token was retried forever, and a quota exhaustion
 * could never reach its own branch.
 */
function youTubeResponseError(
  response: { status: number; data?: any },
  fallback: string,
): Error {
  const error = new Error(response.data?.error?.message || fallback) as Error & {
    response?: { status: number; data?: any };
  };
  error.response = { status: response.status, data: response.data };
  return error;
}

/**
 * Is this a YouTube Data API quota rejection?
 *
 * YouTube reports quota exhaustion as HTTP 403 carrying
 * `error.errors[].reason = 'quotaExceeded'` — the literal this adapter already
 * checked for. Matching /quota/i over the reported reasons is a superset of
 * that same literal; no reason string this repo has no evidence for is guessed
 * at here.
 */
function isYouTubeQuotaError(error: any): boolean {
  if (error?.response?.status !== 403) return false;
  const reasons = error?.response?.data?.error?.errors;
  if (!Array.isArray(reasons)) return false;
  return reasons.some((entry: any) => /quota/i.test(String(entry?.reason ?? '')));
}

/**
 * YouTube watch hosts. Deliberately an explicit allow list with no
 * bare-domain/subdomain matching, mirroring PLATFORM_VIDEO_HOSTS and
 * hostMatchesPlatform() in backend/services/mediaUploadValidationService.ts —
 * the service that already recognises a platform link in media_urls, and that
 * documents the same "only trust an explicit allow list to avoid false
 * positives" rule.
 *
 * youtu.be is intentionally NOT here: it carries the id in the path, not in a
 * `v` parameter, so it needs a different extraction than this branch performs.
 * A youtu.be link therefore still takes the upload path (and fails there),
 * exactly as it did before — no behaviour is changed for it either way.
 */
const YOUTUBE_WATCH_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);

/**
 * Is media_urls[0] a link to a video that is ALREADY on YouTube (so the publish
 * is a metadata update), or a video file to upload?
 *
 * This was `videoUrl.match(/[?&]v=([^&]+)/)` — the presence of a `v=` query
 * parameter ANYWHERE in the URL, with no check that the URL is a YouTube URL at
 * all. Its own comment said "Extract video ID from YouTube URL" while doing no
 * such thing. A perfectly ordinary cache-busted or versioned media file
 * (`https://cdn.example.com/clip.mp4?v=3`) therefore matched, and instead of
 * being uploaded it was treated as YouTube video id "3": the adapter PUT the
 * post's title, description and privacyStatus at a video the channel does not
 * own. The real video was never uploaded, and the row died with
 * YOUTUBE_PERMISSION_DENIED ("Check that you have youtube.upload scope"),
 * naming a scope that was never the problem.
 *
 * That query strings on media URLs are ordinary here is not hypothetical: the
 * Instagram adapter carries an incident note about `…/clip.mp4?token=…`, and
 * xMedia's type regexes are all terminated `(?|#|$)` for the same reason.
 */
export function extractExistingYouTubeVideoId(mediaUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(String(mediaUrl ?? ''));
  } catch {
    return null;
  }
  if (!YOUTUBE_WATCH_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  const id = (parsed.searchParams.get('v') ?? '').trim();
  return id.length > 0 ? id : null;
}

/**
 * A publish failure whose outcome this adapter KNOWS, returned as-is by
 * publishToYouTube (no status-based reclassification).
 *
 * `delivery: 'not_sent'` is set only when no YouTube video can exist: the
 * failure happened before the upload's final byte was sent. A resumable upload
 * creates the video only when its last chunk completes.
 */
class YouTubePublishStepError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly delivery?: 'not_sent',
  ) {
    super(message);
    this.name = 'YouTubePublishStepError';
  }
}

/**
 * Upload tuning. The chunk size must be a multiple of 256 KiB (YouTube's
 * resumable-upload rule for every chunk but the last). The byte cap is the
 * limit the old fully-buffered download used; streaming lifts the memory reason
 * for it, but raising it is a product decision, not part of this change.
 * Exported mutable so tests can shorten retry delays. Production code never
 * writes it.
 */
export const youtubeUploadTuning = {
  chunkBytes: 8 * 1024 * 1024,
  maxVideoBytes: 1024 * 1024 * 1024,
  /** Delays before re-querying an interrupted chunk; its length is the retry count. */
  retryDelaysMs: [1000, 3000, 9000] as number[],
};

type MediaStream = AsyncIterable<Buffer | Uint8Array | string> & { destroy?: (e?: Error) => void };

/**
 * Open the video for reading WITHOUT buffering it. Every failure here happens
 * before any YouTube request, so it is a definite `not_sent`.
 */
async function openRemoteVideo(videoUrl: string): Promise<{ stream: MediaStream; contentType: string }> {
  if (!/^https?:\/\//i.test(videoUrl)) {
    throw new YouTubePublishStepError('YOUTUBE_MEDIA_FETCH_FAILED', 'YouTube upload expects an HTTP(S) video URL', false, 'not_sent');
  }
  // HARDEN-005 + SSRF (CT 12-10): videoUrl is user-controlled media. safeFetch
  // validates and DNS-pins the URL and RE-VALIDATES EVERY REDIRECT HOP. The old
  // assertUrlSafe + axios.get checked only the first URL, so a public URL that
  // redirected to an internal address was fetched and uploaded to YouTube.
  const { safeFetch } = await import('../../lib/security/safeFetch');
  const abort = new AbortController();
  const maxBytes = youtubeUploadTuning.maxVideoBytes;
  let response: Response;
  try {
    // Streamed, not buffered: the body is read chunk by chunk by
    // fixedSizeChunks, which also enforces maxBytes on the streamed size.
    // timeoutMs is undici's header wait and its idle time between body
    // chunks; it does not run while the reader is paused uploading a chunk.
    response = await safeFetch(videoUrl, { method: 'GET', signal: abort.signal }, { maxBytes, timeoutMs: 60_000 });
  } catch (error: any) {
    // Matched by name: the class may be absent where safeFetch is mocked.
    if (error?.name === 'SsrfBlockedError') {
      if (error.reason === 'response_too_large') {
        throw new YouTubePublishStepError('YOUTUBE_MEDIA_TOO_LARGE', `Video exceeds the ${maxBytes}-byte limit`, false, 'not_sent');
      }
      // The detail (reason + redacted target) goes to the server log only: the
      // user-facing message must not confirm which internal target was blocked.
      console.warn('[youtube] video download refused by the SSRF guard:', String(error?.message || error.reason).slice(0, 300));
      if (error.reason === 'dns_resolution_failed') {
        // A lookup failure is transient, not a blocked destination (CT G 12-10).
        throw new YouTubePublishStepError('YOUTUBE_MEDIA_FETCH_FAILED', 'Could not download the video: the media host could not be resolved', true, 'not_sent');
      }
      throw new YouTubePublishStepError('YOUTUBE_MEDIA_FETCH_FAILED', 'Video URL refused: blocked destination', false, 'not_sent');
    }
    throw new YouTubePublishStepError(
      'YOUTUBE_MEDIA_FETCH_FAILED',
      `Could not download the video: ${error?.message || 'download failed'}`,
      true,
      'not_sent',
    );
  }
  if (response.status < 200 || response.status >= 300) {
    // The status is the MEDIA host's, not YouTube's: it must not be read as a
    // YouTube 401/403/429 by the status classification below.
    abort.abort();
    throw new YouTubePublishStepError('YOUTUBE_MEDIA_FETCH_FAILED', `Could not download the video (HTTP ${response.status})`, true, 'not_sent');
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    abort.abort();
    throw new YouTubePublishStepError('YOUTUBE_MEDIA_TOO_LARGE', `Video is ${declared} bytes; the limit is ${maxBytes}`, false, 'not_sent');
  }
  const body = response.body as unknown as AsyncIterable<Uint8Array> | null;
  const stream: MediaStream = {
    [Symbol.asyncIterator]: () => (body ?? (async function* () { /* empty body */ })())[Symbol.asyncIterator](),
    // Aborting also ends a body whose reader is still locked mid-read.
    destroy: () => abort.abort(),
  };
  const rawContentType = response.headers.get('content-type');
  return {
    stream,
    contentType: rawContentType || 'application/octet-stream',
  };
}

/**
 * Cut a byte stream into fixed-size chunks, flagging the last one. Holds at
 * most two chunks: a full chunk is only yielded once more data proves it is
 * not the last (the last chunk must carry the total size in Content-Range).
 * Stream errors propagate; nothing final has been sent when they do.
 */
export async function* fixedSizeChunks(
  source: AsyncIterable<Buffer | Uint8Array | string>,
  chunkBytes: number,
  maxBytes: number,
): AsyncGenerator<{ data: Buffer; last: boolean }> {
  let parts: Buffer[] = [];
  let partsLen = 0;
  let pending: Buffer | null = null;
  let total = 0;
  try {
    for await (const piece of source) {
      let b = Buffer.isBuffer(piece) ? piece : Buffer.from(piece as any);
      total += b.length;
      if (total > maxBytes) {
        throw new YouTubePublishStepError('YOUTUBE_MEDIA_TOO_LARGE', `Video exceeds the ${maxBytes}-byte limit`, false, 'not_sent');
      }
      while (b.length > 0) {
        const take = Math.min(chunkBytes - partsLen, b.length);
        parts.push(b.subarray(0, take));
        partsLen += take;
        b = b.subarray(take);
        if (partsLen === chunkBytes) {
          if (pending) yield { data: pending, last: false };
          pending = Buffer.concat(parts, partsLen);
          parts = [];
          partsLen = 0;
        }
      }
    }
  } catch (error: any) {
    if (error instanceof YouTubePublishStepError) throw error;
    // The media download broke. The final chunk has not been sent (it is only
    // yielded after the stream ends), so no video exists.
    throw new YouTubePublishStepError(
      'YOUTUBE_MEDIA_FETCH_FAILED',
      `The video download failed part-way: ${String(error?.message || error).slice(0, 200)}`,
      true,
      'not_sent',
    );
  }
  const tail = partsLen > 0 ? Buffer.concat(parts, partsLen) : null;
  if (pending && tail) {
    yield { data: pending, last: false };
    yield { data: tail, last: true };
  } else if (pending) {
    yield { data: pending, last: true };
  } else if (tail) {
    yield { data: tail, last: true };
  } else {
    throw new YouTubePublishStepError('YOUTUBE_MEDIA_FETCH_FAILED', 'The video file is empty', false, 'not_sent');
  }
}

/** Bytes YouTube confirms it holds, from a 308 `Range: bytes=0-N` header (absent = none). */
export function confirmedBytesFrom308(headers: Record<string, unknown> | undefined): number | null {
  const raw = headers?.range ?? headers?.Range;
  if (raw === undefined || raw === null || raw === '') return 0;
  const m = /^bytes=0-(\d+)$/.exec(String(raw).trim());
  return m ? Number(m[1]) + 1 : null;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Upload video file to YouTube
 * 
 * YouTube video upload uses resumable upload protocol:
 * 1. Initialize upload session (get upload URL)
 * 2. Upload video in chunks
 * 3. Finalize upload
 * 4. Create video resource with metadata
 */
export type YouTubeVisibility = 'public' | 'unlisted' | 'private';

/**
 * Map the marketing content to a YouTube video category id (default 22, People
 * & Blogs). Keyword-driven from the title/description — leverages the generated
 * marketing copy instead of hardcoding a single category.
 */
export function resolveYouTubeCategoryId(text: string): string {
  const t = String(text || '').toLowerCase();
  const has = (...ws: string[]) => ws.some((w) => t.includes(w));
  if (has('how to', 'how-to', 'tutorial', 'guide', 'learn', 'course', 'lesson', 'training', 'education', 'explain')) return '27'; // Education
  if (has('software', ' app', 'ai ', 'tech', 'saas', 'developer', 'coding', 'data', 'automation', 'gadget', 'platform')) return '28'; // Science & Technology
  if (has('news', 'announce', 'launch', 'report', 'update')) return '25'; // News & Politics
  if (has('entertain', 'comedy', 'funny', 'story time')) return '24'; // Entertainment
  return '22'; // People & Blogs — marketing/business/brand content fits here on YT
}

/** Build YouTube tags from hashtags + salient title words (deduped, max 50). */
export function buildYouTubeTags(hashtags: string[] | undefined, title: string): string[] {
  const fromHashtags = (hashtags || []).map((h) => String(h).replace(/^#/, '').trim()).filter(Boolean);
  const fromTitle = String(title || '')
    .toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 3);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of [...fromHashtags, ...fromTitle]) {
    const key = tag.toLowerCase();
    if (!seen.has(key)) { seen.add(key); out.push(tag); }
    if (out.length >= 50) break;
  }
  return out;
}

async function uploadVideoToYouTube(
  videoUrl: string,
  title: string,
  description: string,
  tags: string[],
  channelId: string,
  token: Token,
  categoryId: string = '22',
  privacyStatus: YouTubeVisibility = 'public',
): Promise<string> {
  const { stream, contentType } = await openRemoteVideo(videoUrl);
  try {
    return await uploadOpenedVideo(stream, contentType, title, description, tags, token, categoryId, privacyStatus);
  } finally {
    // Stop the download if the upload ended early (refusal, interruption).
    try { stream.destroy?.(); } catch { /* already closed */ }
  }
}

/** YouTube statuses publishToYouTube maps to a definite (no-video) code. */
const DEFINITE_YOUTUBE_STATUSES = new Set([400, 401, 403, 429]);

/**
 * Send one chunk of a resumable upload, resuming on 308 and querying the
 * session after an interruption. Returns the video id when YouTube reports
 * the upload complete, or null when YouTube holds the whole chunk and more
 * chunks follow.
 *
 * Outcome rules:
 *  - The video exists only once the LAST chunk completes. A failure on any
 *    earlier chunk is definite: `not_sent`.
 *  - After an interrupted request (network error, 408, 5xx) the session is
 *    queried (`Content-Range: bytes * /total`) BEFORE anything is re-sent. So
 *    a final chunk that YouTube in fact completed is collected as a success,
 *    never uploaded twice.
 *  - A final chunk whose outcome cannot be established is
 *    YOUTUBE_UPLOAD_OUTCOME_UNKNOWN: ambiguous in publishOutcome, never re-sent.
 */
async function sendUploadChunk(
  uploadUrl: string,
  token: Token,
  contentType: string,
  data: Buffer,
  start: number,
  last: boolean,
): Promise<string | null> {
  const end = start + data.length; // exclusive
  const total = last ? String(end) : '*';
  const delays = youtubeUploadTuning.retryDelaysMs;
  let confirmed = start;
  let failures = 0;
  let needQuery = false;
  // Sticky (G B1): once the FINAL chunk may have reached YouTube (a transport
  // error, 408 or 5xx after sending it), the video may exist. From then on only
  // a 2xx with an id, or a 308 proving bytes are still missing, is an answer;
  // anything else (incl. a readable 4xx to the status query) is unknown.
  // INTENDED conservative case (G 12-09): a lost final send, then a partial
  // 308 (which proved no video at that moment), then a readable 4xx is still
  // UNKNOWN. The flag is never cleared: the 4xx says nothing about whether a
  // later byte range completed the upload.
  let finalMayBeSent = false;

  const unknown = (why: string) => new YouTubePublishStepError(
    'YOUTUBE_UPLOAD_OUTCOME_UNKNOWN',
    `The final part of the YouTube upload may have completed, but YouTube did not confirm it (${why}). The video may exist; it is not uploaded again automatically.`,
    false,
  );
  const interrupted = (why: string) => (last
    ? new YouTubePublishStepError(
      'YOUTUBE_UPLOAD_OUTCOME_UNKNOWN',
      `The final part of the YouTube upload was interrupted (${why}) and YouTube did not confirm the result. The video may exist; it is not uploaded again automatically.`,
      false,
    )
    : new YouTubePublishStepError(
      'YOUTUBE_UPLOAD_INTERRUPTED',
      `The YouTube upload was interrupted before it completed (${why}). No video was created.`,
      true,
      'not_sent',
    ));
  const backOff = async (why: string) => {
    if (failures >= delays.length) throw interrupted(why);
    await sleep(delays[failures]);
    failures += 1;
  };

  while (true) {
    let response: any = null;
    try {
      response = needQuery
        // ssrf-ok: uploadUrl returned by the YouTube resumable-upload API (trusted platform response)
        ? await axios.put(uploadUrl, Buffer.alloc(0), {
          headers: {
            Authorization: `Bearer ${token.access_token}`,
            'Content-Length': '0',
            'Content-Range': `bytes */${total}`,
          },
          validateStatus: () => true,
        })
        // ssrf-ok: uploadUrl returned by the YouTube resumable-upload API (trusted platform response)
        : await axios.put(uploadUrl, data.subarray(confirmed - start), {
          headers: {
            Authorization: `Bearer ${token.access_token}`,
            'Content-Length': String(end - confirmed),
            'Content-Type': contentType,
            'Content-Range': `bytes ${confirmed}-${end - 1}/${total}`,
          },
          maxContentLength: Infinity,
          maxBodyLength: Infinity,
          validateStatus: () => true,
        });
    } catch (error: any) {
      // Transport failure: the request may or may not have reached YouTube.
      if (last) finalMayBeSent = true;
      await backOff(`network error: ${String(error?.message || error).slice(0, 120)}`);
      needQuery = true;
      continue;
    }

    const status = Number(response?.status);
    if (status === 408 || status >= 500) {
      if (last) finalMayBeSent = true;
      await backOff(`HTTP ${status}`);
      needQuery = true;
      continue;
    }
    if (status === 200 || status === 201) {
      const id = response?.data?.id;
      if (typeof id === 'string' && id) return id;
      throw new YouTubePublishStepError(
        'YOUTUBE_UPLOAD_OUTCOME_UNKNOWN',
        'YouTube reported the upload complete but returned no video id. The video may exist; it is not uploaded again automatically.',
        false,
      );
    }
    if (status === 308) {
      // 308 = the upload is NOT complete, so no video exists yet.
      const held = confirmedBytesFrom308(response?.headers);
      if (held === null || held < start || held > end) {
        // After a possibly-sent final chunk an unusable position proves nothing.
        if (finalMayBeSent) throw unknown(`unusable upload position ${String(response?.headers?.range ?? 'none')}`);
        throw new YouTubePublishStepError(
          'YOUTUBE_UPLOAD_INTERRUPTED',
          `YouTube reported an upload position (${String(response?.headers?.range ?? 'none')}) this upload cannot resume from. No video was created.`,
          true,
          'not_sent',
        );
      }
      if (held === end && !last) return null;
      if (held === end) {
        // G B2: YouTube holds EVERY byte of the upload. Whether it finalises a
        // video from them is not ours to know, so this is never "not created".
        throw unknown('YouTube holds every byte but reported the upload incomplete');
      }
      if (!needQuery && held <= confirmed) await backOff('no upload progress');
      // Here held < end: YouTube proves bytes are missing, so no video exists
      // yet and resending the missing tail is safe.
      confirmed = held;
      needQuery = false;
      continue;
    }
    // G B1: after a possibly-sent final chunk, a refusal (even a readable 4xx
    // to the status query) does not prove the video was not created.
    if (finalMayBeSent) throw unknown(`HTTP ${status} after an unconfirmed final send`);
    // A readable refusal to a first send. A mapped status keeps its own (definite) code.
    if (DEFINITE_YOUTUBE_STATUSES.has(status) || last) {
      throw youTubeResponseError(response, 'YouTube upload failed');
    }
    throw new YouTubePublishStepError(
      'YOUTUBE_UPLOAD_INTERRUPTED',
      `YouTube refused part of the upload (HTTP ${status}). No video was created.`,
      true,
      'not_sent',
    );
  }
}

async function uploadOpenedVideo(
  stream: MediaStream,
  contentType: string,
  title: string,
  description: string,
  tags: string[],
  token: Token,
  categoryId: string,
  privacyStatus: YouTubeVisibility,
): Promise<string> {
  const videoMetadata = {
    snippet: {
      title,
      description,
      tags: tags.slice(0, 50), // YouTube max 50 tags
      categoryId,
      defaultLanguage: 'en',
      defaultAudioLanguage: 'en',
    },
    status: {
      privacyStatus,
      selfDeclaredMadeForKids: false,
    },
  };

  const initiateResponse = await axios.post(
    'https://www.googleapis.com/upload/youtube/v3/videos',
    videoMetadata,
    {
      params: {
        uploadType: 'resumable',
        part: 'snippet,status',
      },
      headers: {
        Authorization: `Bearer ${token.access_token}`,
        'Content-Type': 'application/json; charset=UTF-8',
        // No X-Upload-Content-Length: the size is only known once the stream
        // ends, and the final chunk's Content-Range carries it.
        'X-Upload-Content-Type': contentType,
      },
      validateStatus: () => true,
    }
  );

  const uploadUrl = initiateResponse.headers?.location as string | undefined;
  if (!uploadUrl) {
    throw youTubeResponseError(initiateResponse, 'Failed to initialize YouTube upload session');
  }

  // Stream the file in fixed-size chunks; at most two chunks are in memory.
  let offset = 0;
  for await (const chunk of fixedSizeChunks(stream, youtubeUploadTuning.chunkBytes, youtubeUploadTuning.maxVideoBytes)) {
    const videoId = await sendUploadChunk(uploadUrl, token, contentType, chunk.data, offset, chunk.last);
    if (videoId) return videoId;
    if (chunk.last) break;
    offset += chunk.data.length;
  }
  // Unreachable: the last chunk either returns an id or throws.
  throw new YouTubePublishStepError(
    'YOUTUBE_UPLOAD_OUTCOME_UNKNOWN',
    'The YouTube upload ended without a result. The video may exist; it is not uploaded again automatically.',
    false,
  );
}

/**
 * Publish video to YouTube
 * 
 * YouTube posts are videos, so media_urls[0] must be a video file
 */
/**
 * Split a YouTube variant into an SEO title + structured description. The
 * variant prompt emits "TITLE\n\nDESCRIPTION"; the first line is treated as the
 * title only when it's short and followed by a body. Falls back to the post's
 * own title (and the whole content as the description) otherwise.
 */
export function splitYouTubeContent(raw: string, fallbackTitle: string): { title: string; description: string } {
  const text = String(raw || '').trim();
  const fallback = String(fallbackTitle || '').trim();
  const nlIdx = text.indexOf('\n');
  if (nlIdx > 0) {
    const firstLine = text.slice(0, nlIdx).trim();
    const rest = text.slice(nlIdx).replace(/^\s+/, '');
    if (firstLine.length > 0 && firstLine.length <= 100 && rest.length > 0) {
      return { title: firstLine.replace(/^#+\s*/, ''), description: rest };
    }
  }
  return { title: fallback || text.slice(0, 100), description: text };
}

export async function publishToYouTube(
  post: ScheduledPost,
  account: SocialAccount,
  token: Token
): Promise<PublishResult> {
  // Use mock mode if enabled
  if (config.USE_MOCK_PLATFORMS === true) {
    console.log('🧪 MOCK MODE: Simulating YouTube video upload');
    return {
      success: true,
      platform_post_id: `mock_youtube_${Date.now()}`,
      post_url: `https://www.youtube.com/watch?v=mock_${Date.now()}`,
      published_at: new Date(),
    };
  }

  try {
    // Round-3 Phase 3: media-required check removed. Centralized validator in
    // publishToPlatform rejects no-media payloads upstream as MEDIA_REQUIRED.

    // Split the YouTube variant into an SEO title + structured description
    // (the variant prompt emits "TITLE\n\nDESCRIPTION"; falls back to post.title).
    const ytParsed = splitYouTubeContent(post.content, post.title || '');

    // YouTube requires a title
    if (!ytParsed.title || ytParsed.title.trim().length === 0) {
      return {
        success: false,
        error: {
          code: 'YOUTUBE_NO_TITLE',
          message: 'YouTube videos require a title',
          retryable: false,
        },
      };
    }

    // Format the DESCRIPTION portion automatically for YouTube
    const formatted = formatContentForPlatform(ytParsed.description, 'youtube', {
      hashtags: post.hashtags,
      mediaUrls: post.media_urls,
    });

    // Log warnings
    if (formatted.warnings.length > 0) {
      console.warn('⚠️ YouTube content formatting warnings:', formatted.warnings);
    }

    // Build description
    let description = formatted.text;
    
    // Add hashtags to description (YouTube supports them)
    if (formatted.hashtags.length > 0) {
      description += '\n\n' + formatted.hashtags.join(' ');
    }

    // Build video title (YouTube max 100 chars) from the parsed SEO title
    let videoTitle = ytParsed.title;
    if (videoTitle.length > 100) {
      videoTitle = videoTitle.substring(0, 97) + '...';
    }

    // Derive YouTube fields from the marketing content instead of hardcoding:
    // a keyword-mapped category, and richer tags (hashtags + title keywords).
    const categoryId = resolveYouTubeCategoryId(`${videoTitle} ${formatted.text}`);
    const tags = buildYouTubeTags(post.hashtags, videoTitle);
    // Per-video visibility from the user's choice (falls back to 'public').
    const privacyStatus: YouTubeVisibility = resolveYouTubeVisibility(post.youtube_privacy);

    const videoUrl = post.media_urls[0];
    // YT-3: a link to a video that is ALREADY on YouTube is refused, before any
    // request. This used to PUT the post's title, description and privacy over
    // that existing video (silently rewriting a live video, possibly flipping it
    // public or private) and report the rewrite as a NEW publish with the old
    // video's id. Omnivyra publishes new videos only; owner decision (via CT-38,
    // 2026-12-09): refuse, with no "update existing video" result.
    // Only a genuine YouTube watch URL counts — see extractExistingYouTubeVideoId.
    if (extractExistingYouTubeVideoId(videoUrl)) {
      return {
        success: false,
        error: {
          code: 'YOUTUBE_EXISTING_VIDEO_REFUSED',
          message: 'This post links to a video that is already on YouTube. Omnivyra uploads new videos only and does not change existing ones. Attach the video file instead.',
          retryable: false,
          delivery: 'not_sent',
        },
      };
    }

    const uploadedVideoId = await uploadVideoToYouTube(
      videoUrl,
      videoTitle,
      description.substring(0, 5000),
      tags,
      account.platform_user_id,
      token,
      categoryId,
      privacyStatus,
    );

    // Best-effort branded custom thumbnail — deterministic (clean title text),
    // and fully non-fatal: any failure leaves YouTube's auto thumbnail.
    try {
      const brand = await resolveCoverBrand((account as { company_id?: unknown }).company_id, account.username);
      const thumb = await generateBrandedYouTubeThumbnail(videoTitle, brand);
      if (thumb) await setYouTubeThumbnail(uploadedVideoId, thumb, token.access_token);
    } catch { /* non-fatal — video already published */ }

    return {
      success: true,
      platform_post_id: uploadedVideoId,
      post_url: `https://www.youtube.com/watch?v=${uploadedVideoId}`,
      published_at: new Date(),
    };
  } catch (error: any) {
    // A step that already knows its outcome (media fetch, interrupted or
    // unconfirmed upload) is returned as-is, never reclassified by status.
    if (error instanceof YouTubePublishStepError) {
      console.error('YouTube publish step failed:', error.code, error.message);
      return {
        success: false,
        error: {
          code: error.code,
          message: error.message,
          retryable: error.retryable,
          ...(error.delivery ? { delivery: error.delivery } : {}),
        },
      };
    }
    console.error('YouTube API error:', error.response?.data || error.message);

    // Handle specific YouTube API errors
    if (error.response?.status === 401) {
      return {
        success: false,
        error: {
          code: 'YOUTUBE_UNAUTHORIZED',
          message: 'Token expired or invalid. Please reconnect YouTube account.',
          retryable: false,
        },
      };
    }

    // Quota is checked BEFORE the generic 403. YouTube reports quota
    // exhaustion as a 403, so the generic branch below used to return first and
    // the quota branch that came after it was unreachable dead code. The
    // consequences were both wrong: a temporary, self-healing condition was
    // reported as a permanent permission failure with retryable: false, and the
    // message sent the operator to check the youtube.upload scope when no scope
    // was missing.
    if (isYouTubeQuotaError(error)) {
      return {
        success: false,
        error: {
          code: 'YOUTUBE_QUOTA_EXCEEDED',
          message: 'YouTube API quota exceeded. The daily quota resets at midnight Pacific Time; retry after that, or request a quota increase.',
          retryable: true,
        },
      };
    }

    if (error.response?.status === 403) {
      const errorData = error.response?.data?.error || {};
      return {
        success: false,
        error: {
          code: 'YOUTUBE_PERMISSION_DENIED',
          message: `Permission denied: ${errorData.message || 'Insufficient permissions'}. Check that you have youtube.upload scope.`,
          retryable: false,
        },
      };
    }

    if (error.response?.status === 429) {
      return {
        success: false,
        error: {
          code: 'YOUTUBE_RATE_LIMIT',
          message: 'Rate limit exceeded. Please try again later.',
          retryable: true,
        },
      };
    }

    // Handle validation errors
    if (error.response?.status === 400) {
      const errorData = error.response?.data?.error || {};
      return {
        success: false,
        error: {
          code: 'YOUTUBE_VALIDATION_ERROR',
          message: errorData.message || 'Invalid video content or metadata',
          retryable: false,
        },
      };
    }

    return {
      success: false,
      error: {
        code: 'YOUTUBE_API_ERROR',
        message: error.response?.data?.error?.message || error.message,
        retryable: true,
      },
    };
  }
}
