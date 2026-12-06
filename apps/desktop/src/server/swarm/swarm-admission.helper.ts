/**
 * @fileoverview Swarm admission and budget guard enforcing concurrency,
 * hardware thresholds, and token/USD budget caps.
 */
import { WorkloadAdmissionController } from '../../../../../packages/hardware-guard/src/index.ts';
import type { HardwareSnapshot } from '../../../../../packages/shared-types/src/index.ts';
import type { SwarmSessionRecord } from '../../../../../packages/storage/src/index.ts';

export interface DispatchWorkerOpts {
  activeWorkers: number;
  maxConcurrentWorkers: number;
  isLocalModel: boolean;
  modelId: string;
  hardwareSnapshot?: HardwareSnapshot;
}

export class SwarmAdmissionGuard {
  readonly #admissionController: WorkloadAdmissionController;

  constructor(admissionController?: WorkloadAdmissionController) {
    this.#admissionController = admissionController ?? new WorkloadAdmissionController();
  }

  /** Checks whether the swarm has exceeded its configured USD or token budget. */
  checkBudget(session: SwarmSessionRecord): { ok: boolean; reason?: string } {
    if (session.budgetUsd !== null && session.spentUsd >= session.budgetUsd) {
      return {
        ok: false,
        reason: `Swarm USD budget exceeded ($${session.spentUsd.toFixed(2)} >= $${session.budgetUsd.toFixed(2)})`,
      };
    }
    if (session.budgetTokens !== null && session.spentTokens >= session.budgetTokens) {
      return {
        ok: false,
        reason: `Swarm token budget exceeded (${session.spentTokens} >= ${session.budgetTokens})`,
      };
    }
    return { ok: true };
  }

  /** Evaluates whether another worker can be dispatched based on limits and hardware telemetry. */
  canDispatchWorker(opts: DispatchWorkerOpts): { allowed: boolean; reason: string } {
    if (opts.activeWorkers >= opts.maxConcurrentWorkers) {
      return {
        allowed: false,
        reason: `Max concurrent workers reached (${opts.activeWorkers}/${opts.maxConcurrentWorkers})`,
      };
    }

    if (opts.hardwareSnapshot) {
      const decision = this.#admissionController.evaluateAdmission(
        {
          isLocal: opts.isLocalModel,
          modelId: opts.modelId,
          overflowPolicy: 'queue',
        },
        opts.hardwareSnapshot,
        [],
      );
      if (decision.action !== 'DISPATCH') {
        return {
          allowed: false,
          reason: decision.reason,
        };
      }
    }

    return { allowed: true, reason: 'Worker dispatch permitted' };
  }
}
