import { notImplementedListeningConnector } from './types';

/**
 * hackernews lead listening: NOT IMPLEMENTED. This file used to return a fixed fabricated post for every search
 * (PL-212). It now refuses with LISTENING_CONNECTOR_NOT_IMPLEMENTED (see types.ts) until a real, authorised
 * hackernews source is built and reviewed.
 */
export const searchPosts = notImplementedListeningConnector('hackernews');
