/**
 * @fileoverview OpenAI LLM adapter supporting coding model filtering, strict
 * function tools, reasoning effort mapping, and rate-limit header capture.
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
  buildNormalizedUsage, fetchJson, parseJsonArgs, parseNumericHeader, requireApiKey, subtractIncluded,
  toOpenAIChatMessages, toOpenAIToolDefinitions, type FetchLike, type SecretResolver,
} from './adapter-utils.ts';
import { streamOpenAICompatChat } from './cloud-streams.ts';
import {
  buildResponsesPayload,
  parseResponsesResult,
  shouldUseOpenAIResponses,
  streamOpenAIResponses,
  type OpenAIResponsesApiResponse,
} from './openai-responses.helper.ts';
import { applyOpenAIThinking } from './thinking-mapper.ts';

export { buildResponsesPayload, shouldUseOpenAIResponses };

/** Configuration options for `OpenAIAdapter`. */
export interface OpenAIAdapterOptions {
  resolveSecret: SecretResolver;
  fetchFn?: FetchLike;
  baseUrl?: string;
}

interface OpenAIRawModel {
  id: string;
}

interface OpenAIChatCompletionResponse {
  id?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        id: string;
        function: { name: string; arguments: string };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

const NON_CODING_MODEL_RE = /whisper|tts|dall-e|gpt-image|gpt-live|sora|realtime|transcribe|-audio\b|audio-preview|embedding|moderation|babbage|davinci|computer-use/i;

/** Builds an OpenAI `/chat/completions` payload from a normalized `LLMChatRequest`. */
export function buildChatPayload(request: LLMChatRequest): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model: request.modelId,
    messages: toOpenAIChatMessages(request.messages),
  };
  if (request.tools?.length) payload.tools = toOpenAIToolDefinitions(request.tools, false);
  if (request.toolChoice !== undefined) payload.tool_choice = request.toolChoice;
  if (request.parallelToolCalls !== undefined) payload.parallel_tool_calls = request.parallelToolCalls;
  if (request.temperature !== undefined) payload.temperature = request.temperature;
  if (request.cacheKey) payload.prompt_cache_key = request.cacheKey;
  if (request.cacheTtl === 'extended' && /^(?:gpt-4\.1|gpt-[5-9](?:\.\d+)?(?:-|$))/i.test(request.modelId)) {
    payload.prompt_cache_retention = '24h';
  }
  applyOpenAIThinking(payload, request);
  if (request.maxOutputTokens !== undefined) payload.max_completion_tokens = request.maxOutputTokens;
  return payload;
}

/** OpenAI Chat Completions & reasoning adapter. */
export class OpenAIAdapter implements LLMProviderAdapter {
  readonly provider = 'openai' as const;
  private readonly resolveSecret: SecretResolver;
  private readonly fetchFn: FetchLike;
  private readonly baseUrl: string;

  /** Creates a new `OpenAIAdapter` instance. */
  constructor(options: OpenAIAdapterOptions) {
    this.resolveSecret = options.resolveSecret;
    this.fetchFn = options.fetchFn ?? fetch;
    this.baseUrl = (options.baseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '');
  }

  /** Discovers available OpenAI chat/coding models for the given API key. */
  async discoverModels(apiKeyId: string | null, options?: DiscoverModelsOptions): Promise<DiscoveredModel[]> {
    const apiKey = await requireApiKey(apiKeyId, this.resolveSecret, this.provider);
    const { data } = await fetchJson<{ data?: OpenAIRawModel[] }>(
      this.fetchFn,
      `${this.baseUrl}/models`,
      { method: 'GET', headers: { Authorization: `Bearer ${apiKey}` } },
      this.provider,
    );
    const now = new Date().toISOString();
    return (data.data ?? [])
      .filter((raw) => (options?.includeNonChat ? true : !NON_CODING_MODEL_RE.test(raw.id)))
      .map((raw) => ({
        id: `${apiKeyId}::${raw.id}`,
        apiKeyId,
        provider: this.provider,
        modelId: raw.id,
        displayName: raw.id,
        contextWindow: /^gpt-4\.1/i.test(raw.id)
          ? 1047576
          : /^gpt-[5-9]/i.test(raw.id)
            ? 400000
            : /^(o1|o3|o4)/i.test(raw.id)
              ? 200000
              : 128000,
        supportsTools: true,
        supportsThinking: /^(o1|o3|o4|gpt-[5-9])/i.test(raw.id),
        supportsCaching: true,
        supportsVision: /gpt-4o|gpt-4\.1|gpt-[5-9]|o3|o4/i.test(raw.id),
        isLoadedInVram: false,
        inputCostPer1mUsd: 0,
        outputCostPer1mUsd: 0,
        cachedReadCostPer1mUsd: 0,
        lastDiscoveredAt: now,
      }));
  }

  /** Executes a single OpenAI `/responses` (GPT-6+) or `/chat/completions` turn. */
  async chat(request: LLMChatRequest, apiKeyId: string | null): Promise<LLMChatResponse> {
    const apiKey = await requireApiKey(apiKeyId, this.resolveSecret, this.provider);
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` };
    const start = Date.now();
    if (shouldUseOpenAIResponses(request)) {
      const { data, headers: resHeaders } = await fetchJson<OpenAIResponsesApiResponse>(
        this.fetchFn, `${this.baseUrl}/responses`,
        { method: 'POST', headers, body: JSON.stringify(buildResponsesPayload(request)) },
        this.provider,
      );
      return parseResponsesResult(data, resHeaders, request, Date.now() - start);
    }
    const payload = buildChatPayload(request);
    const { data, headers: resHeaders } = await fetchJson<OpenAIChatCompletionResponse>(
      this.fetchFn,
      `${this.baseUrl}/chat/completions`,
      { method: 'POST', headers, body: JSON.stringify(payload) },
      this.provider,
    );
    const latencyMs = Date.now() - start;

    const message = data.choices?.[0]?.message;
    const toolCalls: NormalizedToolCall[] = (message?.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: parseJsonArgs(tc.function.arguments),
    }));

    const rawIn = data.usage?.prompt_tokens ?? 0, rawOut = data.usage?.completion_tokens ?? 0;
    const [inputTokens, cachedReadTokens] = subtractIncluded(rawIn, data.usage?.prompt_tokens_details?.cached_tokens ?? 0);
    const [outputTokens, reasoningTokens] = subtractIncluded(rawOut, data.usage?.completion_tokens_details?.reasoning_tokens ?? 0);
    return {
      content: message?.content ?? '',
      ...(message?.reasoning_content ? { reasoningContent: message.reasoning_content } : {}),
      toolCalls,
      usage: buildNormalizedUsage({
        requestedModelId: request.modelId,
        upstreamProviderName: 'OpenAI API',
        providerGenerationId: data.id,
        inputTokens,
        outputTokens,
        cachedReadTokens,
        reasoningTokens,
        totalTokens: data.usage?.total_tokens ?? (rawIn + rawOut),
        latencyMs,
      }),
      rateLimits: {
        remainingRequests: parseNumericHeader(resHeaders, 'x-ratelimit-remaining-requests'),
        remainingTokens: parseNumericHeader(resHeaders, 'x-ratelimit-remaining-tokens'),
        resetAt: resHeaders.get('x-ratelimit-reset-tokens') ?? undefined,
      },
    };
  }

  /** Streams an OpenAI `/responses` (GPT-6+) or `/chat/completions` turn as normalized chunks. */
  async *chatStream(
    request: LLMChatRequest,
    apiKeyId: string | null = null,
    signal?: AbortSignal,
  ): AsyncIterable<StreamChunk> {
    const apiKey = await requireApiKey(apiKeyId, this.resolveSecret, this.provider);
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` };
    if (shouldUseOpenAIResponses(request)) {
      yield* streamOpenAIResponses({ baseUrl: this.baseUrl, headers, fetchFn: this.fetchFn, request, payload: buildResponsesPayload(request), signal });
      return;
    }
    yield* streamOpenAICompatChat({
      provider: this.provider,
      upstreamName: 'OpenAI API',
      baseUrl: this.baseUrl,
      headers,
      fetchFn: this.fetchFn,
      request,
      payload: buildChatPayload(request),
      signal,
    });
  }
}
