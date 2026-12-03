import React from 'react';
import type { InboxSyncNotice } from '@/lib/engagement/inboxSyncNotice';

/**
 * Empty-queue notice for an inbox whose latest messages are not confirmed. Renders exactly what
 * deriveInboxSyncNotice says: no button when it offers no action (e.g. browser collection suspended and LinkedIn
 * not connected), and a disabled button while a check is really running.
 */
export function InboxSyncNoticeCard({
  notice,
  onAction,
}: {
  notice: InboxSyncNotice;
  onAction: () => void;
}) {
  return (
    <div
      className="mx-auto w-full max-w-sm rounded-2xl border border-amber-200 bg-amber-50 p-5 text-center"
      data-testid="inbox-sync-notice"
      data-kind={notice.kind}
    >
      <h3 className="text-base font-semibold text-amber-950">{notice.title}</h3>
      <p className="mt-2 text-sm leading-6 text-amber-900">{notice.description}</p>
      {notice.lines.length > 0 ? (
        <dl className="mt-3 space-y-1 text-left text-xs leading-5 text-amber-900">
          {notice.lines.map((line) => (
            <div key={line.key} data-testid={`inbox-sync-line-${line.key}`}>
              <dt className="inline font-semibold">{line.label}: </dt>
              <dd className="inline">{line.text}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {notice.action ? (
        <button
          type="button"
          onClick={onAction}
          disabled={notice.action.disabled}
          aria-busy={notice.action.busy}
          className="mt-4 rounded-full bg-amber-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-amber-800 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {notice.action.label}
        </button>
      ) : null}
    </div>
  );
}
