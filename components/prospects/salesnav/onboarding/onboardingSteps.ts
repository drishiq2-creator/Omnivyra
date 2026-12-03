/** Round 32 A1 - RED stub (tests first). */
import type { OnboardingStep } from './readinessTypes';
export type OnboardingInput = Record<string, unknown>;
export function buildOnboardingSteps(_i: OnboardingInput): OnboardingStep[] { throw new Error('not implemented'); }
export function submissionEnabled(_s: readonly OnboardingStep[]): boolean { throw new Error('not implemented'); }
