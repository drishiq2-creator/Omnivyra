import { notImplementedListeningConnector } from './types';

/**
 * instagram lead listening: NOT IMPLEMENTED. This file used to return a fixed fabricated post for every search
 * (PL-212). It now refuses with LISTENING_CONNECTOR_NOT_IMPLEMENTED (see types.ts) until a real, authorised
 * instagram source is built and reviewed.
 */
export const searchPosts = notImplementedListeningConnector('instagram');
