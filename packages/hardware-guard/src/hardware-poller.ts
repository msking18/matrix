/**
 * @fileoverview Host OS CPU/RAM hardware poller with injectable GPU and local
 * runtime probes and periodic polling lifecycle (`start` / `stop`).
 */

import { cpus, freemem, totalmem } from 'node:os';
import type { HardwareSnapshot, LocalModelRuntimeStatus } from '../../shared-types/src/index.ts';

const BYTES_PER_MB = 1024 * 1024;

/** Injectable callback returning live GPU adapter utilization and VRAM stats. */
export type GpuProbe = () => Promise<HardwareSnapshot['gpus']> | HardwareSnapshot['gpus'];

/** Injectable callback returning active local inference runtime residency status. */
export type LocalRuntimeProbe = () =>
  | Promise<LocalModelRuntimeStatus[]>
  | LocalModelRuntimeStatus[];

/** Listener notified on each hardware polling interval tick. */
export type HardwareSnapshotListener = (
  snapshot: HardwareSnapshot,
  activeLocalModels: LocalModelRuntimeStatus[],
) => void;

/** Configuration options for `HardwarePoller`. */
export interface HardwarePollerOptions {
  /** Optional GPU telemetry probe (e.g. wrapping `nvidia-smi`). */
  gpuProbe?: GpuProbe;
  /** Optional local runtime probe (e.g. wrapping Ollama `/api/ps`). */
  localRuntimeProbe?: LocalRuntimeProbe;
  /** Optional swap utilization probe or fixed percentage (`default: 0`). */
  swapProbe?: () => Promise<number> | number;
  /** Optional sample cache TTL in ms to coalesce rapid consecutive calls (`default: 0`). */
  cacheTtlMs?: number;
}

interface CpuTotals {
  idle: number;
  total: number;
}

function readCpuTotals(): CpuTotals {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    const times = cpu.times;
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

function computeCpuUtilizationPct(prev: CpuTotals | null, curr: CpuTotals): number {
  const totalDiff = prev ? curr.total - prev.total : curr.total;
  const idleDiff = prev ? curr.idle - prev.idle : curr.idle;
  if (totalDiff <= 0) return 0;
  const busyPct = ((totalDiff - idleDiff) / totalDiff) * 100;
  return Number(Math.min(100, Math.max(0, busyPct)).toFixed(2));
}

/** Periodically samples host CPU, RAM, swap, GPUs, and local model VRAM residency. */
export class HardwarePoller {
  private readonly gpuProbe: GpuProbe | undefined;
  private readonly localRuntimeProbe: LocalRuntimeProbe | undefined;
  private readonly swapProbe: (() => Promise<number> | number) | undefined;
  private readonly cacheTtlMs: number;

  private previousCpuTotals: CpuTotals | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private isSampling = false;
  private latestLocalModels: LocalModelRuntimeStatus[] = [];
  private lastSample: HardwareSnapshot | null = null;
  private lastSampleAt = 0;
  private inflightSample: Promise<HardwareSnapshot> | null = null;

  /** Creates a `HardwarePoller` with optional GPU, local-runtime, and swap probes. */
  constructor(options: HardwarePollerOptions = {}) {
    this.gpuProbe = options.gpuProbe;
    this.localRuntimeProbe = options.localRuntimeProbe;
    this.swapProbe = options.swapProbe;
    this.cacheTtlMs = Math.max(0, Number(options.cacheTtlMs ?? 0));
  }

  /** Returns the most recently sampled active local model statuses. */
  getLatestLocalModels(): LocalModelRuntimeStatus[] {
    return this.latestLocalModels;
  }

  /** Takes a single instantaneous hardware snapshot and updates local model cache. */
  async sampleOnce(force = false): Promise<HardwareSnapshot> {
    if (!force && this.cacheTtlMs > 0 && this.lastSample && Date.now() - this.lastSampleAt < this.cacheTtlMs) {
      return this.lastSample;
    }
    if (!force && this.inflightSample) return this.inflightSample;

    this.inflightSample = (async () => {
      const currentCpu = readCpuTotals();
      const cpuUtilizationPct = computeCpuUtilizationPct(this.previousCpuTotals, currentCpu);
      this.previousCpuTotals = currentCpu;

      const ramTotalMb = Math.round(totalmem() / BYTES_PER_MB);
      const ramFreeMb = Math.round(freemem() / BYTES_PER_MB);
      const ramUsedMb = Math.max(0, ramTotalMb - ramFreeMb);

      const [gpus, localModels, swapUtilizationPct] = await Promise.all([
        this.gpuProbe ? Promise.resolve(this.gpuProbe()).catch(() => [] as HardwareSnapshot['gpus']) : Promise.resolve([] as HardwareSnapshot['gpus']),
        this.localRuntimeProbe
          ? Promise.resolve(this.localRuntimeProbe()).catch(() => [] as LocalModelRuntimeStatus[])
          : Promise.resolve([] as LocalModelRuntimeStatus[]),
        this.swapProbe ? Promise.resolve(this.swapProbe()).catch(() => 0) : Promise.resolve(0),
      ]);

      this.latestLocalModels = localModels;
      const snap: HardwareSnapshot = {
        sampledAt: new Date().toISOString(),
        cpuUtilizationPct,
        ramTotalMb,
        ramUsedMb,
        swapUtilizationPct: Math.min(100, Math.max(0, swapUtilizationPct)),
        gpus,
      };
      this.lastSample = snap;
      this.lastSampleAt = Date.now();
      return snap;
    })();

    try {
      return await this.inflightSample;
    } finally {
      this.inflightSample = null;
    }
  }

  /** Starts periodic polling every `intervalMs` milliseconds, emitting each snapshot. */
  start(
    intervalMs: number,
    onSnapshot: HardwareSnapshotListener,
    onError?: (error: unknown) => void,
  ): void {
    this.stop();

    const safeInterval = Math.max(50, intervalMs);
    this.timer = setInterval(() => {
      if (this.isSampling) return;
      this.isSampling = true;
      this.sampleOnce()
        .then((snapshot) => {
          onSnapshot(snapshot, this.latestLocalModels);
        })
        .catch((err) => {
          if (onError) onError(err);
        })
        .finally(() => {
          this.isSampling = false;
        });
    }, safeInterval);
  }

  /** Stops the active polling interval, if running. */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
