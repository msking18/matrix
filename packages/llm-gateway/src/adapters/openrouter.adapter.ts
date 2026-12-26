/**
 * @fileoverview OpenRouter meta-router adapter with key-scoped discovery, endpoint
 * probing, credit balance sync, coding guardrails, and `/generation` telemetry sync.
 */

import type {
  DiscoveredModel,
  DiscoverModelsOptions,
  LLMChatRequest,
  LLMChatResponse,
  LLMProviderAdapter,
  NormalizedToolCall,
  StreamChunk,
} from '../../../shared-types/src/index.ts';
import {
  buildNormalizedUsage, fetchJson, parseJsonArgs, requireApiKey, subtractIncluded,
  type FetchLike, type SecretResolver,
} from './adapter-utils.ts';
import { streamOpenAICompatChat } from './cloud-streams.ts';
import {
  buildOpenRouterPayload,
  isOpenRouterChatModel,
  mapOpenRouterModel,
  type OpenRouterChatResponse,
  type OpenRouterEndpointInfo,
  type OpenRouterGenerationResponse,
  type OpenRouterKeyBalance,
  type OpenRouterRawModel,
} from './openrouter-mappers.ts';

export type { OpenRouterEndpointInfo, OpenRouterKeyBalance } from './openrouter-mappers.ts';

/** Configuration options for `OpenRouterAdapter`. */
export interface OpenRouterAdapterOptions {
  resolveSecret: SecretResolver;
  fetchFn?: FetchLike;
  baseUrl?: string;
}

/** OpenRouter meta-router adapter implementing ADR D9 guardrails & telemetry reconciliation. */
export class OpenRouterAdapter implements LLMProviderAdapter {
  readonly provider = 'openrouter' as const;
  private readonly resolveSecret: SecretResolver;
  private readonly fetchFn: FetchLike;
  private readonly baseUrl: string;

  /** Creates a new `OpenRouterAdapter` instance. */
  constructor(options: OpenRouterAdapterOptions) {
    this.resolveSecret = options.resolveSecret;
    this.fetchFn = options.fetchFn ?? fetch;
    this.baseUrl = (options.baseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/$/, '');
  }

  private authHeaders(apiKey: string): Record<string, string> {
    return {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://matrix.local',
      'X-Title': 'Matrix',
    };
  }

  /** Queries `/models/user` for models permitted by the given OpenRouter key. */
  async discoverModels(apiKeyId: string | null, options?: DiscoverModelsOptions): Promise<DiscoveredModel[]> {
    const apiKey = await requireApiKey(apiKeyId, this.resolveSecret, this.provider);
    const { data } = await fetchJson<{ data?: OpenRouterRawModel[] }>(
      this.fetchFn,
      `${this.baseUrl}/models/user`,
      { method: 'GET', headers: this.authHeaders(apiKey) },
      this.provider,
    );
    const now = new Date().toISOString();
    return (data.data ?? [])
      .filter((raw) => (options?.includeNonChat ? true : isOpenRouterChatModel(raw)))
      .map((raw) => mapOpenRouterModel(raw, apiKeyId, now));
  }

  /** Probes upstream hosts and quantizations for a model slug (`author/model`). */
  async probeModelEndpoints(authorSlug: string, apiKeyId: string): Promise<OpenRouterEndpointInfo[]> {
    const apiKey = await requireApiKey(apiKeyId, this.resolveSecret, this.provider);
    const encodedSlug = authorSlug.split('/').map(encodeURIComponent).join('/');
    const { data } = await fetchJson<{ data?: { endpoints?: Array<Record<string, unknown>> } }>(
      this.fetchFn,
      `${this.baseUrl}/models/${encodedSlug}/endpoints`,
      { method: 'GET', headers: this.authHeaders(apiKey) },
      this.provider,
    );
    return (data.data?.endpoints ?? []).map((ep) => ({
      providerName: String(ep.provider_name ?? ep.name ?? 'unknown'),
      quantization: typeof ep.quantization === 'string' ? ep.quantization : undefined,
      contextLength: typeof ep.context_length === 'number' ? ep.context_length : undefined,
      maxCompletionTokens:
        typeof ep.max_completion_tokens === 'number' ? ep.max_completion_tokens : undefined,
      supportedParameters: Array.isArray(ep.supported_parameters)
        ? ep.supported_parameters.map(String)
        : undefined,
    }));
  }

  /** Syncs OpenRouter key spend and credit balance from `/auth/key`. */
  async syncKeyBalance(apiKeyId: string): Promise<OpenRouterKeyBalance> {
    const apiKey = await requireApiKey(apiKeyId, this.resolveSecret, this.provider);
    const { data } = await fetchJson<{
      data?: { limit?: number | null; limit_remaining?: number | null; usage?: number; is_free_tier?: boolean };
    }>(
      this.fetchFn,
      `${this.baseUrl}/auth/key`,
      { method: 'GET', headers: this.authHeaders(apiKey) },
      this.provider,
    );
    return {
      limitUsd: data.data?.limit ?? null,
      limitRemainingUsd: data.data?.limit_remaining ?? null,
      usageUsd: data.data?.usage ?? 0,
      isFreeTier: Boolean(data.data?.is_free_tier),
    };
  }

  /** Executes a guarded OpenRouter completion and reconciles authoritative generation telemetry. */
  async chat(request: LLMChatRequest, apiKeyId: string | null): Promise<LLMChatResponse> {
    const apiKey = await requireApiKey(apiKeyId, this.resolveSecret, this.provider);
    const payload = buildOpenRouterPayload(request);

    const start = Date.now();
    const { data } = await fetchJson<OpenRouterChatResponse>(
      this.fetchFn,
      `${this.baseUrl}/chat/completions`,
      { method: 'POST', headers: this.authHeaders(apiKey), body: JSON.stringify(payload) },
      this.provider,
    );
    const latencyMs = Date.now() - start;

    let gen: OpenRouterGenerationResponse['data'];
    if (data.id) {
      try {
        const genRes = await fetchJson<OpenRouterGenerationResponse>(
          this.fetchFn,
          `${this.baseUrl}/generation?id=${encodeURIComponent(data.id)}`,
          { method: 'GET', headers: this.authHeaders(apiKey) },
          this.provider,
        );
        gen = genRes.data.data;
      } catch {
        gen = undefined;
      }
    }

    const msg = data.choices?.[0]?.message;
    const toolCalls: NormalizedToolCall[] = (msg?.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: parseJsonArgs(tc.function.arguments),
    }));
    const resolvedModelId = gen?.model ?? data.model ?? request.modelId;
    const rawIn = gen?.native_tokens_prompt ?? data.usage?.prompt_tokens ?? 0;
    const rawOut = gen?.native_tokens_completion ?? data.usage?.completion_tokens ?? 0;
    const [inputTokens, cachedReadTokens] = subtractIncluded(rawIn, gen?.native_tokens_cached ?? 0);
    const [outputTokens, reasoningTokens] = subtractIncluded(rawOut, gen?.native_tokens_reasoning ?? 0);

    return {
      content: msg?.content ?? '',
      ...(msg?.reasoning ? { reasoningContent: msg.reasoning } : {}),
      ...(Array.isArray(msg?.reasoning_details) && msg.reasoning_details.length > 0
        ? { reasoningDetails: msg.reasoning_details }
        : {}),
      toolCalls,
      usage: buildNormalizedUsage({
        requestedModelId: request.modelId,
        resolvedModelId,
        upstreamProviderName: gen?.provider_name,
        providerGenerationId: data.id,
        inputTokens,
        outputTokens,
        cachedReadTokens,
        reasoningTokens,
        totalTokens: rawIn + rawOut,
        exactCostUsd: gen?.total_cost ?? 0,
        cacheDiscountUsd: gen?.cache_discount,
        latencyMs,
        wasProviderSwapped: resolvedModelId !== request.modelId,
      }),
    };
  }

  /** Streams a guarded OpenRouter `/chat/completions` turn as normalized chunks. */
  async *chatStream(
    request: LLMChatRequest,
    apiKeyId: string | null = null,
    signal?: AbortSignal,
  ): AsyncIterable<StreamChunk> {
    const apiKey = await requireApiKey(apiKeyId, this.resolveSecret, this.provider);
    yield* streamOpenAICompatChat({
      provider: this.provider,
      upstreamName: 'OpenRouter',
      baseUrl: this.baseUrl,
      headers: this.authHeaders(apiKey),
      fetchFn: this.fetchFn,
      request,
      payload: buildOpenRouterPayload(request),
      signal,
    });
  }
}
