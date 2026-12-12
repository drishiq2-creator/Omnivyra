/**
 * Native-post engagement: the source registry (design v2.5 §6). SOCIAL-3E owns this file. Each platform owner sends
 * ONE registration line for its own source; nothing is registered until that source has passed its G. The
 * orchestrator (package 4a) is the only caller.
 */
import type { NativeEngagementSource, NativePlatform } from './types';
import { youtubeNativeSource } from './youtube';

const SOURCES: Partial<Record<NativePlatform, NativeEngagementSource>> = {
  // registration lines (one per platform, sent by its owner):
  youtube: youtubeNativeSource, // 5b f8f9ea39d (G YES) + 5b-pre meter 6146737a2 (G YES 2026-12-11)
};

/** The registered source for a platform, or null (the platform is not ingested natively). */
export function nativeSourceFor(platform: NativePlatform): NativeEngagementSource | null {
  return SOURCES[platform] ?? null;
}

/** Platforms with a registered native source. */
export function registeredNativePlatforms(): NativePlatform[] {
  return Object.keys(SOURCES) as NativePlatform[];
}
