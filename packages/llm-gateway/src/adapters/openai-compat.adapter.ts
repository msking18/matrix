/**
 * @fileoverview Unified OpenAI-compatible cloud LLM adapter supporting Groq, DeepSeek,
 * xAI, Mistral, Together AI, and Cerebras with per-provider preset guardrails.
 */

import type { DiscoveredModel, DiscoverModelsOptions, LLMChatRequest, LLMChatResponse, LLMProviderAdapter, NormalizedToolCall, StreamChunk } from '../../../shared-types/src/index.ts';
import { buildNormalizedUsage, fetchJson, normalizeMistralMessages, parseJsonArgs, parseNumericHeader, requireApiKey, subtractIncluded, toOpenAIChatMessages, toOpenAIToolDefinitions, type FetchLike, type SecretResolver } from './adapter-utils.ts';
import { streamOpenAICompatChat } from './cloud-streams.ts';
import { applyOpenAIThinking } from './thinking-mapper.ts';

/** Cloud providers using OpenAI-compatible `/models` and `/chat/completions` endpoints. */
export type OpenAICompatProviderId = 'groq' | 'deepseek' | 'xai' | 'mistral' | 'together' | 'cerebras';

/** Per-provider wire behavior and model capability heuristics. */
export interface OpenAICompatPreset {
  baseUrl: string; upstreamName: string; defaultCtx: number; includeStreamOptions: boolean;
  maxTokensField: 'max_tokens' | 'max_completion_tokens'; supportsReasoningEffort: boolean; supportsCaching: boolean;
  nonChatRe: RegExp; thinkingRe: RegExp; visionRe: RegExp;
}

/** Built-in presets for supported OpenAI-compatible cloud providers. */
export const CLOUD_OPENAI_COMPAT_PRESETS: Record<OpenAICompatProviderId, OpenAICompatPreset> = {
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1', upstreamName: 'Groq Cloud', defaultCtx: 131072,
    includeStreamOptions: true, maxTokensField: 'max_completion_tokens', supportsReasoningEffort: true, supportsCaching: true,
    nonChatRe: /whisper|playai-tts|orpheus|tts|audio|distil-whisper|prompt-guard|llama-guard|safeguard|embed|moderation|image|dall-e|\bkling|veo|sora|flux|realtime|transcribe|rerank/i,
    thinkingRe: /qwen[34]|deepseek-r1|gpt-oss|reasoning|qwq/i, visionRe: /vision|llama-4/i,
  },
  deepseek: {
    baseUrl: 'https://api.deepseek.com/v1', upstreamName: 'DeepSeek API', defaultCtx: 128000,
    includeStreamOptions: true, maxTokensField: 'max_tokens', supportsReasoningEffort: false, supportsCaching: true,
    nonChatRe: /embed|audio|tts|whisper|image|\bkling|veo|sora|flux|realtime|transcribe|rerank/i, thinkingRe: /reasoner|r1/i, visionRe: /vl|v4(?:\.\d+)?-flash|deepseek-flash/i,
  },
  xai: {
    baseUrl: 'https://api.x.ai/v1', upstreamName: 'xAI Grok API', defaultCtx: 131072,
    includeStreamOptions: true, maxTokensField: 'max_tokens', supportsReasoningEffort: true, supportsCaching: true,
    nonChatRe: /image|imagine|video|audio|voice|transcribe|tts|whisper|embed|\bkling|veo|sora|flux|realtime|rerank/i, thinkingRe: /grok-3-mini|grok-4|reasoning/i, visionRe: /vision|grok-2-vision|grok-4/i,
  },
  mistral: {
    baseUrl: 'https://api.mistral.ai/v1', upstreamName: 'Mistral API', defaultCtx: 128000,
    includeStreamOptions: false, maxTokensField: 'max_tokens', supportsReasoningEffort: true, supportsCaching: false,
    nonChatRe: /embed|moderation|ocr|voxtral|audio|tts|whisper|transcribe|imagen|\bkling|veo|sora|flux|realtime|rerank/i, thinkingRe: /magistral|mistral-5|glm-5/i, visionRe: /pixtral|mistral-small-3|mistral-medium-3|mistral-[45]|glm-5/i,
  },
  together: {
    baseUrl: 'https://api.together.xyz/v1', upstreamName: 'Together AI', defaultCtx: 128000,
    includeStreamOptions: true, maxTokensField: 'max_tokens', supportsReasoningEffort: false, supportsCaching: false,
    nonChatRe: /whisper|tts|audio|flux|stable-diffusion|dall-e|imagen|embed|bge-|m2-bert|rerank|guard|moderation|shield|\bkling|veo|sora|realtime|transcribe|voxtral|ocr/i,
    thinkingRe: /r1|qwq|qwen[34]|thinking|reasoning|gpt-oss/i, visionRe: /vision|-vl\b/i,
  },
  cerebras: {
    baseUrl: 'https://api.cerebras.ai/v1', upstreamName: 'Cerebras Cloud', defaultCtx: 131072,
    includeStreamOptions: true, maxTokensField: 'max_completion_tokens', supportsReasoningEffort: true, supportsCaching: false,
    nonChatRe: /whisper|tts|audio|embed|image|\bkling|veo|sora|flux|realtime|transcribe|rerank/i, thinkingRe: /qwen-[34]|r1|gpt-oss|reasoning|inkling/i, visionRe: /vision|inkling/i,
  },
};

/** Type guard checking if a provider string is a supported OpenAI-compatible cloud provider. */
export function isOpenAICompatProvider(p: string): p is OpenAICompatProviderId {
  return Object.prototype.hasOwnProperty.call(CLOUD_OPENAI_COMPAT_PRESETS, p);
}

/** Configuration options for {@link OpenAICompatAdapter}. */
export interface OpenAICompatAdapterOptions {
  provider: OpenAICompatProviderId; resolveSecret: SecretResolver; fetchFn?: FetchLike; baseUrl?: string;
}

interface RawModel {
  id: string; active?: boolean; type?: string; display_name?: string; name?: string;
  context_window?: number; context_length?: number; max_context_length?: number; max_completion_tokens?: number;
  pricing?: { input?: number; output?: number };
}
interface OpenAICompatUsage {
  prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; prompt_cache_hit_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number };
}
interface OpenAICompatResponse {
  id?: string; model?: string;
  choices?: Array<{ message?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> } }>;
  usage?: OpenAICompatUsage; x_groq?: { usage?: OpenAICompatUsage };
}

/** Unified adapter for OpenAI-compatible cloud LLM providers. */
export class OpenAICompatAdapter implements LLMProviderAdapter {
  readonly provider: OpenAICompatProviderId;
  private readonly preset: OpenAICompatPreset;
  private readonly resolveSecret: SecretResolver;
  private readonly fetchFn: FetchLike;
  private readonly baseUrl: string;

  constructor(options: OpenAICompatAdapterOptions) {
    this.provider = options.provider;
    this.preset = CLOUD_OPENAI_COMPAT_PRESETS[options.provider];
    this.resolveSecret = options.resolveSecret;
    this.fetchFn = options.fetchFn ?? fetch;
    this.baseUrl = (options.baseUrl ?? this.preset.baseUrl).replace(/\/$/, '');
  }

  /** Discovers active chat models from `/models` and maps provider capabilities. */
  async discoverModels(apiKeyId: string | null, options?: DiscoverModelsOptions): Promise<DiscoveredModel[]> {
    const apiKey = await requireApiKey(apiKeyId, this.resolveSecret, this.provider);
    const { data } = await fetchJson<{ data?: RawModel[] } | RawModel[]>(
      this.fetchFn, `${this.baseUrl}/models`, { method: 'GET', headers: { Authorization: `Bearer ${apiKey}` } }, this.provider,
    );
    const models = Array.isArray(data) ? data : (data.data ?? []);
    const now = new Date().toISOString();
    return models
      .filter((raw) => raw.active !== false && (options?.includeNonChat || ((!raw.type || raw.type === 'chat') && !this.preset.nonChatRe.test(raw.id))))
      .map((raw) => ({
        id: `${apiKeyId}::${raw.id}`, apiKeyId, provider: this.provider, modelId: raw.id,
        displayName: raw.display_name ?? raw.name ?? raw.id,
        contextWindow: raw.context_window ?? raw.context_length ?? raw.max_context_length ?? (
          this.provider === 'xai' && /grok-4-fast/i.test(raw.id) ? 2000000
            : this.provider === 'xai' && /grok-4\.[5-9]/i.test(raw.id) ? 500000
              : this.provider === 'xai' && /grok-4|grok-code-fast/i.test(raw.id) ? 256000
                : this.preset.defaultCtx
        ),
        ...(typeof raw.max_completion_tokens === 'number' ? { maxOutputTokens: raw.max_completion_tokens } : {}),
        supportsTools: true, supportsThinking: this.preset.thinkingRe.test(raw.id),
        supportsCaching: this.preset.supportsCaching || (this.provider === 'cerebras' && /inkling/i.test(raw.id)), supportsVision: this.preset.visionRe.test(raw.id),
        isLoadedInVram: false,
        inputCostPer1mUsd: typeof raw.pricing?.input === 'number' ? raw.pricing.input : 0,
        outputCostPer1mUsd: typeof raw.pricing?.output === 'number' ? raw.pricing.output : 0,
        cachedReadCostPer1mUsd: 0, lastDiscoveredAt: now,
      }));
  }

  /** Builds a provider-compliant `/chat/completions` payload without `strict: true` tools. */
  buildPayload(request: LLMChatRequest): Record<string, unknown> {
    const wireMessages = toOpenAIChatMessages(request.messages, false, this.provider !== 'groq' && this.provider !== 'mistral');
    const messages = this.provider === 'mistral' ? normalizeMistralMessages(wireMessages) : wireMessages;
    const payload: Record<string, unknown> = { model: request.modelId, messages };
    if (request.tools?.length) payload.tools = toOpenAIToolDefinitions(request.tools, false);
    if (request.temperature !== undefined) payload.temperature = request.temperature;
    if (request.maxOutputTokens !== undefined) payload[this.preset.maxTokensField] = request.maxOutputTokens;
    if (this.preset.supportsReasoningEffort && this.preset.thinkingRe.test(request.modelId)) applyOpenAIThinking(payload, request);
    return payload;
  }

  private buildHeaders(apiKey: string, cacheKey?: string): Record<string, string> {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, ...(this.provider === 'xai' && cacheKey ? { 'x-grok-conv-id': cacheKey } : {}) };
  }

  /** Executes a single `/chat/completions` turn. */
  async chat(request: LLMChatRequest, apiKeyId: string | null): Promise<LLMChatResponse> {
    const apiKey = await requireApiKey(apiKeyId, this.resolveSecret, this.provider);
    const start = Date.now();
    const { data, headers } = await fetchJson<OpenAICompatResponse>(
      this.fetchFn, `${this.baseUrl}/chat/completions`,
      { method: 'POST', headers: this.buildHeaders(apiKey, request.cacheKey), body: JSON.stringify(this.buildPayload(request)) },
      this.provider,
    );
    const msg = data.choices?.[0]?.message;
    const reasoning = msg?.reasoning_content ?? msg?.reasoning ?? undefined;
    const toolCalls: NormalizedToolCall[] = (msg?.tool_calls ?? []).map((tc) => ({ id: tc.id, name: tc.function.name, arguments: parseJsonArgs(tc.function.arguments) }));
    const u = data.usage ?? data.x_groq?.usage;
    const rawIn = u?.prompt_tokens ?? 0, rawOut = u?.completion_tokens ?? 0;
    const [inputTokens, cachedReadTokens] = subtractIncluded(rawIn, u?.prompt_tokens_details?.cached_tokens ?? u?.prompt_cache_hit_tokens ?? 0);
    const [outputTokens, reasoningTokens] = subtractIncluded(rawOut, u?.completion_tokens_details?.reasoning_tokens ?? 0);
    return {
      content: msg?.content ?? '', ...(reasoning ? { reasoningContent: reasoning } : {}), toolCalls,
      usage: buildNormalizedUsage({
        requestedModelId: request.modelId, resolvedModelId: data.model ?? request.modelId,
        upstreamProviderName: this.preset.upstreamName, providerGenerationId: data.id,
        inputTokens, outputTokens, cachedReadTokens, reasoningTokens,
        totalTokens: u?.total_tokens ?? (rawIn + rawOut), latencyMs: Date.now() - start,
      }),
      rateLimits: {
        remainingRequests: parseNumericHeader(headers, 'x-ratelimit-remaining-requests'),
        remainingTokens: parseNumericHeader(headers, 'x-ratelimit-remaining-tokens'), resetAt: headers.get('x-ratelimit-reset-tokens') ?? undefined,
      },
    };
  }

  /** Streams a `/chat/completions` turn as normalized chunks. */
  async *chatStream(request: LLMChatRequest, apiKeyId: string | null = null, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    const apiKey = await requireApiKey(apiKeyId, this.resolveSecret, this.provider);
    yield* streamOpenAICompatChat({
      provider: this.provider, upstreamName: this.preset.upstreamName, baseUrl: this.baseUrl,
      headers: this.buildHeaders(apiKey, request.cacheKey),
      fetchFn: this.fetchFn, request, payload: this.buildPayload(request), signal, includeStreamOptions: this.preset.includeStreamOptions,
    });
  }
}

/** Convenience adapter defaulting `provider` to `'groq'`. */
export class GroqAdapter extends OpenAICompatAdapter {
  constructor(options: Omit<OpenAICompatAdapterOptions, 'provider'>) { super({ ...options, provider: 'groq' }); }
}
