/**
 * @fileoverview Live host hardware and local inference probes (`nvidia-smi`,
 * Ollama `/api/ps` + `/api/generate` unload, and one-shot host telemetry sampling).
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseNvidiaSmiCsv, parseOllamaPsResponse } from './gpu-parsers.ts';
import type { OllamaPsResponse } from './gpu-parsers.ts';
import { HardwarePoller } from './hardware-poller.ts';
import type { GpuProbe, LocalRuntimeProbe } from './hardware-poller.ts';
import type { HardwareSnapshot, LocalModelRuntimeStatus } from '../../shared-types/src/index.ts';

const execFileAsync = promisify(execFile);
const DEFAULT_NVIDIA_TIMEOUT_MS = 2000;
const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
const DEFAULT_OLLAMA_TIMEOUT_MS = 1500;

/** Signature for an injectable `execFile`-compatible function returning stdout. */
export type NvidiaSmiExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; windowsHide?: boolean },
) => Promise<{ stdout: string; stderr?: string } | string>;

/** Configuration options for `createLiveNvidiaSmiProbe`. */
export interface LiveNvidiaSmiProbeOptions {
  /** Optional `execFile` override for deterministic testing. */
  execFileFn?: NvidiaSmiExecFileFn;
  /** Optional GPU index filter (`nvidia-smi -i <index>`). */
  gpuIndex?: number;
  /** Process execution timeout in milliseconds (`default: 2000`). */
  timeoutMs?: number;
}

/** Configuration options for `createLiveOllamaPsProbe` and `unloadOllamaModel`. */
export interface LiveOllamaPsProbeOptions {
  /** Ollama daemon base URL (`default: http://127.0.0.1:11434`). */
  baseUrl?: string;
  /** Optional `fetch` implementation override for testing. */
  fetchFn?: typeof fetch;
  /** HTTP request timeout in milliseconds (`default: 1500`). */
  timeoutMs?: number;
}

/** Local runtime probe augmented with a non-throwing Ollama VRAM eviction helper. */
export type LiveOllamaPsProbe = LocalRuntimeProbe & {
  /** Evicts a loaded Ollama model from VRAM using `keep_alive: 0`. */
  unloadModel: (modelId: string) => Promise<boolean>;
};

/** Options for `sampleLiveHostHardware`. */
export interface SampleLiveHostHardwareOptions {
  /** Optional GPU probe override (defaults to `createLiveNvidiaSmiProbe()`). */
  nvidiaProbe?: GpuProbe;
  /** Optional local runtime probe override (defaults to `createLiveOllamaPsProbe()`). */
  runtimeProbe?: LocalRuntimeProbe;
  /** Optional swap utilization callback returning `0..100`. */
  swapProbe?: () => Promise<number> | number;
}

const defaultExecFile: NvidiaSmiExecFileFn = (file, args, options) =>
  execFileAsync(file, [...args], { timeout: options.timeout, windowsHide: options.windowsHide ?? true, encoding: 'utf8' });

/** Creates a live `GpuProbe` via `nvidia-smi`; returns `[]` if unavailable or on error. */
export function createLiveNvidiaSmiProbe(options: LiveNvidiaSmiProbeOptions = {}): GpuProbe {
  const execFn = options.execFileFn ?? defaultExecFile;
  const timeoutMs = options.timeoutMs ?? DEFAULT_NVIDIA_TIMEOUT_MS;
  const args = [
    '--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu',
    '--format=csv,noheader,nounits',
    ...(options.gpuIndex !== undefined ? ['-i', String(options.gpuIndex)] : []),
  ];

  return async (): Promise<HardwareSnapshot['gpus']> => {
    try {
      const output = await execFn('nvidia-smi', args, { timeout: timeoutMs, windowsHide: true });
      const gpus = parseNvidiaSmiCsv(typeof output === 'string' ? output : output.stdout);
      return options.gpuIndex !== undefined ? gpus.filter((g) => g.index === options.gpuIndex) : gpus;
    } catch {
      return [];
    }
  };
}

/** Sends a non-throwing `keep_alive: 0` eviction request to Ollama to unload a model from VRAM. */
export async function unloadOllamaModel(
  modelId: string,
  options: LiveOllamaPsProbeOptions = {},
): Promise<boolean> {
  const baseUrl = (options.baseUrl ?? DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, '');
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_OLLAMA_TIMEOUT_MS;
  const headers = { 'Content-Type': 'application/json' };

  try {
    const res = await fetchFn(`${baseUrl}/api/generate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: modelId, keep_alive: 0 }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) return true;
    const fallback = await fetchFn(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: modelId, messages: [], keep_alive: 0 }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return fallback.ok;
  } catch {
    return false;
  }
}

/** Creates a live `LocalRuntimeProbe` for Ollama `GET /api/ps` with `unloadModel`; returns `[]` offline. */
export function createLiveOllamaPsProbe(options: LiveOllamaPsProbeOptions = {}): LiveOllamaPsProbe {
  const baseUrl = (options.baseUrl ?? DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, '');
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_OLLAMA_TIMEOUT_MS;

  const probe = async (): Promise<LocalModelRuntimeStatus[]> => {
    try {
      const response = await fetchFn(`${baseUrl}/api/ps`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) return [];
      return parseOllamaPsResponse((await response.json()) as OllamaPsResponse);
    } catch {
      return [];
    }
  };

  probe.unloadModel = (modelId: string): Promise<boolean> => unloadOllamaModel(modelId, options);
  return probe;
}

/** Samples live host CPU, RAM, swap, GPU (`nvidia-smi`), and Ollama runtime telemetry once. */
export async function sampleLiveHostHardware(options: SampleLiveHostHardwareOptions = {}): Promise<HardwareSnapshot> {
  const poller = new HardwarePoller({
    gpuProbe: options.nvidiaProbe ?? createLiveNvidiaSmiProbe(),
    localRuntimeProbe: options.runtimeProbe ?? createLiveOllamaPsProbe(),
    ...(options.swapProbe ? { swapProbe: options.swapProbe } : {}),
  });
  return poller.sampleOnce();
}
