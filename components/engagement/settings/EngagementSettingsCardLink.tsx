import React from 'react';
import { engagementSettingsHref } from '@/lib/engagement/engagementPlatformSettings';

/**
 * Owner 2026-12-07: a /social-platforms card links to its platform's Engagement settings page - only for the 7
 * in-scope platforms (engagementSettingsHref answers null for any other, and then nothing renders).
 */
export function EngagementSettingsCardLink({ platformKey, label }: { platformKey: string; label: string }) {
  const href = engagementSettingsHref(platformKey);
  if (!href) return null;
  return (
    <a
      href={href}
      aria-label={`${label} Engagement settings`}
      data-testid={`engagement-settings-link-${platformKey}`}
      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-200 text-gray-600 text-xs font-medium hover:bg-gray-50 transition-colors"
    >
      Engagement settings
    </a>
  );
}
