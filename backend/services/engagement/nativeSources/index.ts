/**
 * Native-post engagement: the source registry (design v2.5 §6). SOCIAL-3E owns this file. Each platform owner sends
 * ONE registration line for its own source; nothing is registered until that source has passed its G. The
 * orchestrator (package 4a) is the only caller.
 */
import type { CanonicalPlatform } from '../../../constants/platforms';
import type { NativeEngagementSource } from './types';

const SOURCES: Partial<Record<CanonicalPlatform, NativeEngagementSource>> = {
  // registration lines (one per platform, sent by its owner):
};

/** The registered source for a platform, or null (the platform is not ingested natively). */
export function nativeSourceFor(platform: CanonicalPlatform): NativeEngagementSource | null {
  return SOURCES[platform] ?? null;
}

/** Platforms with a registered native source. */
export function registeredNativePlatforms(): CanonicalPlatform[] {
  return Object.keys(SOURCES) as CanonicalPlatform[];
}
