/**
 * Client-side mirror of the AI mapping cost bound (backend/services/leadMapping/gatewayProposer.ts:
 * MappingInputTooLargeError, AI_MAPPING_MAX_COLUMNS). Own module so a test can import it without the component.
 * Pinned both ways by backend/tests/unit/leadMappingGatewayProposer.test.ts.
 *
 * G-2 F-2: also THE one place the wizard turns the server's `aiStatus` ({ state, reason }) into words - the badge,
 * its tooltip and the mapping note all come from `aiMappingNotice`, so they cannot contradict each other, and no
 * other component words AI availability on its own.
 */
import {
  AI_MAPPING_REASON_COPY,
  isAiMappingUnavailableReason,
  type AiMappingState,
  type AiMappingUnavailableReason,
} from '@/shared/leadMapping/aiMappingStatus';
import type { MappingProposalResponse } from '@/lib/prospects/import/types';

export const AI_MAPPING_TOO_LARGE_CAUSE = 'proposer_unavailable:MappingInputTooLargeError';
export const AI_MAPPING_COLUMN_LIMIT = 15;

export interface AiMappingNotice {
  /** True only when the server says AI contributed (state 'assisted' AND aiAssisted). */
  assisted: boolean;
  state: AiMappingState;
  /** The server's reason when state is 'unavailable'; null when it gave none (or an older server). */
  reason: AiMappingUnavailableReason | null;
  badge: string;
  /** The badge's tooltip - the same words as the note, never a different claim. */
  tooltip: string;
  /** The ONE sentence-pair saying where the destinations came from. */
  note: string;
}

const DETERMINISTIC =
  'These destinations come only from column names, sample values and your saved templates - nothing here is AI-assisted.';

/** Why AI did not assist, one sentence per state / reason. */
function whySentence(state: Exclude<AiMappingState, 'assisted'>, reason: AiMappingUnavailableReason | null): string {
  if (state === 'no_suggestions') return 'The AI service answered, but had no usable suggestion for this file.';
  if (state === 'not_requested') return 'AI suggestions were not requested for this file (there was nothing to ask).';
  if (reason === null) return 'AI assistance was not available for this file.';
  if (reason === 'input_too_large') {
    return `${AI_MAPPING_REASON_COPY.input_too_large} AI suggestions work for files of up to ${AI_MAPPING_COLUMN_LIMIT} columns.`;
  }
  // The shared copy for a repeat / unknown-outcome request ends by saying where the suggestions came from; the note
  // says that once, in its own closing sentence.
  return AI_MAPPING_REASON_COPY[reason].replace(/ The suggestions shown come from column names and values\.$/, '');
}

/**
 * The wizard's reading of the proposal's AI status. `aiStatus` is authoritative; a response without one (an older
 * server) falls back to `aiAssisted` and the engine's degraded cause, and is never read as AI-assisted unless
 * `aiAssisted` says so.
 */
export function aiMappingNotice(
  proposal: Pick<MappingProposalResponse, 'aiAssisted' | 'aiStatus' | 'degraded'>,
): AiMappingNotice {
  const status = proposal.aiStatus;
  let state: AiMappingState;
  let reason: AiMappingUnavailableReason | null = null;
  if (status && typeof status === 'object' && ['assisted', 'no_suggestions', 'unavailable', 'not_requested'].includes(status.state)) {
    // Both must agree before anything is called AI-assisted.
    state = status.state === 'assisted' && proposal.aiAssisted !== true ? 'unavailable' : status.state;
    reason = state === 'unavailable' && isAiMappingUnavailableReason(status.reason) ? status.reason : null;
  } else if (proposal.aiAssisted === true) {
    state = 'assisted';
  } else {
    state = 'unavailable';
    reason = (proposal.degraded ?? []).some((d) => d.cause === AI_MAPPING_TOO_LARGE_CAUSE) ? 'input_too_large' : null;
  }

  if (state === 'assisted') {
    const note =
      'AI suggested destinations where it could; only rows marked "AI suggested it" include its suggestion, and you review each one.';
    return { assisted: true, state, reason: null, badge: 'AI-assisted mapping', tooltip: note, note };
  }
  const note = `${whySentence(state, reason)} ${DETERMINISTIC}`;
  return { assisted: false, state, reason, badge: 'Mapped from column names only', tooltip: note, note };
}
