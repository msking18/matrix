/**
 * @fileoverview Hardware Governor & Live Telemetry dashboard view-model builder (`apps/desktop`).
 * Shapes CPU, RAM, GPU VRAM pressure, CPU-offload spill flags, and the compact top-bar pill.
 */

import type {
  HardwareSnapshot,
  LocalModelRuntimeStatus,
} from '../../../../../packages/shared-types/src/index.ts';
import { detectCpuOffloadSpill } from '../../../../../packages/hardware-guard/src/index.ts';
import type { HardwareDashboardPayload } from '../../ipc/ipc-contracts.ts';

const MB_PER_GB = 1024;

/** Converts megabytes into a 1-decimal gigabyte string (e.g., `11.2`). */
function formatGb(megabytes: number): string {
  return (Math.max(0, megabytes) / MB_PER_GB).toFixed(1);
}

/** Computes a 1-decimal utilization percentage (`0.0` to `100.0`). */
function computeUtilizationPct(usedMb: number, totalMb: number): number {
  return totalMb > 0 ? Math.round((usedMb / totalMb) * 1000) / 10 : 0;
}

/**
 * Builds the top-bar hardware status pill string matching `docs/05`
 * (e.g., `'CPU: 34% | RAM: 11.2/32.0GB | VRAM: 9.0/16.0GB'`).
 */
function buildTopBarPillText(snapshot: HardwareSnapshot): string {
  const cpuPart = `CPU: ${Math.round(snapshot.cpuUtilizationPct)}%`;
  const ramPart = `RAM: ${formatGb(snapshot.ramUsedMb)}/${formatGb(snapshot.ramTotalMb)}GB`;

  if (snapshot.gpus.length === 0) {
    return `${cpuPart} | ${ramPart} | VRAM: N/A`;
  }

  let totalVramUsedMb = 0;
  let totalVramTotalMb = 0;
  for (const gpu of snapshot.gpus) {
    totalVramUsedMb += Math.max(0, gpu.vramUsedMb);
    totalVramTotalMb += Math.max(0, gpu.vramTotalMb);
  }

  return `${cpuPart} | ${ramPart} | VRAM: ${formatGb(totalVramUsedMb)}/${formatGb(totalVramTotalMb)}GB`;
}

/**
 * Builds the Hardware Governor dashboard view-model payload combining host system telemetry,
 * GPU VRAM alert thresholds, and local model CPU-offload spill detection.
 *
 * @param snapshot - Instantaneous CPU, RAM, swap, and GPU telemetry snapshot.
 * @param localModels - Active local runtime model residency records (e.g., Ollama `/api/ps`).
 * @param vramAlertThresholdPct - GPU VRAM percentage threshold that triggers an alert (`default: 85`).
 * @param minGpuResidency - Minimum GPU VRAM residency ratio before flagging CPU spill (`default: 0.80`).
 * @returns Structured `HardwareDashboardPayload` ready for IPC delivery to the Electron Renderer.
 */
export function buildHardwareDashboardViewModel(
  snapshot: HardwareSnapshot,
  localModels: LocalModelRuntimeStatus[],
  vramAlertThresholdPct = 85,
  minGpuResidency = 0.8,
): HardwareDashboardPayload {
  const ramUtilizationPct = computeUtilizationPct(snapshot.ramUsedMb, snapshot.ramTotalMb);

  const gpus = snapshot.gpus.map((gpu) => {
    const vramUtilizationPct = computeUtilizationPct(gpu.vramUsedMb, gpu.vramTotalMb);
    return {
      index: gpu.index,
      name: gpu.name,
      utilizationPct: gpu.utilizationPct,
      vramUsedMb: gpu.vramUsedMb,
      vramTotalMb: gpu.vramTotalMb,
      vramUtilizationPct,
      vramAlertTriggered: vramUtilizationPct >= vramAlertThresholdPct,
      ...(gpu.temperatureCelsius !== undefined
        ? { temperatureCelsius: gpu.temperatureCelsius }
        : {}),
    };
  });

  const spillAlerts = detectCpuOffloadSpill(localModels, minGpuResidency);
  const spilledKeys = new Set(spillAlerts.map((alert) => `${alert.runtime}:${alert.modelId}`));

  const activeLocalModels = localModels.map((model) => ({
    ...model,
    cpuSpillDetected: spilledKeys.has(`${model.runtime}:${model.modelId}`),
    canUnload: true,
  }));

  return {
    sampledAt: snapshot.sampledAt,
    topBarPillText: buildTopBarPillText(snapshot),
    cpuUtilizationPct: snapshot.cpuUtilizationPct,
    ramUsedMb: snapshot.ramUsedMb,
    ramTotalMb: snapshot.ramTotalMb,
    ramUtilizationPct,
    swapUtilizationPct: snapshot.swapUtilizationPct,
    gpus,
    activeLocalModels,
    rawSnapshot: snapshot,
  };
}
