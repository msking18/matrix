/**
 * @fileoverview Hierarchical rule layering, Step 0 Confidence Gate, 3-Strike
 * anti-loop tracker, and Plan Rigidity guardrails (`F-07` & `ADR D7`).
 */

/** Priority scope for a governance rule layer. */
export type RuleScope = 'USER_GLOBAL' | 'PLUGIN' | 'WORKSPACE';

/** Single rule layer merged into the static system prompt prefix. */
export interface RuleLayer {
  /** Hierarchical precedence scope. */
  scope: RuleScope;
  /** Human-readable origin identifier (e.g., `user_global`, `agent-memory`). */
  sourceName: string;
  /** Raw rule directives text. */
  content: string;
}

const SCOPE_PRIORITY: Record<RuleScope, number> = { USER_GLOBAL: 0, PLUGIN: 1, WORKSPACE: 2 };

/**
 * Merges rule layers in deterministic priority order
 * (`USER_GLOBAL` -> `PLUGIN` -> `WORKSPACE`) for prefix-cached system prompts.
 */
export class HierarchicalRuleEngine {
  private layers: RuleLayer[];

  /** Creates a rule engine optionally pre-populated with initial rule layers. */
  constructor(initialLayers: readonly RuleLayer[] = []) {
    this.layers = initialLayers.map((layer) => ({ ...layer }));
  }

  /** Appends a rule layer to the engine. */
  addLayer(layer: RuleLayer): void {
    this.layers.push({ ...layer });
  }

  /** Replaces all layers in the engine. */
  setLayers(layers: readonly RuleLayer[]): void {
    this.layers = layers.map((layer) => ({ ...layer }));
  }

  /** Returns layers sorted deterministically by scope priority then source name. */
  getOrderedLayers(): RuleLayer[] {
    return [...this.layers].sort((a, b) => {
      const scopeDelta = SCOPE_PRIORITY[a.scope] - SCOPE_PRIORITY[b.scope];
      return scopeDelta !== 0 ? scopeDelta : a.sourceName.localeCompare(b.sourceName);
    });
  }

  /** Compiles all rule layers into a deterministic byte-stable system prefix string. */
  compilePrefix(): string {
    const ordered = this.getOrderedLayers();
    if (ordered.length === 0) return '';
    return ordered
      .map((l) => `### RULE [${l.scope}:${l.sourceName}]\n${l.content.trim()}`)
      .join('\n\n');
  }
}

/** Input parameters for evaluating the Step 0 Confidence Gate. */
export interface ConfidenceGateParams {
  /** 1-based turn index within the current feature branch. */
  turnIndex: number;
  /** Agent self-assessed confidence percentage (`0` to `100`). */
  confidencePct: number;
  /** Minimum required confidence percentage (defaults to `95`). */
  thresholdPct?: number;
  /** Whether multiple structurally valid implementation approaches exist. */
  hasMultipleValidApproaches: boolean;
  /** Optional clarifying questions or numbered options to surface. */
  questions?: string[];
}

/** Outcome of evaluating the Step 0 Confidence Gate. */
export interface ConfidenceGateResult {
  /** Whether code/write execution is permitted to proceed. */
  allowed: boolean;
  /** Mandatory clarification message when `allowed` is `false`. */
  clarificationPrompt?: string;
}

/**
 * Enforces Step 0 Confidence Gate on Turn 1: blocks execution whenever
 * `confidencePct < thresholdPct` (default `95`) or `hasMultipleValidApproaches` is true.
 */
export function evaluateConfidenceGate(params: ConfidenceGateParams): ConfidenceGateResult {
  if (params.turnIndex !== 1) return { allowed: true };
  const threshold = Number.isFinite(params.thresholdPct) ? Number(params.thresholdPct) : 95;
  const lowConfidence = !Number.isFinite(params.confidencePct) || params.confidencePct < threshold;
  if (!lowConfidence && !params.hasMultipleValidApproaches) return { allowed: true };

  const lines: string[] = ['CLARIFICATION REQUIRED:'];
  if (lowConfidence) {
    lines.push(`Confidence is ${params.confidencePct}% (minimum ${threshold}% required before execution).`);
  }
  if (params.hasMultipleValidApproaches) {
    lines.push('Multiple structurally valid implementation approaches exist.');
  }
  if (params.questions?.length) {
    params.questions.forEach((q, idx) => lines.push(`${idx + 1}. ${q}`));
  }
  return { allowed: false, clarificationPrompt: lines.join('\n') };
}

/** Action returned by `ThreeStrikeAntiLoopTracker` on a step failure. */
export type StrikeDecision =
  | { action: 'RETRY_WITH_MEMORY_CHECK'; strikeCount: 1 | 2 }
  | { action: 'HALT_AND_RECORD_DEAD_END'; strikeCount: 3 };

/**
 * Tracks consecutive failures per micro-task `stepId` and enforces the
 * mandatory 3-Strike Anti-Loop Rule.
 */
export class ThreeStrikeAntiLoopTracker {
  private readonly failures = new Map<string, number>();

  /** Records a failure for `stepId` and returns the required recovery action. */
  recordFailure(stepId: string): StrikeDecision {
    const next = (this.failures.get(stepId) ?? 0) + 1;
    this.failures.set(stepId, next);
    if (next >= 3) return { action: 'HALT_AND_RECORD_DEAD_END', strikeCount: 3 };
    return { action: 'RETRY_WITH_MEMORY_CHECK', strikeCount: next as 1 | 2 };
  }

  /** Resets consecutive failure count for `stepId` after a successful turn. */
  recordSuccess(stepId: string): void {
    this.failures.delete(stepId);
  }

  /** Returns the current consecutive failure count for `stepId`. */
  getStrikeCount(stepId: string): number {
    return this.failures.get(stepId) ?? 0;
  }
}

/**
 * Locks an approved implementation plan and enforces single-micro-task execution
 * without unapproved plan alterations.
 */
export class PlanRigidityGuard {
  private lockedSteps: string[] = [];
  private activeIndex = 0;
  private locked = false;

  /** Locks the ordered step list for execution; throws if already locked. */
  lockPlan(steps: readonly string[]): void {
    if (this.locked) {
      throw new Error('Plan rigidity violation: cannot alter a locked implementation plan.');
    }
    if (steps.length === 0) throw new Error('Cannot lock an empty implementation plan.');
    this.lockedSteps = [...steps];
    this.activeIndex = 0;
    this.locked = true;
  }

  /** Returns the single currently active micro-task step ID, or `null` if done/unlocked. */
  getActiveStep(): string | null {
    return this.locked ? (this.lockedSteps[this.activeIndex] ?? null) : null;
  }

  /** Verifies that only the active micro-task is executing. */
  verifyActiveStep(stepId: string): void {
    if (!this.locked) throw new Error('Plan rigidity violation: plan must be locked first.');
    const active = this.getActiveStep();
    if (active === null) throw new Error('Plan rigidity violation: all steps already complete.');
    if (stepId !== active) {
      throw new Error(`Plan rigidity violation: expected micro-task "${active}", got "${stepId}".`);
    }
  }

  /** Marks the active micro-task complete and advances to the next single step. */
  completeActiveStep(stepId: string): string | null {
    this.verifyActiveStep(stepId);
    this.activeIndex += 1;
    return this.getActiveStep();
  }

  /** Rejects any attempt to mutate the locked plan steps during execution. */
  assertPlanUnchanged(proposedSteps: readonly string[]): void {
    if (!this.locked) return;
    const match =
      proposedSteps.length === this.lockedSteps.length &&
      proposedSteps.every((s, i) => s === this.lockedSteps[i]);
    if (!match) throw new Error('Plan rigidity violation: core implementation plan mutation blocked.');
  }
}
