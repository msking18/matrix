/**
 * @fileoverview GPU telemetry and local model runtime residency parsers for
 * `nvidia-smi` CSV output, Ollama `/api/ps` responses, and CPU-offload spill detection.
 */

import type { HardwareSnapshot, LocalModelRuntimeStatus } from '../../shared-types/src/index.ts';

const BYTES_PER_MB = 1024 * 1024;
const DEFAULT_MIN_RESIDENCY = 0.8;

/** Single model entry returned by Ollama's `GET /api/ps` endpoint. */
export interface OllamaPsModelEntry {
  /** Model tag name. */
  name?: string;
  /** Canonical model identifier. */
  model?: string;
  /** Total model memory footprint in bytes. */
  size?: number;
  /** Model memory resident in GPU VRAM in bytes. */
  size_vram?: number;
  /** ISO-8601 expiration timestamp for idle keep-alive eviction. */
  expires_at?: string;
}

/** Response payload returned by Ollama's `GET /api/ps` endpoint. */
export interface OllamaPsResponse {
  /** Active loaded models reported by Ollama. */
  models?: OllamaPsModelEntry[];
}

/** Alert emitted when a local model spills layers from GPU VRAM onto system CPU RAM. */
export interface CpuOffloadSpillAlert {
  /** Affected local model identifier. */
  modelId: string;
  /** Runtime hosting the spilling model. */
  runtime: LocalModelRuntimeStatus['runtime'];
  /** Observed GPU VRAM residency ratio (`0.0` to `1.0`). */
  gpuResidencyRatio: number;
  /** Portion resident in GPU VRAM in megabytes. */
  vramSizeMb: number;
  /** Total memory footprint in megabytes. */
  totalSizeMb: number;
  /** Severity derived from how much of the model spilled to CPU RAM. */
  severity: 'warning' | 'critical';
  /** Suggested remediation action for the user or scheduler. */
  recommendedAction: string;
}

function parseFiniteNumber(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('[')) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Parses CSV lines emitted by:
 * `nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits`
 */
export function parseNvidiaSmiCsv(csvOutput: string): HardwareSnapshot['gpus'] {
  if (!csvOutput.trim()) return [];

  const gpus: HardwareSnapshot['gpus'] = [];
  const lines = csvOutput.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const parts = trimmed.split(',').map((part) => part.trim());
    if (parts.length < 5) continue;

    // Handle GPU names that may contain commas by reading fixed fields from ends.
    const index = parseFiniteNumber(parts[0]);
    const hasTemp = parts.length >= 6;
    const tempRaw = hasTemp ? parts[parts.length - 1] : undefined;
    const totalRaw = parts[parts.length - (hasTemp ? 2 : 1)];
    const usedRaw = parts[parts.length - (hasTemp ? 3 : 2)];
    const utilRaw = parts[parts.length - (hasTemp ? 4 : 3)];
    const nameParts = parts.slice(1, parts.length - (hasTemp ? 4 : 3));
    const name = nameParts.join(', ').trim();

    const utilizationPct = parseFiniteNumber(utilRaw);
    const vramUsedMb = parseFiniteNumber(usedRaw);
    const vramTotalMb = parseFiniteNumber(totalRaw);
    const temperatureCelsius = parseFiniteNumber(tempRaw);

    if (
      index === undefined ||
      !name ||
      utilizationPct === undefined ||
      vramUsedMb === undefined ||
      vramTotalMb === undefined
    ) {
      continue;
    }

    gpus.push({
      index,
      name,
      utilizationPct,
      vramTotalMb,
      vramUsedMb,
      ...(temperatureCelsius !== undefined ? { temperatureCelsius } : {}),
    });
  }

  return gpus;
}

/**
 * Converts an Ollama `/api/ps` JSON response into normalized `LocalModelRuntimeStatus` records.
 */
export function parseOllamaPsResponse(payload: OllamaPsResponse): LocalModelRuntimeStatus[] {
  const models = payload.models ?? [];
  return models.map((entry) => {
    const totalBytes = Math.max(0, entry.size ?? 0);
    const vramBytes = Math.max(0, entry.size_vram ?? 0);
    const gpuResidencyRatio = totalBytes > 0 ? Number((vramBytes / totalBytes).toFixed(4)) : 0;

    return {
      runtime: 'ollama',
      modelId: entry.model ?? entry.name ?? 'unknown',
      totalSizeMb: Math.round(totalBytes / BYTES_PER_MB),
      vramSizeMb: Math.round(vramBytes / BYTES_PER_MB),
      gpuResidencyRatio,
      ...(entry.expires_at ? { expiresAt: entry.expires_at } : {}),
    };
  });
}

/**
 * Detects loaded local models whose GPU VRAM residency fell below `minResidencyThreshold`,
 * indicating unintentional CPU RAM layer spilling.
 */
export function detectCpuOffloadSpill(
  models: LocalModelRuntimeStatus[],
  minResidencyThreshold = DEFAULT_MIN_RESIDENCY,
): CpuOffloadSpillAlert[] {
  const alerts: CpuOffloadSpillAlert[] = [];

  for (const model of models) {
    if (model.gpuResidencyRatio >= minResidencyThreshold) continue;

    const severity: CpuOffloadSpillAlert['severity'] =
      model.gpuResidencyRatio < 0.5 ? 'critical' : 'warning';

    alerts.push({
      modelId: model.modelId,
      runtime: model.runtime,
      gpuResidencyRatio: model.gpuResidencyRatio,
      vramSizeMb: model.vramSizeMb,
      totalSizeMb: model.totalSizeMb,
      severity,
      recommendedAction: 'trim context or switch to cloud',
    });
  }

  return alerts;
}
