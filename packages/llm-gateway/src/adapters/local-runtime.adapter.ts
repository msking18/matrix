/**
 * @fileoverview Unified local LLM runtime adapter for Ollama, LM Studio, llama.cpp,
 * and vLLM with live VRAM residency tracking, model unloading, and `$0` cost telemetry.
 */

import type {
  DiscoveredModel,
  LLMChatRequest,
  LLMChatResponse,
  LLMProviderAdapter,
  LocalModelRuntimeStatus,
  StreamChunk,
} from '../../../shared-types/src/index.ts';
import { buildNormalizedUsage, fetchJson, parseJsonArgs, type FetchLike } from './adapter-utils.ts';
import { buildLocalChatPayload, streamLocalOpenAICompatChat, streamOllamaChat } from './local-streams.ts';
import {
  DEFAULT_LOCAL_ENDPOINTS,
  probeLlamaCppModels,
  probeLmStudioModels,
  probeOllamaModels,
  probeOllamaVramStatus,
  probeVllmModels,
  type LocalRuntimeId,
} from './local-runtime-probes.ts';

export type { LocalRuntimeId } from './local-runtime-probes.ts';

/** Configuration options for `UnifiedLocalAdapter`. */
export interface UnifiedLocalAdapterOptions {
  runtime?: LocalRuntimeId;
  baseUrl?: string;
  fetchFn?: FetchLike;
}

interface OllamaChatResponse {
  model?: string;
  message?: {
    content?: string;
    thinking?: string;
    tool_calls?: Array<{ function: { name: string; arguments: Record<string, unknown> } }>;
  };
  prompt_eval_count?: number;
  eval_count?: number;
}

interface OpenAICompatChatResponse {
  id?: string;
  model?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
    };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

/** Unified adapter for Ollama, LM Studio, llama.cpp, and vLLM local runtimes. */
export class UnifiedLocalAdapter implements LLMProviderAdapter {
  readonly provider: LocalRuntimeId;
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;

  /** Creates a new `UnifiedLocalAdapter` configured for a local runtime. */
  constructor(options: UnifiedLocalAdapterOptions = {}) {
    this.provider = options.runtime ?? 'ollama';
    this.baseUrl = (options.baseUrl ?? DEFAULT_LOCAL_ENDPOINTS[this.provider]).replace(/\/$/, '');
    this.fetchFn = options.fetchFn ?? fetch;
  }

  /** Probes all four default local runtimes concurrently and aggregates available models. */
  static async discoverAllRuntimes(fetchFn: FetchLike = fetch): Promise<DiscoveredModel[]> {
    const runtimes: LocalRuntimeId[] = ['ollama', 'lm-studio', 'llama-cpp', 'vllm'];
    const settled = await Promise.allSettled(
      runtimes.map((runtime) => new UnifiedLocalAdapter({ runtime, fetchFn }).discoverModels(null)),
    );
    return settled.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
  }

  /** Probes all default local runtimes using this adapter's `fetchFn`. */
  async discoverAllRuntimes(): Promise<DiscoveredModel[]> {
    return UnifiedLocalAdapter.discoverAllRuntimes(this.fetchFn);
  }

  /** Discovers models and capabilities hosted by the configured local runtime. */
  async discoverModels(_apiKeyId: string | null = null): Promise<DiscoveredModel[]> {
    if (this.provider === 'ollama') return probeOllamaModels(this.fetchFn, this.baseUrl);
    if (this.provider === 'lm-studio') return probeLmStudioModels(this.fetchFn, this.baseUrl);
    if (this.provider === 'llama-cpp') return probeLlamaCppModels(this.fetchFn, this.baseUrl);
    return probeVllmModels(this.fetchFn, this.baseUrl);
  }

  /** Queries live VRAM residency status (Ollama `/api/ps` or loaded runtime models). */
  async getLiveVramStatus(): Promise<LocalModelRuntimeStatus[]> {
    if (this.provider === 'ollama') return probeOllamaVramStatus(this.fetchFn, this.baseUrl);
    const models = await this.discoverModels(null);
    return models
      .filter((m) => m.isLoadedInVram)
      .map((m) => ({ runtime: this.provider, modelId: m.modelId, totalSizeMb: m.estimatedVramMb ?? 0, vramSizeMb: m.estimatedVramMb ?? 0, gpuResidencyRatio: 1 }));
  }

  /** Requests immediate VRAM eviction for Ollama (`keep_alive: 0`) or llama.cpp (`/models/unload?wait=1`). */
  async unloadModel(modelId: string): Promise<void> {
    if (this.provider === 'llama-cpp') {
      await fetchJson<Record<string, unknown>>(
        this.fetchFn,
        `${this.baseUrl}/models/unload?wait=1`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: modelId }) },
        this.provider,
      );
      return;
    }
    if (this.provider !== 'ollama') return;
    await fetchJson<Record<string, unknown>>(
      this.fetchFn,
      `${this.baseUrl}/api/chat`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: modelId, messages: [], keep_alive: 0 }) },
      this.provider,
    );
  }

  /** Executes a local chat completion with `$0` authoritative cost telemetry. */
  async chat(request: LLMChatRequest, _apiKeyId: string | null = null): Promise<LLMChatResponse> {
    const start = Date.now();
    const payload = buildLocalChatPayload(this.provider, request, false);

    if (this.provider === 'ollama') {
      const { data } = await fetchJson<OllamaChatResponse>(
        this.fetchFn,
        `${this.baseUrl}/api/chat`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
        'ollama',
      );
      return {
        content: data.message?.content ?? '',
        ...(data.message?.thinking ? { reasoningContent: data.message.thinking } : {}),
        toolCalls: (data.message?.tool_calls ?? []).map((tc, i) => ({
          id: `ollama_call_${i}`,
          name: tc.function.name,
          arguments: tc.function.arguments ?? {},
        })),
        usage: buildNormalizedUsage({
          requestedModelId: request.modelId,
          resolvedModelId: data.model ?? request.modelId,
          upstreamProviderName: 'Local Ollama',
          inputTokens: data.prompt_eval_count ?? 0,
          outputTokens: data.eval_count ?? 0,
          exactCostUsd: 0,
          latencyMs: Date.now() - start,
          wasProviderSwapped: false,
        }),
      };
    }

    const { data } = await fetchJson<OpenAICompatChatResponse>(
      this.fetchFn,
      `${this.baseUrl}/v1/chat/completions`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
      this.provider,
    );
    const msg = data.choices?.[0]?.message;
    return {
      content: msg?.content ?? '',
      ...(msg?.reasoning_content ? { reasoningContent: msg.reasoning_content } : {}),
      toolCalls: (msg?.tool_calls ?? []).map((tc) => ({
        id: tc.id,
        name: tc.function.name,
        arguments: parseJsonArgs(tc.function.arguments),
      })),
      usage: buildNormalizedUsage({
        requestedModelId: request.modelId,
        resolvedModelId: data.model ?? request.modelId,
        upstreamProviderName: `Local ${this.provider}`,
        providerGenerationId: data.id,
        inputTokens: data.usage?.prompt_tokens ?? 0,
        outputTokens: data.usage?.completion_tokens ?? 0,
        totalTokens: data.usage?.total_tokens,
        exactCostUsd: 0,
        latencyMs: Date.now() - start,
        wasProviderSwapped: false,
      }),
    };
  }

  /** Streams a local chat turn as normalized chunks with `$0` authoritative cost. */
  async *chatStream(
    request: LLMChatRequest,
    _apiKeyId: string | null = null,
    signal?: AbortSignal,
  ): AsyncIterable<StreamChunk> {
    const payload = buildLocalChatPayload(this.provider, request, true);
    if (this.provider === 'ollama') {
      yield* streamOllamaChat({ baseUrl: this.baseUrl, fetchFn: this.fetchFn, request, payload, signal });
      return;
    }
    yield* streamLocalOpenAICompatChat({
      provider: this.provider,
      baseUrl: this.baseUrl,
      fetchFn: this.fetchFn,
      request,
      payload,
      signal,
    });
  }
}
