/**
 * @fileoverview Premature failure-claim gate: injects at most one harness nudge when an agent
 * tries to give up right after a fixable (`input`/`state`) error with step budget remaining.
 */
import type { ToolLoopDetector } from './loop-detector.ts';

const FAILURE_CLAIM_RE = /\b(?:i (?:could not|cannot|can't|was unable to|failed to)|unable to complete|giving up|stopping here)\b/i;

export function evaluatePrematureFailure(params: {
  stepText: string;
  loopDetector: ToolLoopDetector;
  remainingSteps: number;
  alreadyNudged: boolean;
}): { shouldNudge: boolean; nudgeMessage?: string } {
  if (params.alreadyNudged || params.remainingSteps < 2) return { shouldNudge: false };
  const text = params.stepText.trim();
  if (!text || text.includes('### Blocked — User Decision Needed')) return { shouldNudge: false };
  if (!params.loopDetector.hasRecentFixableError()) return { shouldNudge: false };
  if (!FAILURE_CLAIM_RE.test(text)) return { shouldNudge: false };

  const last = params.loopDetector.getFailedApproaches().at(-1);
  const hint = last ? `Last error was \`${last.toolName}\` [${last.errorCode}] (class=${last.errorClass}).` : 'A recent tool call returned a fixable error.';
  return {
    shouldNudge: true,
    nudgeMessage: `<system_reminder>\n${hint} Before ending with a failure message, try one concrete fix or alternative tool based on the Fix hint. If genuinely blocked, emit a structured Block Report.\n</system_reminder>`,
  };
}
