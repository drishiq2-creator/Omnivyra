/**
 * The platform keys that have a community adapter (platformAdapters/index.ts ADAPTER_MAP), as plain data.
 *
 * Kept in its own module so a reader that needs only the KEYS (suppressionService's channel allow-list, G-S item 3)
 * does not import every adapter. index.ts types ADAPTER_MAP as Record<PlatformAdapterKey, ...>, so the compiler
 * refuses a key added to one list and not the other.
 */
export const PLATFORM_ADAPTER_KEYS = [
  'linkedin',
  'twitter',
  'x',
  'youtube',
  'reddit',
  'whatsapp',
  'pinterest',
  'quora',
  'slack',
  'discord',
  'github',
  'stackoverflow',
  'producthunt',
  'threads',
  'tiktok',
] as const;

export type PlatformAdapterKey = typeof PLATFORM_ADAPTER_KEYS[number];
