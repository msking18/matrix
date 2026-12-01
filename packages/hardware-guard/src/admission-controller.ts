/**
 * @fileoverview Pre-flight workload admission controller enforcing host RAM, CPU,
 * GPU VRAM thresholds (85% cap), idle-model eviction, and cloud overflow policies.
 */

import type {
  AdmissionDecision,
  HardwareSnapshot,
  LocalModelRuntimeStatus,
} from '../../shared-types/src/index.ts';

/** Overflow strategy applied when local hardware cannot safely host a workload. */
export type OverflowPolicy = 'queue' | 'auto-unload-idle' | 'overflow-cloud';

/** Pre-flight workload request evaluated by `WorkloadAdmissionController`. */
export interface AdmissionWorkloadRequest {
  /** Whether the workload targets a local inference runtime (`true`) or cloud API (`false`). */
  isLocal: boolean;
  /** Target model identifier requested for execution. */
  modelId: string;
  /** Estimated GPU VRAM footprint in megabytes for unloaded local models. */
  estimatedVramMb?: number;
  /** Policy applied when VRAM or residency checks fail. */
  overflowPolicy: OverflowPolicy;
  /** Fallback cloud model identifier used when `action === 'OVERFLOW_CLOUD'`. */
  overflowTargetModelId?: string;
  /** Loaded local model IDs currently serving active turns (excluded from eviction). */
  busyModelIds?: string[];
}

/** Configurable utilization thresholds for admission decisions. */
export interface AdmissionThresholds {
  /** Maximum host RAM utilization percentage before queuing (`default: 90`). */
  maxRamPct: number;
  /** Maximum host CPU utilization percentage before queuing (`default: 92`). */
  maxCpuPct: number;
  /** Maximum projected GPU VRAM utilization percentage (`default: 85`). */
  maxVramPct: number;
  /** Minimum GPU residency ratio before flagging CPU offload spill (`default: 0.80`). */
  minGpuResidency: number;
}

const DEFAULT_THRESHOLDS: AdmissionThresholds = {
  maxRamPct: 90,
  maxCpuPct: 92,
  maxVramPct: 85,
  minGpuResidency: 0.8,
};

/** Evaluates host telemetry and local runtime residency to issue `AdmissionDecision`s. */
export class WorkloadAdmissionController {
  private readonly thresholds: AdmissionThresholds;

  /** Creates a controller with optional overrides over default hardware guard thresholds. */
  constructor(thresholds: Partial<AdmissionThresholds> = {}) {
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...thresholds };
  }

  /** Evaluates whether an incoming cloud or local workload can dispatch immediately. */
  evaluateAdmission(
    req: AdmissionWorkloadRequest,
    snapshot: HardwareSnapshot,
    activeLocalModels: LocalModelRuntimeStatus[],
  ): AdmissionDecision {
    const ramUsedPct = snapshot.ramTotalMb > 0 ? (snapshot.ramUsedMb / snapshot.ramTotalMb) * 100 : 0;
    const hostHealthy =
      ramUsedPct < this.thresholds.maxRamPct && snapshot.cpuUtilizationPct < this.thresholds.maxCpuPct;

    if (!req.isLocal) {
      return hostHealthy
        ? { action: 'DISPATCH', reason: `Host healthy (RAM ${ramUsedPct.toFixed(1)}%, CPU ${snapshot.cpuUtilizationPct.toFixed(1)}%).` }
        : { action: 'QUEUE', reason: `Host pressure high (RAM ${ramUsedPct.toFixed(1)}%, CPU ${snapshot.cpuUtilizationPct.toFixed(1)}%); queuing cloud turn.` };
    }

    const loadedModel = activeLocalModels.find((m) => m.modelId === req.modelId);
    return loadedModel
      ? this.evaluateLoadedLocal(req, loadedModel, activeLocalModels, snapshot, hostHealthy)
      : this.evaluateUnloadedLocal(req, snapshot, activeLocalModels, hostHealthy);
  }

  private evaluateLoadedLocal(
    req: AdmissionWorkloadRequest,
    loadedModel: LocalModelRuntimeStatus,
    activeLocalModels: LocalModelRuntimeStatus[],
    snapshot: HardwareSnapshot,
    hostHealthy: boolean,
  ): AdmissionDecision {
    if (!hostHealthy) {
      return applyOverflowFallback(req, `Host pressure high for local model ${req.modelId}.`);
    }
    if (loadedModel.gpuResidencyRatio >= this.thresholds.minGpuResidency) {
      return {
        action: 'DISPATCH',
        reason: `Model ${req.modelId} resident in GPU VRAM (${(loadedModel.gpuResidencyRatio * 100).toFixed(1)}%).`,
      };
    }

    const spillPct = (loadedModel.gpuResidencyRatio * 100).toFixed(1);
    if (req.overflowPolicy === 'auto-unload-idle') {
      const spilledMb = Math.max(0, loadedModel.totalSizeMb - loadedModel.vramSizeMb);
      const { vramTotalMb, vramUsedMb } = sumVram(snapshot);
      const busySet = new Set(req.busyModelIds ?? []);
      busySet.add(req.modelId);
      const maxAllowed = (this.thresholds.maxVramPct / 100) * vramTotalMb;
      const candidates = findEvictionCandidates(activeLocalModels, busySet, vramUsedMb, spilledMb, maxAllowed);
      if (candidates) {
        return {
          action: 'UNLOAD_IDLE_AND_DISPATCH',
          modelsToUnload: candidates,
          reason: `CPU spill on ${req.modelId} (${spillPct}% VRAM); unloading idle models to reclaim VRAM.`,
        };
      }
    }

    return applyOverflowFallback(req, `CPU offload spill detected for ${req.modelId} (${spillPct}% VRAM residency).`);
  }

  private evaluateUnloadedLocal(
    req: AdmissionWorkloadRequest,
    snapshot: HardwareSnapshot,
    activeLocalModels: LocalModelRuntimeStatus[],
    hostHealthy: boolean,
  ): AdmissionDecision {
    const { vramTotalMb, vramUsedMb } = sumVram(snapshot);
    const estVramMb = Math.max(0, req.estimatedVramMb ?? 0);
    const maxAllowedVramMb = (this.thresholds.maxVramPct / 100) * vramTotalMb;
    const vramFits = vramTotalMb > 0 && vramUsedMb + estVramMb <= maxAllowedVramMb;

    if (vramFits && hostHealthy) {
      return {
        action: 'DISPATCH',
        reason: `Projected VRAM ${(vramUsedMb + estVramMb).toFixed(0)} / ${vramTotalMb.toFixed(0)} MB within ${this.thresholds.maxVramPct}% cap.`,
      };
    }

    if (req.overflowPolicy === 'auto-unload-idle' && vramTotalMb > 0 && hostHealthy) {
      const busySet = new Set(req.busyModelIds ?? []);
      const candidates = findEvictionCandidates(activeLocalModels, busySet, vramUsedMb, estVramMb, maxAllowedVramMb);
      if (candidates) {
        return {
          action: 'UNLOAD_IDLE_AND_DISPATCH',
          modelsToUnload: candidates,
          reason: `Unloading idle model(s) (${candidates.join(', ')}) to fit ${req.modelId} (${estVramMb} MB).`,
        };
      }
    }

    return applyOverflowFallback(
      req,
      `Insufficient local capacity for ${req.modelId} (projected VRAM ${vramUsedMb + estVramMb} MB vs ${maxAllowedVramMb.toFixed(0)} MB cap).`,
    );
  }
}

function applyOverflowFallback(req: AdmissionWorkloadRequest, baseReason: string): AdmissionDecision {
  if (req.overflowPolicy !== 'queue' && req.overflowTargetModelId) {
    return {
      action: 'OVERFLOW_CLOUD',
      overflowTargetModelId: req.overflowTargetModelId,
      reason: `${baseReason} Rerouting to ${req.overflowTargetModelId}.`,
    };
  }
  return { action: 'QUEUE', reason: `${baseReason} Queuing workload.` };
}

function sumVram(snapshot: HardwareSnapshot): { vramTotalMb: number; vramUsedMb: number } {
  let vramTotalMb = 0;
  let vramUsedMb = 0;
  for (const gpu of snapshot.gpus) {
    vramTotalMb += Math.max(0, gpu.vramTotalMb);
    vramUsedMb += Math.max(0, gpu.vramUsedMb);
  }
  return { vramTotalMb, vramUsedMb };
}

function findEvictionCandidates(
  activeLocalModels: LocalModelRuntimeStatus[],
  busySet: Set<string>,
  vramUsedMb: number,
  neededVramMb: number,
  maxAllowedVramMb: number,
): string[] | null {
  const idleModels = activeLocalModels
    .filter((m) => !busySet.has(m.modelId) && m.vramSizeMb > 0)
    .sort((a, b) => b.vramSizeMb - a.vramSizeMb);

  let freedMb = 0;
  const selected: string[] = [];
  for (const model of idleModels) {
    selected.push(model.modelId);
    freedMb += model.vramSizeMb;
    if (Math.max(0, vramUsedMb - freedMb) + neededVramMb <= maxAllowedVramMb) return selected;
  }
  return null;
}
