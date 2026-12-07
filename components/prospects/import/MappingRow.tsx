/**
 * One row of the mapping review table: a source column, the AI-proposed destination, its evidence-based
 * confidence, what the tenant must still do, and a short explanation.
 *
 * ─── CORRECTION IS LOCAL, ALWAYS ──────────────────────────────────────────
 * Changing the `<select>` raises `onChange` and nothing else. The wizard holds the parsed rows, so the preview
 * and the validation counts recompute from memory. No upload, no re-parse, no round trip.
 *
 * ─── THE OPTIONS COME FROM THE SERVER ─────────────────────────────────────
 * `allowedTargets` is supplied by the proposal endpoint, so the browser cannot offer a destination the server
 * would refuse. A destination the contract cannot carry is shown disabled WITH ITS REASON.
 *
 * ─── CONFIDENCE IS EVIDENCE, AND NEVER COLOUR ALONE ───────────────────────
 * The percentage and band come from `columnConfidence` (lib/prospects/import/mappingConfidence.ts): computed
 * from the engine's deterministic evidence, never from a model's opinion of itself. Every band has an icon AND
 * a text label. A governance (opt-out / restriction) row always asks for an explicit confirmation of its
 * meaning, scope and value interpretation, whatever the confidence; it never offers "Ignore".
 */

import React from 'react';
import { AlertTriangle, CheckCircle2, CircleDashed, HelpCircle, Layers, ShieldAlert, XCircle } from 'lucide-react';
import type { AllowedTargetView, FieldMappingProposalView } from '@/lib/prospects/import/types';
import { RESTRICTION_SCOPE, type ColumnConfidence, type ConfidenceBand } from '@/lib/prospects/import/mappingConfidence';
import { isContactPreferenceField } from '@/lib/leadIngestion/contactPreferenceKeys';

export const IGNORE_VALUE = '__ignore__';

const BAND_PRESENTATION: Record<ConfidenceBand, { className: string; icon: React.ComponentType<{ className?: string }> }> = {
  green: { className: 'bg-emerald-100 text-emerald-800', icon: CheckCircle2 },
  amber: { className: 'bg-amber-100 text-amber-800', icon: AlertTriangle },
  red: { className: 'bg-rose-100 text-rose-800', icon: XCircle },
  review: { className: 'bg-rose-100 text-rose-800', icon: HelpCircle },
  none: { className: 'bg-gray-100 text-gray-600', icon: CircleDashed },
};

export default function MappingRow({
  proposal,
  allowedTargets,
  selected,
  samples,
  blockedReason,
  keepAsNote,
  ignoreRefusedReason = null,
  confidence,
  answered = false,
  governanceConfirmed = false,
  decidedByUser,
  needsAction: needsActionProp,
  blocked = false,
  onChange,
  onKeepAsNoteChange,
  onConfirm,
  onGovernanceConfirm,
}: {
  proposal: FieldMappingProposalView;
  allowedTargets: readonly AllowedTargetView[];
  /** The tenant's effective choice: a target key, or `null` for ignore. */
  selected: string | null;
  samples: readonly string[];
  /** Set when the chosen destination cannot be submitted. */
  blockedReason: string | null;
  keepAsNote: boolean;
  /**
   * Owner UAT 5: set for an opt-out heading column. "Ignore this column" and "keep as a note" are then NOT
   * offered - the guard would refuse either - and this reason is shown instead.
   */
  ignoreRefusedReason?: string | null;
  /** The evidence-based confidence of the AI's suggestion for this column. */
  confidence?: ColumnConfidence;
  /** The tenant has explicitly decided this column. */
  answered?: boolean;
  /** Governance: the tenant confirmed the meaning of the CURRENT restriction destination. */
  governanceConfirmed?: boolean;
  /**
   * Owner brief §6 - ONE authoritative confirmation state, computed by the wizard (never re-derived here):
   * the tenant decided this column, and whether it still needs their action.
   */
  decidedByUser?: boolean;
  needsAction?: boolean;
  /** G-2 F-4: an opt-out block or an unsubmittable destination holds this column back (part of THE state). */
  blocked?: boolean;
  onChange: (target: string | null) => void;
  onKeepAsNoteChange: (keep: boolean) => void;
  /** Accept the current destination (or leaving the column out) as the tenant's decision. */
  onConfirm?: () => void;
  onGovernanceConfirm?: (confirmed: boolean) => void;
}) {
  const contactTargets = allowedTargets.filter((t) => t.entity === 'contact');
  const companyTargets = allowedTargets.filter((t) => t.entity === 'company');
  const labelFor = (key: string) => allowedTargets.find((t) => t.key === key)?.label ?? key;

  const option = (target: AllowedTargetView) => (
    <option key={target.key} value={target.key} disabled={!target.submittable}>
      {target.label}
      {target.submittable ? '' : ' — not importable yet'}
    </option>
  );

  const isIgnored = selected === null;
  const suggested = proposal.candidate?.target ?? null;
  const overridden = selected !== suggested;
  // Owner brief §4: "AI" only when a model actually voted for the suggestion (the same test the confidence engine
  // uses: evidence 'model_vote'); a template or column-name suggestion is never called an AI suggestion.
  const suggestionSource = (proposal.candidate?.evidence ?? []).includes('model_vote')
    ? 'the AI suggestion'
    : proposal.provenance === 'approved_profile' ? 'your saved template' : 'the suggestion';
  const band = confidence?.band ?? 'none';
  const presentation = BAND_PRESENTATION[band];
  const BandIcon = presentation.icon;
  const governance = confidence?.governance === true;
  const isRestriction = selected !== null && isContactPreferenceField(selected);
  const needsAction = needsActionProp
    ?? (confidence?.requiresDecision === true && (governance ? !(isRestriction && governanceConfirmed) : !answered));
  const userDecided = decidedByUser ?? (governance ? isRestriction && governanceConfirmed : false);
  const percentText = confidence?.percent !== null && confidence?.percent !== undefined ? `${confidence.percent}%` : '—';
  // RED / review rows show the engine's other candidates as one-click choices.
  const alternatives = (band === 'red' || band === 'review' || band === 'amber')
    ? [suggested, ...proposal.alternatives.map((a) => a.target)].filter((t): t is string => t !== null && t !== selected)
    : [];

  return (
    <tr
      className="border-b border-gray-100 align-top last:border-0"
      data-testid={`mapping-row-${proposal.sourceField}`}
      data-band={band}
      data-governance={governance ? 'true' : 'false'}
      data-needs-action={needsAction ? 'true' : 'false'}
    >
      {/* CSV column + samples */}
      <td className="py-3 pr-3">
        <p className="font-medium text-gray-900">{proposal.sourceField}</p>
        {samples.length > 0 ? (
          <p className="mt-0.5 max-w-[14rem] truncate text-xs text-gray-400" title={samples.join(' · ')}>
            {samples.slice(0, 3).join(' · ')}
          </p>
        ) : (
          <p className="mt-0.5 text-xs text-gray-400">No values in this column</p>
        )}
      </td>

      {/* Destination (override) */}
      <td className="py-3 pr-3">
        <label className="sr-only" htmlFor={`target-${proposal.sourceField}`}>
          Destination for {proposal.sourceField}
        </label>
        <select
          id={`target-${proposal.sourceField}`}
          className={`w-full min-w-[11rem] rounded-lg border px-2 py-1.5 text-sm ${
            blockedReason
              ? 'border-rose-300 bg-rose-50 text-rose-800'
              : isIgnored
                ? 'border-gray-200 bg-gray-50 text-gray-500'
                : 'border-gray-300 bg-white text-gray-900'
          }`}
          value={selected === null ? IGNORE_VALUE : selected}
          onChange={(e) => onChange(e.target.value === IGNORE_VALUE ? null : e.target.value)}
        >
          {ignoreRefusedReason === null ? (
            <option value={IGNORE_VALUE}>Ignore this column</option>
          ) : isIgnored ? (
            // Shown only as the current (unanswered) state; it cannot be chosen.
            <option value={IGNORE_VALUE} disabled>
              Choose an opt-out destination
            </option>
          ) : null}
          <optgroup label="About the person">{contactTargets.map(option)}</optgroup>
          <optgroup label="About their employer">{companyTargets.map(option)}</optgroup>
        </select>

        {alternatives.length > 0 ? (
          <div className="mt-1 flex flex-wrap gap-1" data-testid={`alternatives-${proposal.sourceField}`}>
            {alternatives.slice(0, 3).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => onChange(t)}
                className="rounded-full border border-gray-300 px-2 py-0.5 text-xs text-gray-700 hover:bg-gray-50"
              >
                Use {labelFor(t)}
              </button>
            ))}
          </div>
        ) : null}

        {blockedReason ? (
          <p role="alert" className="mt-1 text-xs font-medium text-rose-600">
            {blockedReason}
          </p>
        ) : null}

        {ignoreRefusedReason !== null && !isRestriction ? (
          <p className="mt-1 text-xs text-rose-700" data-testid={`ignore-refused-${proposal.sourceField}`}>
            {ignoreRefusedReason}
          </p>
        ) : null}

        {isIgnored && ignoreRefusedReason === null ? (
          <label className="mt-2 flex items-center gap-2 text-xs text-gray-600">
            <input type="checkbox" checked={keepAsNote} onChange={(e) => onKeepAsNoteChange(e.target.checked)} />
            Keep the values as a note
          </label>
        ) : null}
      </td>

      {/* Confidence + band (icon AND text) */}
      <td className="py-3 pr-3">
        {userDecided ? (
          // The tenant's decision is the status now; the AI's original confidence is kept, separately.
          <span className="block text-xs text-gray-500" data-testid={`confidence-${proposal.sourceField}`}>
            {/* G-2 F-3: the % is evidence-based; "AI" is never claimed for it. */}
            Original confidence: {percentText}
          </span>
        ) : (
          <>
            <span className="block text-sm font-semibold text-gray-900" data-testid={`confidence-${proposal.sourceField}`}>
              {percentText}
            </span>
            <span
              className={`mt-1 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold ${presentation.className}`}
              data-testid={`band-${proposal.sourceField}`}
            >
              <BandIcon className="h-3 w-3" aria-hidden="true" />
              {confidence?.label ?? 'No match - not imported'}
            </span>
          </>
        )}
        {governance ? (
          <span className="mt-1 flex items-center gap-1 text-xs font-semibold text-rose-800">
            <ShieldAlert className="h-3 w-3" aria-hidden="true" />
            Opt-out: confirm meaning
          </span>
        ) : null}
        {confidence?.template ? (
          <span className="mt-1 flex items-center gap-1 text-xs text-emerald-800" data-testid={`template-${proposal.sourceField}`}>
            <Layers className="h-3 w-3" aria-hidden="true" />
            From your approved template
          </span>
        ) : null}
      </td>

      {/* What the tenant must do */}
      <td className="py-3 pr-3 text-xs">
        {userDecided ? (
          <span
            className="mb-1 inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 font-semibold text-emerald-800"
            data-testid={`decision-${proposal.sourceField}`}
          >
            <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
            User confirmed{isIgnored && keepAsNote ? ' - kept as a note' : ''}{overridden ? ` (changed from ${suggestionSource})` : ''}
          </span>
        ) : null}
        {governance && isRestriction && onGovernanceConfirm ? (
          <label className="flex items-start gap-2 text-rose-900">
            <input
              type="checkbox"
              className="mt-0.5"
              aria-label={`Confirm the meaning of ${proposal.sourceField}`}
              checked={governanceConfirmed}
              onChange={(e) => onGovernanceConfirm(e.target.checked)}
            />
            <span>
              &apos;{proposal.sourceField}&apos; records {labelFor(selected ?? '')} for {RESTRICTION_SCOPE[selected ?? ''] ?? selected}: yes = do not contact;
              blank or no = no restriction from this file (never treated as consent).
            </span>
          </label>
        ) : needsAction && blocked && !governance ? (
          // A confirmation cannot clear a block: say what does.
          <span className="font-medium text-rose-700" data-testid={`action-blocked-${proposal.sourceField}`}>
            {blockedReason ? 'Choose another destination' : 'Resolve the opt-out notice below'}
          </span>
        ) : needsAction && onConfirm && !governance ? (
          <button
            type="button"
            onClick={onConfirm}
            aria-label={selected === null ? `Leave out ${proposal.sourceField}` : `Confirm ${proposal.sourceField}`}
            className="rounded-lg border border-purple-300 px-2 py-1 font-semibold text-purple-700 hover:bg-purple-50"
          >
            {selected === null ? 'Leave out' : 'Confirm'}
          </button>
        ) : needsAction ? (
          <span className="font-medium text-rose-700">Choose an opt-out destination</span>
        ) : userDecided ? null : band === 'green' ? (
          <span className="text-gray-500">Applied - change it if wrong</span>
        ) : (
          <span className="text-gray-400">Not imported</span>
        )}
      </td>

      {/* Short explanation */}
      <td className="py-3 pr-3 text-xs text-gray-500" data-testid={`explanation-${proposal.sourceField}`}>
        {(confidence?.reasons ?? []).join(', ')}
        {confidence?.cap && !userDecided ? <span className="block text-amber-700">Below high confidence: {confidence.cap}</span> : null}
      </td>
    </tr>
  );
}
