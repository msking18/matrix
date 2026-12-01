/**
 * @fileoverview Hardware telemetry and pre-flight workload admission contracts
 * for CPU, RAM, and GPU/VRAM guarding (`packages/hardware-guard`).
 */

/** Instantaneous snapshot of host system CPU, RAM, and GPU utilization. */
export interface HardwareSnapshot {
  /** ISO-8601 timestamp when telemetry was sampled. */
  sampledAt: string;
  /** Aggregate CPU utilization percentage (`0` to `100`). */
  cpuUtilizationPct: number;
  /** Total system RAM in megabytes. */
  ramTotalMb: number;
  /** Currently used system RAM in megabytes. */
  ramUsedMb: number;
  /** Swap utilization percentage (`0` to `100`). */
  swapUtilizationPct: number;
  /** Detected GPUs and their current memory pressure. */
  gpus: Array<{
    /** GPU device index or identifier. */
    index: number;
    /** GPU adapter display name. */
    name: string;
    /** GPU compute utilization percentage (`0` to `100`). */
    utilizationPct: number;
    /** Total dedicated or unified VRAM in megabytes. */
    vramTotalMb: number;
    /** Used VRAM in megabytes. */
    vramUsedMb: number;
    /** GPU core temperature in Celsius, if reported. */
    temperatureCelsius?: number;
  }>;
}

/** Live memory residency report for an active local model runtime (e.g., Ollama `/api/ps`). */
export interface LocalModelRuntimeStatus {
  /** Runtime engine hosting the model. */
  runtime: 'ollama' | 'lm-studio' | 'llama-cpp' | 'vllm';
  /** Model identifier currently loaded in memory. */
  modelId: string;
  /** Total memory footprint in megabytes. */
  totalSizeMb: number;
  /** Portion resident in GPU VRAM in megabytes. */
  vramSizeMb: number;
  /** Ratio (`0.0` to `1.0`) resident in GPU VRAM (`< 0.80` indicates CPU offload spill). */
  gpuResidencyRatio: number;
  /** ISO-8601 expiration timestamp for idle auto-unload (`keep_alive`). */
  expiresAt?: string;
}

/** Pre-flight scheduling verdict issued by the Hardware Governor before dispatching a turn. */
export interface AdmissionDecision {
  /** Action selected by the admission controller. */
  action: 'DISPATCH' | 'QUEUE' | 'UNLOAD_IDLE_AND_DISPATCH' | 'OVERFLOW_CLOUD';
  /** Human-readable explanation for UI banners and logs. */
  reason: string;
  /** Idle local models selected for eviction when `action === 'UNLOAD_IDLE_AND_DISPATCH'`. */
  modelsToUnload?: string[];
  /** Suggested fallback cloud model when `action === 'OVERFLOW_CLOUD'`. */
  overflowTargetModelId?: string;
}
