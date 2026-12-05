/**
 * Sales Navigator RUN MONITOR (round 32, owner brief section 6 C3; Agent B). Presentational: the parent polls
 * GET /api/salesnav/extractions/:id and passes the view; this renders runMonitorModel's phase, reason and counts, the
 * remaining allowance (from setup.eligibility), and Resume / Cancel where the run allows them.
 *
 * An accepted request is never shown as success: "Request accepted - nothing has been read yet" until a page is read.
 */
import React from 'react';
import { buildMonitorModel, type MonitorRunInput } from './runMonitorModel';

const TONE: Record<string, string> = {
  completed: 'text-green-800', cancelled: 'text-gray-800', blocked: 'text-red-700', failed: 'text-red-700',
  outcome_unknown: 'text-red-700', needs_review: 'text-amber-800', not_started: 'text-gray-800',
};

export default function SalesNavRunMonitor({ run, allowance, accountRefusal, agreement, integration, providerAuthorisation, onResume, onCancel, children }: {
  run: MonitorRunInput;
  /** Remaining daily allowance (setup.eligibility.allowance); null = couldn't check. */
  allowance: { dailyLimit: number; remaining: number } | null | undefined;
  /** The live account refusal (setup.eligibility.readiness.account.refusal): words for a run the account gate closed. */
  accountRefusal?: string | null;
  /** A-1: the live agreement signal (setup.eligibility.signals.agreement): words for a run the agreement gate closed. */
  agreement?: string | null;
  /** G 1-1: the live tenant-flag / notice signal (setup.eligibility.signals.integration). */
  integration?: string | null;
  /** A-1: the live provider authorisation (setup.eligibility.signals.providerAuthorisation); absent = unknown. */
  providerAuthorisation?: { extension?: boolean; playwright?: boolean } | null;
  onResume: () => void;
  onCancel: () => void;
  /** The Control Tower's execution panel (engine choice / needs your action), rendered under the reason. */
  children?: React.ReactNode;
}) {
  const m = buildMonitorModel(run, { accountRefusal, agreement, integration, providerAuthorisation });
  return (
    <div className="space-y-3" data-testid="run-monitor" data-phase={m.phase}>
      <div>
        <p className={`text-sm font-semibold ${TONE[m.phase] ?? 'text-gray-900'}`} data-testid="run-phase">{m.title}</p>
        <p className="text-sm text-gray-800" data-testid="run-message">{m.detail}</p>
      </div>
      {children}
      <dl className="grid grid-cols-2 gap-2 text-sm text-gray-700 sm:grid-cols-3" data-testid="run-counts">
        {m.counts.map((c) => (
          <div key={c.key} data-count={c.key}><dt className="text-gray-500">{c.label}</dt><dd>{c.value}</dd></div>
        ))}
        <div data-count="remaining_allowance">
          <dt className="text-gray-500">Remaining allowance today</dt>
          <dd>{allowance ? `${allowance.remaining} of ${allowance.dailyLimit}` : "Unknown (couldn't check)"}</dd>
        </div>
      </dl>
      <div className="flex gap-2">
        {m.canResume && (
          <button type="button" onClick={onResume} className="rounded-lg border border-purple-600 px-3 py-1.5 text-sm text-purple-700">Resume</button>
        )}
        {m.canCancel && (
          <button type="button" onClick={onCancel} className="rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700">Cancel</button>
        )}
      </div>
    </div>
  );
}
