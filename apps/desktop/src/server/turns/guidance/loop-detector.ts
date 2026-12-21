/**
 * @fileoverview Per-turn / per-sub-agent stuck-loop detector and user-decision escalation ladder
 * (nudge -> reflect -> structured block_report; never silently loops or auto-spends on a stronger model).
 */
import type { ToolErrorClass } from './tool-error-contract.ts';

export interface FailedApproachRecord {
  toolName: string;
  fingerprint: string;
  errorCode: string;
  errorClass: ToolErrorClass;
  attempt: number;
  message: string;
  timestamp: string;
}

export interface EscalationAction {
  level: 'none' | 'nudge' | 'reflect' | 'block_report';
  message?: string;
  blockReport?: string;
  failedApproach?: FailedApproachRecord;
}

interface WindowEntry {
  fingerprint: string;
  toolName: string;
  errorCode?: string;
  errorClass?: ToolErrorClass;
  resultHash: string;
  failed: boolean;
  mutated: boolean;
}

const MUTATING_TOOLS = new Set(['write_file', 'edit_file', 'multi_edit', 'move_file', 'delete_file']);

/** Tracks call fingerprints, oscillation, and no-progress streaks with a Context-Ledger-ready hook. */
export class ToolLoopDetector {
  private readonly failCounts = new Map<string, number>();
  private readonly window: WindowEntry[] = [];
  private readonly failedApproaches: FailedApproachRecord[] = [];
  private readonly onFailedApproach?: (rec: FailedApproachRecord) => void;
  private pendingEscalation: EscalationAction | null = null;
  private lastErrorClass: ToolErrorClass | null = null;
  private lastFailedStepAgo = 99;
  private consecutiveFailures = 0;

  constructor(opts?: { onFailedApproach?: (rec: FailedApproachRecord) => void }) {
    this.onFailedApproach = opts?.onFailedApproach;
  }

  getAttemptCount(fingerprint: string): number {
    return this.failCounts.get(fingerprint) ?? 0;
  }

  getFailedApproaches(): readonly FailedApproachRecord[] {
    return this.failedApproaches;
  }

  hasRecentFixableError(): boolean {
    return this.lastFailedStepAgo <= 2 && (this.lastErrorClass === 'input' || this.lastErrorClass === 'state');
  }

  consumePendingEscalation(): EscalationAction | null {
    const out = this.pendingEscalation;
    this.pendingEscalation = null;
    return out;
  }

  recordSuccess(params: { toolName: string; fingerprint: string; resultHash: string }): void {
    this.failCounts.delete(params.fingerprint);
    this.lastFailedStepAgo += 1;
    this.consecutiveFailures = 0;
    const mutated = MUTATING_TOOLS.has(params.toolName);

    this.pushWindow({ fingerprint: params.fingerprint, toolName: params.toolName, resultHash: params.resultHash, failed: false, mutated });
    if (this.detectOscillation()) {
      this.pendingEscalation = {
        level: 'nudge',
        message: `Oscillation detected (${params.toolName} repeating an A-B-A-B cycle with no file progress). Stop alternating and inspect the root cause or choose a different approach.`,
      };
    }
  }

  recordFailure(params: {
    toolName: string;
    fingerprint: string;
    errorCode: string;
    errorClass: ToolErrorClass;
    message: string;
    resultHash: string;
  }): { attempt: number; escalation: EscalationAction } {
    const attempt = (this.failCounts.get(params.fingerprint) ?? 0) + 1;
    this.failCounts.set(params.fingerprint, attempt);
    this.lastErrorClass = params.errorClass;
    this.lastFailedStepAgo = 0;
    this.consecutiveFailures += 1;

    const failedApproach: FailedApproachRecord = {
      toolName: params.toolName,
      fingerprint: params.fingerprint,
      errorCode: params.errorCode,
      errorClass: params.errorClass,
      attempt,
      message: params.message.slice(0, 200),
      timestamp: new Date().toISOString(),
    };
    this.failedApproaches.push(failedApproach);
    this.onFailedApproach?.(failedApproach);

    this.pushWindow({
      fingerprint: params.fingerprint,
      toolName: params.toolName,
      errorCode: params.errorCode,
      errorClass: params.errorClass,
      resultHash: params.resultHash,
      failed: true,
      mutated: false,
    });

    let escalation: EscalationAction = { level: 'none', failedApproach };
    if (params.errorClass === 'permission' && attempt >= 2) {
      escalation = {
        level: 'block_report',
        failedApproach,
        blockReport: this.buildBlockReport(`Repeated permission/sandbox denial on \`${params.toolName}\` (${params.errorCode}): ${params.message}`),
      };
    } else if (attempt >= 4 || this.consecutiveFailures >= 6) {
      const reason = attempt >= 4
        ? `Stopped after ${attempt} repeated failures on \`${params.toolName}\` (${params.errorCode}).`
        : `Stopped after ${this.consecutiveFailures} consecutive tool failures (latest: \`${params.toolName}\` ${params.errorCode}).`;
      escalation = {
        level: 'block_report',
        failedApproach,
        blockReport: this.buildBlockReport(reason),
      };
    } else if (attempt === 3 || (this.detectOscillation() && attempt >= 2)) {
      escalation = {
        level: 'reflect',
        failedApproach,
        message: `Repeated failure on \`${params.toolName}\` (${params.errorCode}, attempt ${attempt}). Before your next call, briefly note: (1) what you expected, (2) what happened, and (3) your new hypothesis or alternative tool.`,
      };
    } else if (attempt === 2) {
      escalation = {
        level: 'nudge',
        failedApproach,
        message: `Same \`${params.toolName}\` call failed twice (${params.errorCode}). Do not repeat identical arguments — follow the Fix hint or try an alternative tool.`,
      };
    }

    if (escalation.level !== 'none') this.pendingEscalation = escalation;
    return { attempt, escalation };
  }

  buildBlockReport(blockingReason: string): string {
    const recent = this.failedApproaches.slice(-5).map((r) => `- \`${r.toolName}\` [${r.errorCode}] (attempt ${r.attempt}): ${r.message}`);
    return [
      '### Blocked — User Decision Needed',
      `**Blocking issue:** ${blockingReason}`,
      recent.length ? `**What was tried:**\n${recent.join('\n')}` : '',
      '**Options:**',
      '1. Clarify or approve the required path/permission and reply to continue.',
      '2. Ask me to try a different approach or delegate to a fresh sub-agent.',
      '3. Revert partial changes if you prefer starting clean.',
    ].filter(Boolean).join('\n\n');
  }

  private pushWindow(entry: WindowEntry): void {
    this.window.push(entry);
    if (this.window.length > 12) this.window.shift();
  }

  private detectOscillation(): boolean {
    if (this.window.length < 4) return false;
    const [a, b, c, d] = this.window.slice(-4);
    if (!a || !b || !c || !d) return false;
    return a.fingerprint === c.fingerprint
      && b.fingerprint === d.fingerprint
      && a.fingerprint !== b.fingerprint
      && !c.mutated
      && !d.mutated;
  }
}
