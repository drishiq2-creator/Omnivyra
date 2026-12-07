import React from 'react';
import { INBOX_SYNC_SUSPENDED_TITLE } from '@/lib/engagement/inboxSyncNotice';
import { ENGAGEMENT_SETTINGS_ANCHORS, engagementSettingsHref } from '@/lib/engagement/engagementPlatformSettings';

/**
 * Engagement redesign D7: the empty-list notice while browser collection is suspended (R-3) is ONE line plus a link
 * to the LinkedIn settings page, where the details and the official-API comment check now live. The statement itself
 * must stay: without it "suspended" would read as "nothing there".
 */
export const INBOX_SUSPENDED_LINE_TEXT = `${INBOX_SYNC_SUSPENDED_TITLE}, so new direct messages are not collected.`;

export function InboxSuspendedLine() {
  const href = engagementSettingsHref('linkedin', ENGAGEMENT_SETTINGS_ANCHORS.officialCheck) ?? '/settings/integrations/linkedin';
  return (
    <p
      className="mx-auto w-full max-w-sm rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-center text-sm text-amber-900"
      data-testid="inbox-sync-notice"
      data-kind="browser_collection_suspended"
    >
      {INBOX_SUSPENDED_LINE_TEXT}{' '}
      <a href={href} className="font-medium underline">LinkedIn settings</a>
    </p>
  );
}
