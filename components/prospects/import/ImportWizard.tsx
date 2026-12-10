/**
 * The import wizard — owner of the retained parse.
 *
 * ─── THE ONE DESIGN DECISION THAT MATTERS ─────────────────────────────────
 * `parsedRef` holds the parse result for the whole session. It is a `useRef`,
 * not state, for two reasons: a 50 000-row array has no business participating
 * in reconciliation, and nothing should be able to re-render the wizard by
 * replacing it.
 *
 * Everything downstream is derived from that ref plus `decisions`, which is
 * ordinary state. So changing a destination recomputes the records, the
 * preview and the validation forecast — and touches nothing else. There is no
 * code path from a mapping correction back to the file input, and no request
 * is made. That is the acceptance property: a tenant can correct an ambiguous
 * field, repeatedly, and go back and forth between the mapping and the
 * confirmation screens, without re-uploading.
 *
 * The file object itself is deliberately NOT retained. Once parsed it is of no
 * further use, and keeping it would invite exactly the re-read this design
 * exists to avoid.
 *
 * ─── IT NEVER INVENTS A TENANT ────────────────────────────────────────────
 * `companyId` is passed in from `CompanyContext` by the page and forwarded
 * explicitly, exactly as the prospect list and detail panel do. It is not
 * authorization — every route re-validates it against live membership.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useSWRConfig } from 'swr';
import { AlertCircle } from 'lucide-react';
import type { CsvParseResult } from '@/lib/leadIngestion/csvParser';
import { columnSamples } from '@/lib/leadIngestion/csvParser';
import {
  applyMapping,
  type ResolvedColumn,
  type TransformationName,
  type CanonicalDataType,
} from '@/lib/prospects/import/applyMapping';
import {
  mergeRetryOutcomes,
  retryPositions,
  submitChunks,
  type SubmitArgs,
  type SubmitProgress,
  type SubmitResult,
} from '@/lib/prospects/import/submitChunks';
import {
  confirmationLimitProblem,
  contactPreferenceBlocks,
  type ContactPreferenceBlock,
} from '@/lib/prospects/import/contactPreferenceGuard';
import { contactPreferenceHeadingKind, isContactPreferenceField } from '@/lib/leadIngestion/contactPreferenceKeys';
import type { ImportOutcome, MappingProposalResponse } from '@/lib/prospects/import/types';
import { invalidateLeadIntelligenceReads } from '@/components/lead-intelligence/leadIntelligenceClient';
import {
  approveMappingProfile,
  getImportAvailability,
  ImportApiError,
  type ImportAvailability,
  mappingApprovalKey,
  newRunId,
  requestMappingProposal,
} from './importClient';
import ConfirmStep from './ConfirmStep';
import FileDropStep, { type ParsedFile } from './FileDropStep';
import MappingStep, { type Decision } from './MappingStep';
import ResultsTable from './ResultsTable';
import ImportFileSummary, { type ImportStage } from './ImportFileSummary';
import { importRowCounts } from '@/lib/prospects/import/importRowCounts';
import { newImportBatchRef, sanitizeImportFileName } from '@/lib/prospects/import/importFileReference';
import { columnConfidence, type ColumnConfidence } from '@/lib/prospects/import/mappingConfidence';

const SOURCE = 'csv';

/**
 * G-1 (6): after a 409 IDEMPOTENCY_IN_PROGRESS the server is STILL running those rows. Retry is held for this long
 * (with the reason shown) so the same rows are not re-sent while that run may still land them.
 */
export const IN_PROGRESS_RETRY_HOLD_MS = 45_000;

/**
 * The parse's opt-out-like columns by heading or by VALUES (the guard with no destinations). With `definiteOnly`,
 * only the guard's NON-overridable detections (heading, opt-out words in the values, status / consent columns):
 * G-2 F-5 makes exactly those governance columns. An overridable yes/no detection stays an ordinary column that the
 * guard blocks (owner UAT 5: it keeps Ignore, and the tenant may confirm "not an opt-out").
 */
function detectedOptOutColumns(parsed: CsvParseResult | null, definiteOnly = false): Set<string> {
  if (!parsed) return new Set();
  return new Set(
    contactPreferenceBlocks(parsed, {})
      .filter((b) => !definiteOnly || !b.overridable)
      .map((b) => b.sourceField),
  );
}

/**
 * How ONE column's destination was decided - the single rule used both for a
 * saved profile's entries and for the mapping described with an import, so the
 * two cannot disagree. (The server re-verifies any 'approved_profile_match'.)
 */
function decisionMethod(
  p: MappingProposalResponse['proposals'][number],
  target: string | null,
): 'approved_profile_match' | 'tenant_confirmed' | 'tenant_override' {
  if (p.status === 'approved_profile_match') return 'approved_profile_match';
  return p.candidate?.target === target ? 'tenant_confirmed' : 'tenant_override';
}

type Phase = 'choose' | 'map' | 'confirm' | 'results';

export default function ImportWizard({ companyId, companyName }: { companyId: string; companyName?: string }) {
  const { mutate } = useSWRConfig();

  /** The retained parse. The reason a correction costs nothing. */
  const parsedRef = useRef<CsvParseResult | null>(null);
  /**
   * The WHOLE import's records and their file row numbers (parallel), kept so a
   * retry needs no re-upload and every outcome can name its file row. The row
   * numbers are client-only: they are never part of a submitted record.
   */
  const submittedRef = useRef<Array<Record<string, unknown>>>([]);
  const rowNumbersRef = useRef<number[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  /** Owner UAT 3: one batch reference per chosen FILE (a retry keeps it; a new file gets a new one). */
  const importBatchRefRef = useRef<string | null>(null);
  /** Owner UAT 4: bumped whenever the file changes, so a late mapping answer for the old file is discarded. */
  const fileEpochRef = useRef(0);

  const [phase, setPhase] = useState<Phase>('choose');
  const [fileName, setFileName] = useState('');
  const [fileSize, setFileSize] = useState(0);
  const [samples, setSamples] = useState<Record<string, string[]>>({});
  const [proposal, setProposal] = useState<MappingProposalResponse | null>(null);
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const [proposing, setProposing] = useState(false);
  const [reproposing, setReproposing] = useState(false);
  const [gateClosed, setGateClosed] = useState(false);
  /** The server's own words when the gate refused (PROSPECT_IMPORT_DISABLED et al.). */
  const [gateMessage, setGateMessage] = useState<string | null>(null);
  /** Per-company availability, checked before a file can be chosen. */
  const [availability, setAvailability] = useState<ImportAvailability | 'checking'>('checking');
  const [availabilityAttempt, setAvailabilityAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);

  /**
   * Owner Q3: columns the tenant confirmed are NOT an opt-out. Clears only a
   * yes/no VALUE block, never a heading or consent block. Kept client-side:
   * the ingestion route has no field that persists it (parseSubmittedMapping
   * reads only schemaFingerprint / profileId / fields).
   */
  const [notOptOut, setNotOptOut] = useState<Record<string, true>>({});

  /**
   * Owner brief 2026-12-07: a governance (restriction) column's meaning, scope and value interpretation are
   * confirmed EXPLICITLY, per column and per destination (column -> the restriction it was confirmed for).
   * Never seeded, never carried to another file, never implied by a confidence.
   */
  const [governanceConfirmed, setGovernanceConfirmed] = useState<Record<string, string>>({});

  const [rememberMapping, setRememberMapping] = useState(false);
  const [profileSaveNote, setProfileSaveNote] = useState<string | null>(null);

  const [running, setRunning] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [progress, setProgress] = useState<SubmitProgress | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [outcomes, setOutcomes] = useState<ImportOutcome[]>([]);
  const [succeeded, setSucceeded] = useState(0);
  const [failed, setFailed] = useState(0);
  const [transportError, setTransportError] = useState<string | null>(null);
  const [unknownCount, setUnknownCount] = useState(0);
  const [aborted, setAborted] = useState(false);
  /** G-1 (6): until when Retry is held after a 409 IDEMPOTENCY_IN_PROGRESS (epoch ms), and the clock that counts it down. */
  const [retryHoldUntil, setRetryHoldUntil] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  /**
   * CSV GA (B-2): a chunk answered 401. Nothing ran for it, so this is NOT a failure. The EXACT submission
   * (same run id, same records, same mapping) and what already landed are kept so the tenant can sign in again
   * and resume - the server derives the same idempotency key - without re-mapping. Cleared if the mapping changes.
   */
  const [authResume, setAuthResume] = useState<{
    args: Omit<SubmitArgs, 'onProgress' | 'signal'>;
    prior: SubmitResult;
    retry: { positions: number[]; previous: ImportOutcome[] } | null;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setAvailability('checking');
    getImportAvailability(companyId, controller.signal)
      .then((a) => {
        if (!controller.signal.aborted) setAvailability(a);
      })
      .catch(() => {
        if (!controller.signal.aborted) setAvailability({ state: 'unavailable' });
      });
    return () => controller.abort();
  }, [companyId, availabilityAttempt]);

  /** Seeds one decision per column from the engine's verdict. */
  const seedDecisions = useCallback((response: MappingProposalResponse, detected: ReadonlySet<string>): Record<string, Decision> => {
    const seeded: Record<string, Decision> = {};
    for (const p of response.proposals) {
      // Owner brief 2026-12-07 - AI maps, the user reviews, by evidence-based band (mappingConfidence.ts):
      //   GREEN (not governance) -> applied, no confirmation required, still editable;
      //   AMBER                  -> pre-selected, UNANSWERED until confirmed or corrected;
      //   governance             -> a suggested restriction is pre-selected, NEVER answered: confirm meaning;
      //   RED / review / none    -> nothing selected; RED and review need an explicit decision.
      // G-2 F-5: a column is an opt-out column by its HEADING or its VALUES; a weak (RED) AI restriction guess on an
      // ordinary column is not pre-selected and does not make it one.
      const optOutColumn = detected.has(p.sourceField) || contactPreferenceHeadingKind(p.sourceField) !== null;
      const c = columnConfidence(p, p.candidate?.target ?? null, { optOutDetected: optOutColumn });
      const suggestion = p.candidate?.target ?? null;
      const green = c.band === 'green' && !c.governance;
      const preselect = suggestion !== null && (green || c.band === 'amber' || (optOutColumn && isContactPreferenceField(suggestion)));
      seeded[p.sourceField] = {
        target: preselect ? suggestion : null,
        answered: green,
        keepAsNote: false,
      };
    }
    return seeded;
  }, []);

  const propose = useCallback(
    async (headers: readonly string[], columnSamplesForCall: Record<string, string[]>, isRepropose: boolean) => {
      const setBusy = isRepropose ? setReproposing : setProposing;
      // Owner UAT 4: an answer for a file that has since been changed is discarded, never applied to the new one.
      const epoch = fileEpochRef.current;
      const stale = () => fileEpochRef.current !== epoch;
      setBusy(true);
      setError(null);
      try {
        const response = await requestMappingProposal({
          companyId,
          source: SOURCE,
          headers,
          samples: columnSamplesForCall,
        });
        if (stale()) return;
        setProposal(response);
        setDecisions((previous) => {
          const flagged = detectedOptOutColumns(parsedRef.current);
          const seeded = seedDecisions(response, detectedOptOutColumns(parsedRef.current, true));
          // G review F-4: an AUTO-applied destination is never silently given to
          // a column the opt-out guard flags (by heading, words or yes/no
          // values) unless it is one of the four restrictions. Such a column
          // starts unanswered, so the tenant decides.
          const p = parsedRef.current;
          if (p) {
            for (const [field, d] of Object.entries(seeded)) {
              if (flagged.has(field) && d.target !== null && !isContactPreferenceField(d.target)) {
                seeded[field] = { target: null, answered: false, keepAsNote: false };
              }
            }
          }
          if (!isRepropose) return seeded;
          // A re-check must never discard an answer the tenant already gave —
          // that is the whole point of asking. Their decisions win.
          for (const [field, decision] of Object.entries(previous)) {
            if (decision.answered && seeded[field]) seeded[field] = decision;
          }
          return seeded;
        });
        setPhase('map');
      } catch (e) {
        if (stale()) return;
        if (e instanceof ImportApiError && e.isGateClosed) {
          setGateMessage(e.message || null);
          setGateClosed(true);
          return;
        }
        setError(
          e instanceof Error
            ? e.message
            : 'The column mapping could not be worked out. Nothing has been imported.',
        );
      } finally {
        if (!stale()) setBusy(false);
      }
    },
    [companyId, seedDecisions],
  );

  const handleParsed = useCallback(
    (result: ParsedFile) => {
      fileEpochRef.current += 1;
      parsedRef.current = result.parsed;
      importBatchRefRef.current = newImportBatchRef();
      setFileName(result.fileName);
      setFileSize(result.fileSize);
      setSamples(result.samples);
      setOutcomes([]);
      setTransportError(null);
      setAborted(false);
      setProfileSaveNote(null);
      // G-2 F-6: the per-file confirmations (governance meaning, "not an opt-out") are cleared in ONE place,
      // handleStartOver - the only way back to the file picker - so a test of "Change file" pins that reset.
      void propose(result.parsed.headers, result.samples, false);
    },
    [propose],
  );

  /** Re-ask the server. Recomputes samples FROM THE RETAINED ROWS, never the file. */
  const handleRepropose = useCallback(() => {
    const parsed = parsedRef.current;
    if (!parsed) return;
    void propose(parsed.headers, columnSamples(parsed), true);
  }, [propose]);

  const setDecision = useCallback((sourceField: string, target: string | null) => {
    setDecisions((d) => ({
      ...d,
      [sourceField]: {
        target,
        answered: true,
        byUser: true,
        // Choosing a destination makes "keep as a note" meaningless.
        keepAsNote: target === null ? (d[sourceField]?.keepAsNote ?? false) : false,
      },
    }));
  }, []);

  /**
   * G-2 F-1: "Keep the values as a note" IS the tenant's answer for the column (left out of the destinations, its
   * values kept as a note), so ticking it sets answered AND byUser together - one state, every badge and count
   * agreeing. Unticking restores exactly the state before the tick (an undecided column is undecided again).
   */
  const setKeepAsNote = useCallback((sourceField: string, keep: boolean) => {
    setDecisions((d) => {
      const current = d[sourceField] ?? { target: null, answered: false, keepAsNote: false };
      if (keep) {
        const before: Decision = {
          target: current.target,
          answered: current.answered,
          keepAsNote: false,
          ...(current.byUser === true ? { byUser: true } : {}),
        };
        return { ...d, [sourceField]: { target: null, answered: true, byUser: true, keepAsNote: true, beforeNote: before } };
      }
      return { ...d, [sourceField]: current.beforeNote ?? { target: current.target, answered: false, keepAsNote: false } };
    });
  }, []);

  /**
   * The derived import. Recomputed whenever a decision changes — which is
   * exactly why correcting a mapping needs no upload.
   */
  const applied = useMemo(() => {
    const parsed = parsedRef.current;
    if (!parsed || !proposal) return null;

    const byKey = new Map(proposal.allowedTargets.map((t) => [t.key, t]));
    const columns: ResolvedColumn[] = proposal.proposals.map((p) => {
      const decision = decisions[p.sourceField];
      const target = decision?.target ?? null;
      // The engine's transformation for the CHOSEN target, falling back to the
      // lossless `trim` when the tenant picked a destination the engine did
      // not propose. Never guessed at beyond that.
      const transformation: TransformationName =
        target !== null && p.candidate?.target === target
          ? (p.candidate.transformation as TransformationName)
          : target !== null
            ? ((p.alternatives.find((a) => a.target === target)?.transformation ??
                'trim') as TransformationName)
            : 'none';
      return {
        sourceField: p.sourceField,
        target,
        transformation,
        dataType: target !== null
          ? ((byKey.get(target)?.dataType ?? null) as CanonicalDataType | null)
          : null,
        keepAsNote: decision?.keepAsNote ?? false,
      };
    });

    return applyMapping(parsed, { columns });
    // `decisions` and `proposal` are the only inputs that change; the parse is
    // held in a ref precisely so it is not a dependency.
  }, [decisions, proposal]);

  const blockedByColumn = useMemo(() => {
    const map: Record<string, string> = {};
    for (const column of applied?.columns ?? []) {
      if (column.blockedReason) map[column.sourceField] = column.blockedReason;
    }
    return map;
  }, [applied]);

  /**
   * G-2 F-5: the columns that ARE opt-out columns by heading or by their values (the guard's non-overridable
   * detections, whatever they are mapped to). These - and only these, plus a column set to a restriction - are
   * governance: no Ignore / Keep-as-note, explicit confirmation. An AI suggestion alone never adds one.
   */
  const optOutDetected = useMemo(
    () => (proposal ? detectedOptOutColumns(parsedRef.current, true) : new Set<string>()),
    [proposal],
  );

  /** Evidence-based confidence of each column's suggestion; governance judged on the CURRENT destination too. */
  const confidences = useMemo(() => {
    const out: Record<string, ColumnConfidence> = {};
    for (const p of proposal?.proposals ?? []) {
      out[p.sourceField] = columnConfidence(p, decisions[p.sourceField]?.target ?? null, {
        optOutDetected: optOutDetected.has(p.sourceField),
      });
    }
    return out;
  }, [proposal, decisions, optOutDetected]);

  /** Columns whose band or governance requires a decision the tenant has not yet given. */
  const undecidedColumns = useMemo(() => {
    const out: string[] = [];
    for (const p of proposal?.proposals ?? []) {
      const c = confidences[p.sourceField];
      const d = decisions[p.sourceField];
      if (!c?.requiresDecision) continue;
      const target = d?.target ?? null;
      const decided = c.governance
        ? target !== null && isContactPreferenceField(target)
          ? governanceConfirmed[p.sourceField] === target
          : d?.answered === true
        : d?.answered === true;
      if (!decided) out.push(p.sourceField);
    }
    return out;
  }, [proposal, decisions, confidences, governanceConfirmed]);

  const setColumnGovernanceConfirmed = useCallback((sourceField: string, target: string | null) => {
    setGovernanceConfirmed((current) => {
      const next = { ...current };
      if (target !== null) next[sourceField] = target;
      else delete next[sourceField];
      return next;
    });
  }, []);

  const parsed = parsedRef.current;
  const fileIsImportable = parsed?.importable ?? false;
  const mappedTargets = useMemo(
    () =>
      Object.values(decisions)
        .map((d) => d.target)
        .filter((t): t is string => t !== null),
    [decisions],
  );

  /** G-2: opt-out-like columns that are not mapped to a restriction. Each blocks Continue. */
  const columnBlocks = useMemo(() => {
    const p = parsedRef.current;
    if (!p || !proposal) return [];
    const targets: Record<string, string | null> = {};
    for (const [field, d] of Object.entries(decisions)) targets[field] = d.target;
    return contactPreferenceBlocks(p, targets, new Set(Object.keys(notOptOut)));
  }, [decisions, proposal, notOptOut]);

  const setColumnNotOptOut = useCallback((sourceField: string, confirmed: boolean) => {
    setNotOptOut((current) => {
      const next = { ...current };
      if (confirmed) next[sourceField] = true;
      else delete next[sourceField];
      return next;
    });
  }, []);

  /** The confirmations that still matter: columns that WOULD be value-blocked without them. */
  const confirmedNotOptOut = useMemo(() => {
    const p = parsedRef.current;
    if (!p || !proposal) return [];
    const targets: Record<string, string | null> = {};
    for (const [field, d] of Object.entries(decisions)) targets[field] = d.target;
    return contactPreferenceBlocks(p, targets)
      .filter((b) => b.overridable && notOptOut[b.sourceField] === true)
      .map((b) => b.sourceField);
  }, [decisions, proposal, notOptOut]);

  /** Column blocks plus F-6: confirmations over the server's limits block, never truncate. */
  const optOutBlocks = useMemo((): ContactPreferenceBlock[] => {
    const limit = confirmationLimitProblem(confirmedNotOptOut);
    return limit
      ? [...columnBlocks, { sourceField: '(confirmations)', reason: 'confirmation_limit', overridable: false, message: limit }]
      : columnBlocks;
  }, [columnBlocks, confirmedNotOptOut]);

  /** Owner UAT 6: THE row counts, from the one `applied` result, for every page. */
  const counts = useMemo(() => (applied ? importRowCounts(applied) : null), [applied]);

  /**
   * G-2 F-4: the columns an opt-out block or an unsubmittable destination holds back. A block naming two columns
   * (one restriction fed twice) holds back both. '(confirmations)' is not a column: it is counted on its own.
   */
  const blockedColumns = useMemo(() => {
    const fields = new Set((proposal?.proposals ?? []).map((p) => p.sourceField));
    const out = new Set<string>(Object.keys(blockedByColumn));
    for (const b of optOutBlocks) {
      if (fields.has(b.sourceField)) out.add(b.sourceField);
      else for (const part of b.sourceField.split(' + ')) if (fields.has(part)) out.add(part);
    }
    return out;
  }, [proposal, optOutBlocks, blockedByColumn]);
  /** Blocks that belong to no single column (the confirmation limit). */
  const fileLevelBlocks = optOutBlocks.filter((b) => b.reason === 'confirmation_limit').length;

  /**
   * Owner brief §6 + G-2 F-4 - THE confirmation state, one per column, used by every surface (row, counts, filters,
   * summary, Continue). `decidedByUser`: the tenant's own decision is in force (for a restriction: its meaning
   * confirmed for the CURRENT destination) and nothing holds the column back. `needsAction`: the band / governance
   * still requires a decision, OR an opt-out block / unsubmittable destination holds it back (`blocked`).
   */
  const columnStates = useMemo(() => {
    const undecided = new Set(undecidedColumns);
    const out: Record<string, { decidedByUser: boolean; needsAction: boolean; blocked: boolean }> = {};
    for (const p of proposal?.proposals ?? []) {
      const c = confidences[p.sourceField];
      const d = decisions[p.sourceField];
      const target = d?.target ?? null;
      const blocked = blockedColumns.has(p.sourceField);
      const decided = c?.governance
        ? target !== null && isContactPreferenceField(target) && governanceConfirmed[p.sourceField] === target
        : d?.byUser === true && d.answered === true;
      out[p.sourceField] = {
        decidedByUser: decided && !blocked,
        needsAction: undecided.has(p.sourceField) || blocked,
        blocked,
      };
    }
    return out;
  }, [proposal, decisions, confidences, governanceConfirmed, undecidedColumns, blockedColumns]);

  /** Owner UAT 2: columns still needing a decision or blocking the import (each column once) - from columnStates. */
  const unresolvedCount = useMemo(
    () => Object.values(columnStates).filter((s) => s.needsAction).length + fileLevelBlocks,
    [columnStates, fileLevelBlocks],
  );

  const canContinue =
    fileIsImportable &&
    unresolvedCount === 0 &&
    // Belt and braces: never continue past a block, even one that names no known column.
    optOutBlocks.length === 0 &&
    mappedTargets.length > 0 &&
    (applied?.records.length ?? 0) > 0;

  /** Saving the profile is best-effort and never blocks or fails the import. */
  const saveProfileIfAsked = useCallback(async () => {
    if (!rememberMapping || !proposal || !parsedRef.current) return;
    try {
      const entries = proposal.proposals.map((p) => {
        const decision = decisions[p.sourceField];
        const target = decision?.target ?? null;
        return {
          sourceField: p.sourceField,
          target,
          transformation:
            target !== null && p.candidate?.target === target
              ? p.candidate.transformation
              : target !== null
                ? (p.alternatives.find((a) => a.target === target)?.transformation ?? 'trim')
                : 'none',
          decision: (target === null ? 'ignored' : 'approved') as 'approved' | 'ignored',
          mappingMethod: decisionMethod(p, target),
        };
      });

      const saved = await approveMappingProfile({
        companyId,
        source: SOURCE,
        schemaFingerprint: proposal.sourceSchemaFingerprint,
        headers: parsedRef.current.headers,
        entries,
        // Keyed on the DECISION, not just the schema, so changing one column
        // and re-approving the same file layout becomes the next version
        // rather than an IDEMPOTENCY_CONFLICT.
        idempotencyKey: mappingApprovalKey(
          companyId,
          proposal.sourceSchemaFingerprint,
          entries,
        ),
      });
      setProfileSaveNote(`This mapping was saved as version ${saved.version} and will be reused.`);
    } catch (e) {
      // The expected path today. It is a missing feature, not an import
      // failure, and the copy says so.
      setProfileSaveNote(
        e instanceof ImportApiError && e.isProfileStoreUnavailable
          ? 'Saving this mapping for reuse is not available yet, so you will be asked to confirm the columns again next time. Your import was not affected.'
          : 'This mapping could not be saved for reuse. Your import was not affected.',
      );
    }
  }, [rememberMapping, proposal, decisions, companyId]);

  const run = useCallback(
    async (
      records: Array<Record<string, unknown>>,
      rowNumbers: number[],
      retry: { positions: number[]; previous: ImportOutcome[] } | null,
      resume: NonNullable<typeof authResume> | null = null,
    ) => {
      const isRetry = retry !== null;
      if (records.length === 0) return;

      const controller = new AbortController();
      abortRef.current = controller;
      if (!isRetry && !resume) {
        submittedRef.current = records;
        rowNumbersRef.current = rowNumbers;
      }

      if (isRetry) setRetrying(true);
      setRunning(true);
      setTransportError(null);
      setAborted(false);
      setError(null);
      setStartedAt(Date.now());
      setPhase('confirm');

      // A retry is a NEW decision by the operator, so it gets a new run id and
      // is visible as its own unit of work in the audit trail. A RESUME after a 401 is not: it re-sends the
      // same submission (same run id, same records) from the chunk that was not run.
      const args: Omit<SubmitArgs, 'onProgress' | 'signal'> = resume ? resume.args : {
        companyId,
        records,
        ingestionRunId: newRunId(),
        // Owner UAT 3: the original file name (sanitized here AND again by the server) and this file's batch
        // reference, recorded only in the tenant's own import event and provenance. Never inside a record.
        importFile: { fileName: sanitizeImportFileName(fileName), batchRef: importBatchRefRef.current },
        // PI-LDB D: describe the mapping these records were produced with, so
        // the server can stamp per-field provenance. Advisory: the server
        // re-verifies it against the stored profile and trusts no id from here.
        ...(proposal ? {
          mapping: {
            schemaFingerprint: proposal.sourceSchemaFingerprint,
            profileId: proposal.profile?.profileId ?? null,
            fields: proposal.proposals
              .map((p) => ({ p, target: decisions[p.sourceField]?.target ?? null }))
              .filter((x): x is { p: typeof x.p; target: string } => x.target !== null)
              .map(({ p, target }) => ({ sourceField: p.sourceField, target, method: decisionMethod(p, target) })),
            // owner Q3: record the uploader's "not an opt-out" confirmations with the import (server limits: 50 x 200)
            ...(confirmedNotOptOut.length > 0
              ? { notOptOutConfirmations: confirmedNotOptOut.map((c) => ({ column: c })) }
              : {}),
          },
        } : {}),
      };
      const sent = await submitChunks({
        ...args,
        records: resume ? args.records.slice(resume.prior.outcomes.length) : args.records,
        onProgress: setProgress,
        signal: controller.signal,
      });
      // A resume's answers follow what had already landed, position for position.
      const result: SubmitResult = resume
        ? {
            ...sent,
            outcomes: [...resume.prior.outcomes, ...sent.outcomes],
            succeeded: resume.prior.succeeded + sent.succeeded,
            failed: resume.prior.failed + sent.failed,
            unknownCount: resume.prior.unknownCount + sent.unknownCount,
            recordsSent: resume.prior.recordsSent + sent.recordsSent,
          }
        : sent;

      if (result.authRequired === true) {
        // Not an import failure: keep everything, ask for sign-in, offer Resume. No results page.
        setAuthResume({ args, prior: result, retry });
        setProgress(null);
        setRunning(false);
        setRetrying(false);
        abortRef.current = null;
        return;
      }
      setAuthResume(null);

      if (retry) {
        // Merged into the ORIGINAL results by position - a retry never
        // replaces them, so the rows it did not touch keep their outcome.
        const merged = mergeRetryOutcomes(retry.previous, retry.positions, result.outcomes);
        setOutcomes(merged);
        setSucceeded(merged.filter((o) => o?.ok === true).length);
        setFailed(merged.filter((o) => o && o.ok !== true && o.outcomeUnknown !== true).length);
        setUnknownCount(merged.filter((o) => o?.outcomeUnknown === true).length);
      } else {
        setOutcomes(result.outcomes);
        setSucceeded(result.succeeded);
        setFailed(result.failed);
        setUnknownCount(result.unknownCount);
      }
      setTransportError(result.transportError);
      setAborted(result.aborted);
      // G-1 (6): the server said those rows are STILL being imported - hold Retry, with the reason, for a while.
      setRetryHoldUntil(result.inProgress === true ? Date.now() + IN_PROGRESS_RETRY_HOLD_MS : null);
      setRunning(false);
      setRetrying(false);
      abortRef.current = null;

      if (result.succeeded > 0) {
        // The Lead Database reads a different store from `/api/prospects`, and
        // the shared invalidator covers only the former — so the prospect list
        // key is invalidated explicitly rather than left stale.
        void invalidateLeadIntelligenceReads(mutate, companyId);
        void mutate(
          (key: unknown) =>
            typeof key === 'string' && key.startsWith('/api/prospects?companyId='),
        );
      }

      if (!isRetry) await saveProfileIfAsked();
      setPhase('results');
    },
    [companyId, mutate, saveProfileIfAsked, confirmedNotOptOut, fileName, proposal, decisions],
  );

  const handleResume = useCallback(() => {
    if (!authResume) return;
    void run(authResume.args.records as Array<Record<string, unknown>>, [], authResume.retry, authResume);
  }, [authResume, run]);

  // A changed mapping makes the kept submission stale: a later Import starts afresh.
  useEffect(() => {
    setAuthResume(null);
  }, [applied]);

  const handleImport = useCallback(() => {
    if (!applied) return;
    // G review F-7: re-checked at SUBMIT time, not only by the Continue button.
    if (!canContinue || optOutBlocks.length > 0) {
      setError(
        'This file cannot be imported until every opt-out or consent column is resolved. Go back to the mapping and resolve the columns listed there.',
      );
      return;
    }
    void run([...applied.records], [...applied.rowNumbers], null);
  }, [applied, run, canContinue, optOutBlocks]);

  const handleRetry = useCallback(() => {
    const positions = retryPositions(submittedRef.current.length, outcomes);
    void run(
      positions.map((i) => submittedRef.current[i]),
      positions.map((i) => rowNumbersRef.current[i]),
      { positions, previous: outcomes },
    );
  }, [outcomes, run]);

  const retryableCount = useMemo(
    () => retryPositions(submittedRef.current.length, outcomes).length,
    [outcomes],
  );

  // G-1 (6): a once-a-second clock while Retry is held, so the remaining time is shown and Retry returns on its own.
  useEffect(() => {
    if (retryHoldUntil === null) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= retryHoldUntil) {
        clearInterval(timer);
        setRetryHoldUntil(null);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [retryHoldUntil]);
  const retryHoldSeconds = retryHoldUntil === null ? 0 : Math.max(0, Math.ceil((retryHoldUntil - now) / 1000));

  const handleStartOver = useCallback(() => {
    fileEpochRef.current += 1;
    parsedRef.current = null;
    importBatchRefRef.current = null;
    setProposing(false);
    setReproposing(false);
    submittedRef.current = [];
    rowNumbersRef.current = [];
    setUnknownCount(0);
    setRetryHoldUntil(null);
    // G-2 F-6: THE reset of the per-file confirmations (handleParsed no longer repeats it).
    setNotOptOut({});
    setGovernanceConfirmed({});
    setPhase('choose');
    setFileName('');
    setFileSize(0);
    setSamples({});
    setProposal(null);
    setDecisions({});
    setOutcomes([]);
    setSucceeded(0);
    setFailed(0);
    setProgress(null);
    setStartedAt(null);
    setTransportError(null);
    setAborted(false);
    setProfileSaveNote(null);
    setRememberMapping(false);
    setError(null);
  }, []);

  // ── Availability, checked before a file can be chosen ────────────────────
  if (availability === 'checking') {
    return (
      <section className="rounded-2xl border border-gray-200 bg-white p-8 text-center shadow-sm" data-testid="import-availability-checking">
        <p className="text-sm text-gray-500">Checking whether importing is available for this company…</p>
      </section>
    );
  }

  if (availability.state === 'unavailable') {
    // The CHECK failed. Importing may well be enabled, so this never says "not enabled".
    return (
      <section className="rounded-2xl border border-gray-200 bg-white p-8 text-center shadow-sm" data-testid="import-availability-unavailable">
        <h2 className="text-lg font-semibold text-gray-900">Importing is temporarily unavailable</h2>
        <p className="mx-auto mt-2 max-w-xl text-sm text-gray-600">
          We could not confirm whether importing is available right now. Nothing has been changed.
          Please try again in a moment.
        </p>
        <button
          type="button"
          onClick={() => setAvailabilityAttempt((n) => n + 1)}
          className="mt-4 rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 transition hover:bg-gray-50"
        >
          Try again
        </button>
      </section>
    );
  }

  // ── The gate's own answer, rendered as a state rather than an error ──────
  if (availability.state === 'blocked' || gateClosed) {
    const message = availability.state === 'blocked' ? availability.message : gateMessage;
    return (
      <section className="rounded-2xl border border-gray-200 bg-white p-8 text-center shadow-sm" data-testid="import-not-available">
        <h2 className="text-lg font-semibold text-gray-900">Importing is not available for this company</h2>
        <p className="mx-auto mt-2 max-w-xl text-sm text-gray-600">
          {message ||
            'Prospect importing is not available for this company. Nothing is wrong with your file and nothing has been changed.'}
        </p>
        <Link
          href="/prospects"
          className="mt-4 inline-block text-sm font-medium text-purple-600 hover:underline"
        >
          ← Back to prospects
        </Link>
      </section>
    );
  }

  // Owner brief §9 stages. The mapping page also holds the validation forecast and the preview: while any column
  // still needs a decision the stage is Mapping; G-2 F-8: once none does, the stage is Validation while the forecast
  // names rows that will be rejected or not sent (or row-level issues), and Preview when it names none.
  const forecastHasIssues =
    (counts?.rejected ?? 0) > 0 || (counts?.withheld ?? 0) > 0 || (applied?.rowIssues.length ?? 0) > 0;
  const summaryStage: ImportStage =
    phase === 'results' ? 'results'
      : phase === 'confirm' ? (running ? 'running' : 'confirm')
        : phase === 'choose' ? 'map'
          : unresolvedCount > 0 ? 'map' : forecastHasIssues ? 'validate' : 'preview';
  // G-2 F-8: the results summary shows what HAPPENED (the same numbers as the results' reconciliation line).
  const actualOutcome = phase === 'results' && counts
    ? {
        imported: succeeded,
        failed,
        unknown: unknownCount,
        notAttempted: Math.max(0, counts.sent - succeeded - failed - unknownCount),
        notSent: counts.withheld,
      }
    : undefined;

  return (
    <div className="space-y-6">
      {phase === 'choose' ? (
        <>
          <FileDropStep onParsed={handleParsed} disabled={proposing} />
          {proposing ? (
            <p className="text-sm text-gray-500">Working out what your columns mean…</p>
          ) : null}
          {error ? (
            <p role="alert" className="flex items-start gap-2 text-sm text-rose-600">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </p>
          ) : null}
        </>
      ) : null}

      {/* G-2 F-8: the persistent summary is there while the FIRST proposal is still being worked out. */}
      {phase === 'choose' && proposing && parsed ? (
        <ImportFileSummary
          fileName={fileName}
          fileSize={fileSize}
          columnCount={parsed.headers.length}
          rowCount={parsed.rows.length}
          excludedRows={parsed.excludedRows ?? 0}
          companyName={companyName}
          stage="map"
          unresolvedCount={0}
          loading
        />
      ) : null}

      {/* Owner UAT 1/2: ONE summary, the same component on every step after the file is read. */}
      {phase !== 'choose' && proposal && applied && counts ? (
        <ImportFileSummary
          fileName={fileName}
          fileSize={fileSize}
          columnCount={parsed?.headers.length ?? proposal.proposals.length}
          excludedRows={parsed?.excludedRows ?? 0}
          companyName={companyName}
          stage={summaryStage}
          unresolvedCount={unresolvedCount}
          counts={counts}
          actual={actualOutcome}
          onChangeFile={phase === 'map' || (phase === 'confirm' && !running) ? handleStartOver : undefined}
        />
      ) : null}

      {phase === 'map' && proposal && applied ? (
        <MappingStep
          proposal={proposal}
          decisions={decisions}
          samples={samples}
          columnOutcomes={applied.columns}
          previewRecords={applied.records}
          recordCount={applied.records.length}
          counts={counts ?? undefined}
          emptyRows={applied.emptyRows}
          diagnostics={parsed?.diagnostics ?? []}
          metadataTruncated={applied.metadataTruncated}
          blockedByColumn={blockedByColumn}
          unansweredCount={unresolvedCount}
          canContinue={canContinue}
          optOutBlocks={optOutBlocks}
          notOptOutColumns={confirmedNotOptOut}
          onConfirmNotOptOut={setColumnNotOptOut}
          rowIssues={applied.rowIssues}
          confidences={confidences}
          governanceConfirmed={governanceConfirmed}
          onGovernanceConfirm={setColumnGovernanceConfirmed}
          columnStates={columnStates}
          optOutColumns={[...optOutDetected]}
          reproposing={reproposing}
          onDecision={setDecision}
          onKeepAsNote={setKeepAsNote}
          onRepropose={handleRepropose}
          onBack={handleStartOver}
          onContinue={() => setPhase('confirm')}
        />
      ) : null}

      {phase === 'confirm' && proposal && applied ? (
        <ConfirmStep
          recordCount={applied.records.length}
          counts={counts ?? undefined}
          mappedTargets={mappedTargets}
          allowedTargets={proposal.allowedTargets}
          notedFields={applied.notedFields}
          notOptOutColumns={confirmedNotOptOut}
          fileName={fileName}
          running={running}
          progress={progress}
          startedAt={startedAt}
          error={error ?? transportError}
          rememberMapping={rememberMapping}
          onRememberMappingChange={setRememberMapping}
          onBack={() => setPhase('map')}
          onImport={handleImport}
          authRequired={authResume !== null}
          onResume={handleResume}
          onCancel={() => abortRef.current?.abort()}
        />
      ) : null}

      {phase === 'results' ? (
        <ResultsTable
          outcomes={outcomes}
          succeeded={succeeded}
          failed={failed}
          retryableCount={retryableCount}
          retrying={retrying}
          transportError={transportError}
          unknownCount={unknownCount}
          rowNumbers={rowNumbersRef.current}
          withheldRows={(applied?.rowIssues ?? [])
            .filter((i) => i.kind === 'opt_out_conflict')
            .map((i) => ({ row: i.row, reason: 'conflicting_opt_out' as const }))
            .filter((w, k, all) => all.findIndex((x) => x.row === w.row) === k)}
          aborted={aborted}
          profileSaveNote={profileSaveNote}
          excludedRows={parsedRef.current?.excludedRows ?? 0}
          counts={counts ?? undefined}
          retryHoldSeconds={retryHoldSeconds}
          onRetry={handleRetry}
          onStartOver={handleStartOver}
        />
      ) : null}
    </div>
  );
}
