/**
 * Pinterest Adapter
 * 
 * Publishes pins to Pinterest using the Pinterest API v5.
 * 
 * API Documentation: https://developers.pinterest.com/docs/api/v5/
 * 
 * Required OAuth Scopes:
 * - boards:read
 * - boards:write
 * - pins:read
 * - pins:write
 * 
 * To obtain credentials:
 * 1. Create app at https://developers.pinterest.com/apps/
 * 2. Get App ID and App Secret
 * 3. Configure redirect URI: {BASE_URL}/api/auth/pinterest/callback
 * 4. Request access to API (may require approval)
 * 
 * Environment Variables:
 * - PINTEREST_APP_ID
 * - PINTEREST_APP_SECRET
 * - USE_MOCK_PLATFORMS=true (for testing)
 */

import axios from 'axios';
import type { PublishResult } from './platformAdapterTypes';
import { formatContentForPlatform } from '../utils/contentFormatter';
import { config } from '@/config';
import { PipelineErrorCode } from '../../lib/shared/pipelineErrorCodes';

interface ScheduledPost {
  id: string;
  platform: string;
  content: string; // Pin description
  title?: string; // Pin title
  hashtags?: string[];
  media_urls?: string[]; // Image URLs (required)
  scheduled_for: string;
  publish_settings?: Record<string, any> | null; // generic per-platform options
}

interface SocialAccount {
  id: string;
  platform: string;
  platform_user_id: string; // Pinterest user ID
  username?: string;
}

interface Token {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
}

/**
 * Get or create Pinterest board
 * 
 * Pins must be associated with a board
 */
async function getOrCreateBoard(
  boardName: string,
  description: string,
  token: Token
): Promise<string> {
  // First, try to find existing board
  const boardsResponse = await axios.get('https://api.pinterest.com/v5/boards', {
    headers: {
      Authorization: `Bearer ${token.access_token}`,
    },
    params: {
      page_size: 25,
    },
  });

  const existingBoard = boardsResponse.data.items?.find(
    (board: any) => board.name === boardName
  );

  if (existingBoard) {
    return existingBoard.id;
  }

  // Create new board if not found
  const createResponse = await axios.post(
    'https://api.pinterest.com/v5/boards',
    {
      name: boardName,
      description: description,
      privacy: 'PUBLIC',
    },
    {
      headers: {
        Authorization: `Bearer ${token.access_token}`,
        'Content-Type': 'application/json',
      },
    }
  );

  return createResponse.data.id;
}

/**
 * Create a pin on Pinterest
 */
export async function publishToPinterest(
  post: ScheduledPost,
  account: SocialAccount,
  token: Token
): Promise<PublishResult> {
  // Use mock mode if enabled
  if (config.USE_MOCK_PLATFORMS === true) {
    console.log('🧪 MOCK MODE: Simulating Pinterest pin creation');
    return {
      success: true,
      platform_post_id: `mock_pinterest_${Date.now()}`,
      post_url: `https://www.pinterest.com/pin/mock_${Date.now()}`,
      published_at: new Date(),
    };
  }

  // EXT01 E1-b: this adapter builds ONE image pin from the first media URL. A
  // multi-image post used to publish only the first image and report success
  // (and used the second media URL as the pin's destination link). Multi-image pins are
  // not implemented here, so the honest outcome is a refusal, made BEFORE any
  // Pinterest API call so no board is looked up or created as a side effect.
  // Not retryable: retrying cannot add a flow that does not exist. Same code the
  // Instagram, Facebook, LinkedIn and X adapters return. No OAuth scope change.
  const mediaUrls = Array.isArray(post.media_urls)
    ? post.media_urls.filter((url): url is string => typeof url === 'string' && url.trim().length > 0)
    : [];
  if (mediaUrls.length > 1) {
    return {
      success: false,
      error: {
        code: PipelineErrorCode.MEDIA_WOULD_BE_STRIPPED,
        message:
          `This post has ${mediaUrls.length} media items, but Pinterest multi-image publishing is not ` +
          `implemented here; publishing would have posted only the first and dropped ${mediaUrls.length - 1}. ` +
          `Nothing was published. Split it into separate pins, or reduce it to a single image.`,
        retryable: false,
      },
    };
  }

  try {
    // Format content for Pinterest
    const formattedContent = formatContentForPlatform('pinterest', post.content, {
      hashtags: post.hashtags || [],
    });

    // Round-3 Phase 3: media-required check removed. Centralized validator in
    // publishToPlatform rejects no-media payloads upstream as MEDIA_REQUIRED.

    const pSettings = (post.publish_settings && typeof post.publish_settings === 'object'
      ? (post.publish_settings as any).pinterest : null) || {};
    const imageUrl = mediaUrls[0];
    // A STABLE board (configured name), not the per-post title — the old default
    // (post.title) spawned a new board for every pin.
    const boardName = String(pSettings.board_name || '').trim() || 'Marketing';
    const pinTitle = (post.title || formattedContent.text).substring(0, 100);
    const pinDescription = formattedContent.text;
    // Real destination link from the campaign settings only. A media URL is never
    // used as the pin's link (the old second-media-slot fallback published a pin
    // linking to another image).
    const destinationLink = String(pSettings.link || '').trim();

    // Get or create board
    const boardId = await getOrCreateBoard(boardName, 'Pins from Virality Platform', token);

    // Create pin
    const pinResponse = await axios.post(
      'https://api.pinterest.com/v5/pins',
      {
        board_id: boardId,
        media_source: {
          source_type: 'image_url',
          url: imageUrl,
        },
        title: pinTitle,
        description: pinDescription,
        link: destinationLink,
      },
      {
        headers: {
          Authorization: `Bearer ${token.access_token}`,
          'Content-Type': 'application/json',
        },
      }
    );

    const pinId = pinResponse.data.id;

    console.log('✅ Pinterest pin created successfully:', pinId);

    return {
      success: true,
      platform_post_id: pinId,
      post_url: `https://www.pinterest.com/pin/${pinId}`,
      published_at: new Date(),
    };
  } catch (error: any) {
    const errorDetails = error.response?.data || error.message;
    console.error('❌ Pinterest publish error:', errorDetails);

    // Handle specific Pinterest API errors
    let errorCode = 'API_ERROR';
    let retryable = false;

    if (error.response?.status === 401) {
      errorCode = 'AUTH_ERROR';
      retryable = true;
    } else if (error.response?.status === 403) {
      errorCode = 'PERMISSION_ERROR';
    } else if (error.response?.status === 429) {
      errorCode = 'RATE_LIMIT';
      retryable = true;
    } else if (error.response?.status >= 500) {
      retryable = true;
    }

    return {
      success: false,
      error: {
        code: errorCode,
        message: errorDetails?.message || error.message || 'Failed to create Pinterest pin',
        retryable,
      },
    };
  }
}
