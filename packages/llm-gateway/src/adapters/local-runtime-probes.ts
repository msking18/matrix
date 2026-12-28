/**
 * @fileoverview Runtime-specific discovery and VRAM residency probe helpers for
 * Ollama, LM Studio, llama.cpp, and vLLM local inference servers.
 */

import type { DiscoveredModel, LocalModelRuntimeStatus } from '../../../shared-types/src/index.ts';
import { fetchJson, type FetchLike } from './adapter-utils.ts';

/** Supported local inference runtime identifiers. */
export type LocalRuntimeId = 'ollama' | 'lm-studio' | 'llama-cpp' | 'vllm';

/** Default loopback endpoints for local LLM runtimes. */
export const DEFAULT_LOCAL_ENDPOINTS: Record<LocalRuntimeId, string> = {
  ollama: 'http://127.0.0.1:11434',
  'lm-studio': 'http://127.0.0.1:1234',
  'llama-cpp': 'http://127.0.0.1:9931',
  vllm: 'http://127.0.0.1:8000',
};

export const LLAMA_CPP_LEGACY_ENDPOINT = 'http://127.0.0.1:8080';

const BYTES_PER_MB = 1024 * 1024;
const LOCAL_THINKING_RE = /r1|qwq|qwen[34]|gpt-oss|mistral-5|glm-5|deepseek-v4|thinking|reasoning/i;

function buildLocalModel(
  runtime: LocalRuntimeId,
  modelId: string,
  discoveredAt: string,
  overrides: Partial<DiscoveredModel>,
): DiscoveredModel {
  return {
    id: `local::${runtime}::${modelId}`,
    apiKeyId: null,
    provider: runtime,
    modelId,
    displayName: modelId,
    contextWindow: 8192,
    supportsTools: true,
    supportsThinking: false,
    supportsCaching: true,
    supportsVision: false,
    isLoadedInVram: false,
    inputCostPer1mUsd: 0,
    outputCostPer1mUsd: 0,
    cachedReadCostPer1mUsd: 0,
    lastDiscoveredAt: discoveredAt,
    ...overrides,
  };
}

function extractOllamaContextLength(modelInfo?: Record<string, unknown>): number {
  if (!modelInfo) return 8192;
  for (const [key, value] of Object.entries(modelInfo)) {
    if (key.endsWith('.context_length') && typeof value === 'number') return value;
  }
  return 8192;
}

/** Probes Ollama `/api/ps` for live VRAM vs RAM residency ratios. */
export async function probeOllamaVramStatus(
  fetchFn: FetchLike,
  baseUrl: string,
): Promise<LocalModelRuntimeStatus[]> {
  const { data } = await fetchJson<{
    models?: Array<{ name?: string; model?: string; size?: number; size_vram?: number; expires_at?: string }>;
  }>(fetchFn, `${baseUrl}/api/ps`, { method: 'GET' }, 'ollama');

  return (data.models ?? []).map((entry) => {
    const totalBytes = entry.size ?? 0;
    const vramBytes = entry.size_vram ?? 0;
    return {
      runtime: 'ollama',
      modelId: entry.model ?? entry.name ?? 'unknown',
      totalSizeMb: Math.round(totalBytes / BYTES_PER_MB),
      vramSizeMb: Math.round(vramBytes / BYTES_PER_MB),
      gpuResidencyRatio: totalBytes > 0 ? Number((vramBytes / totalBytes).toFixed(4)) : 0,
      expiresAt: entry.expires_at,
    };
  });
}

/** Discovers Ollama models using `/api/version`, `/api/tags`, `/api/show`, and `/api/ps`. */
export async function probeOllamaModels(fetchFn: FetchLike, baseUrl: string): Promise<DiscoveredModel[]> {
  await fetchJson<{ version?: string }>(fetchFn, `${baseUrl}/api/version`, { method: 'GET' }, 'ollama');
  const [{ data: tags }, psList] = await Promise.all([
    fetchJson<{ models?: Array<{ name: string; size?: number; details?: { quantization_level?: string } }> }>(
      fetchFn,
      `${baseUrl}/api/tags`,
      { method: 'GET' },
      'ollama',
    ),
    probeOllamaVramStatus(fetchFn, baseUrl).catch(() => [] as LocalModelRuntimeStatus[]),
  ]);
  const psMap = new Map(psList.map((s) => [s.modelId, s]));
  const now = new Date().toISOString();

  return Promise.all(
    (tags.models ?? []).map(async (tag) => {
      const show = await fetchJson<{ capabilities?: string[]; model_info?: Record<string, unknown> }>(
        fetchFn,
        `${baseUrl}/api/show`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: tag.name }) },
        'ollama',
      )
        .then((r) => r.data)
        .catch(() => ({ capabilities: undefined as string[] | undefined, model_info: undefined }));

      const caps = show.capabilities;
      const hasCaps = Array.isArray(caps) && caps.length > 0;
      const ps = psMap.get(tag.name);
      return buildLocalModel('ollama', tag.name, now, {
        contextWindow: extractOllamaContextLength(show.model_info),
        supportsTools: hasCaps ? caps.includes('tools') : true,
        supportsThinking: hasCaps ? caps.includes('thinking') : false,
        supportsVision: hasCaps ? caps.includes('vision') : false,
        quantization: tag.details?.quantization_level,
        estimatedVramMb: ps?.totalSizeMb ?? (tag.size ? Math.round(tag.size / BYTES_PER_MB) : undefined),
        isLoadedInVram: Boolean(ps && ps.vramSizeMb > 0),
      });
    }),
  );
}

/** Discovers LM Studio models via `/api/v0/models`. */
export async function probeLmStudioModels(fetchFn: FetchLike, baseUrl: string): Promise<DiscoveredModel[]> {
  const { data } = await fetchJson<{
    data?: Array<{ id: string; type?: string; state?: string; quantization?: string; max_context_length?: number }>;
  }>(fetchFn, `${baseUrl}/api/v0/models`, { method: 'GET' }, 'lm-studio');
  const now = new Date().toISOString();
  return (data.data ?? []).map((m) =>
    buildLocalModel('lm-studio', m.id, now, {
      contextWindow: m.max_context_length ?? 8192,
      supportsThinking: LOCAL_THINKING_RE.test(m.id),
      supportsVision: m.type === 'vlm',
      quantization: m.quantization,
      isLoadedInVram: m.state === 'loaded',
    }),
  );
}

async function probeLlamaCppAt(fetchFn: FetchLike, baseUrl: string): Promise<DiscoveredModel[]> {
  const [{ data: models }, props, slots] = await Promise.all([
    fetchJson<{ data?: Array<{ id: string }> }>(fetchFn, `${baseUrl}/v1/models`, { method: 'GET' }, 'llama-cpp'),
    fetchJson<{ default_generation_settings?: { n_ctx?: number } }>(fetchFn, `${baseUrl}/props`, { method: 'GET' }, 'llama-cpp')
      .then((r) => r.data)
      .catch(() => ({ default_generation_settings: undefined })),
    fetchJson<Array<{ is_processing?: boolean }>>(fetchFn, `${baseUrl}/slots`, { method: 'GET' }, 'llama-cpp')
      .then((r) => r.data)
      .catch(() => []),
  ]);
  const nCtx = props.default_generation_settings?.n_ctx ?? 8192;
  const now = new Date().toISOString();
  return (models.data ?? []).map((m) =>
    buildLocalModel('llama-cpp', m.id, now, {
      contextWindow: nCtx,
      supportsThinking: LOCAL_THINKING_RE.test(m.id),
      supportsCaching: slots.length >= 0,
      isLoadedInVram: true,
    }),
  );
}

/** Discovers llama.cpp server models using `/v1/models`, `/props`, and `/slots` (with 8080 fallback). */
export async function probeLlamaCppModels(fetchFn: FetchLike, baseUrl: string): Promise<DiscoveredModel[]> {
  try {
    return await probeLlamaCppAt(fetchFn, baseUrl);
  } catch (err) {
    if (baseUrl === DEFAULT_LOCAL_ENDPOINTS['llama-cpp']) {
      return probeLlamaCppAt(fetchFn, LLAMA_CPP_LEGACY_ENDPOINT);
    }
    throw err;
  }
}

/** Discovers vLLM models using `/v1/models` and `/metrics` KV-cache telemetry. */
export async function probeVllmModels(fetchFn: FetchLike, baseUrl: string): Promise<DiscoveredModel[]> {
  const { data: models } = await fetchJson<{ data?: Array<{ id: string; max_model_len?: number }> }>(
    fetchFn,
    `${baseUrl}/v1/models`,
    { method: 'GET' },
    'vllm',
  );
  await fetchFn(`${baseUrl}/metrics`, { method: 'GET' }).catch(() => undefined);
  const now = new Date().toISOString();
  return (models.data ?? []).map((m) =>
    buildLocalModel('vllm', m.id, now, {
      contextWindow: m.max_model_len ?? 32768,
      supportsThinking: LOCAL_THINKING_RE.test(m.id),
      isLoadedInVram: true,
    }),
  );
}
