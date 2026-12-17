/**
 * @fileoverview Anthropic Claude LLM adapter supporting prompt cache breakpoints,
 * extended thinking budgets, and rate-limit header telemetry.
 */

import type {
  DiscoveredModel,
  LLMChatRequest,
  LLMChatResponse,
  LLMProviderAdapter,
  NormalizedToolCall,
  StreamChunk,
} from '../../../shared-types/src/index.ts';
import {
  buildNormalizedUsage, fetchJson, parseNumericHeader, requireApiKey,
  type FetchLike, type SecretResolver,
} from './adapter-utils.ts';
import { buildAnthropicPayload } from './anthropic-payload.helper.ts';
import { streamAnthropicChat } from './cloud-streams.ts';

export { buildAnthropicPayload };

/** Configuration options for `AnthropicAdapter`. */
export interface AnthropicAdapterOptions {
  resolveSecret: SecretResolver;
  fetchFn?: FetchLike;
  baseUrl?: string;
  anthropicVersion?: string;
}

interface AnthropicMessagesResponse {
  id?: string;
  content?: Array<{
    type: 'text' | 'thinking' | 'tool_use';
    text?: string;
    thinking?: string;
    id?: string;
    name?: string;
    input?: Record<string, unknown>;
  }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

/** Anthropic Messages API adapter with prompt caching and rate-limit telemetry. */
export class AnthropicAdapter implements LLMProviderAdapter {
  readonly provider = 'anthropic' as const;
  private readonly resolveSecret: SecretResolver;
  private readonly fetchFn: FetchLike;
  private readonly baseUrl: string;
  private readonly anthropicVersion: string;

  /** Creates a new `AnthropicAdapter` instance. */
  constructor(options: AnthropicAdapterOptions) {
    this.resolveSecret = options.resolveSecret;
    this.fetchFn = options.fetchFn ?? fetch;
    this.baseUrl = (options.baseUrl ?? 'https://api.anthropic.com/v1').replace(/\/$/, '');
    this.anthropicVersion = options.anthropicVersion ?? '2023-06-01';
  }

  /** Discovers available Anthropic models for the given API key. */
  async discoverModels(apiKeyId: string | null): Promise<DiscoveredModel[]> {
    const apiKey = await requireApiKey(apiKeyId, this.resolveSecret, this.provider);
    const { data } = await fetchJson<{
      data?: Array<{
        id: string;
        display_name?: string;
        max_tokens?: number;
        max_input_tokens?: number;
        capabilities?: { thinking?: { supported?: boolean } };
      }>;
    }>(
    this.fetchFn,
    `${this.baseUrl}/models`,
    { method: 'GET', headers: { 'x-api-key': apiKey, 'anthropic-version': this.anthropicVersion } },
    this.provider,
  );
    const now = new Date().toISOString();
    return (data.data ?? []).map((raw) => ({
      id: `${apiKeyId}::${raw.id}`,
      apiKeyId,
      provider: this.provider,
      modelId: raw.id,
      displayName: raw.display_name ?? raw.id,
      contextWindow: raw.max_input_tokens ?? 200000,
      maxOutputTokens: raw.max_tokens ?? 8192,
      supportsTools: true,
      supportsThinking:
        raw.capabilities?.thinking?.supported ??
        /3[.-]7|claude-[4-9]|(?:fable|mythos|sonnet|opus|haiku)-[4-9]|fable|mythos|thinking/i.test(raw.id),
      supportsCaching: true,
      supportsVision: true,
      isLoadedInVram: false,
      inputCostPer1mUsd: 0,
      outputCostPer1mUsd: 0,
      cachedReadCostPer1mUsd: 0,
      lastDiscoveredAt: now,
    }));
  }

  /** Executes a single Anthropic `/messages` turn with ephemeral cache breakpoints. */
  async chat(request: LLMChatRequest, apiKeyId: string | null): Promise<LLMChatResponse> {
    const apiKey = await requireApiKey(apiKeyId, this.resolveSecret, this.provider);
    const start = Date.now();
    const payload = buildAnthropicPayload(request);
    const hasBinding = Boolean((payload.thinking as { block_binding?: unknown } | undefined)?.block_binding);
    const { data, headers } = await fetchJson<AnthropicMessagesResponse>(
      this.fetchFn,
      `${this.baseUrl}/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': this.anthropicVersion,
          ...(hasBinding ? { 'anthropic-beta': 'thinking-binding-controls-2026-08-01' } : {}),
        },
        body: JSON.stringify(payload),
      },
      this.provider,
    );
    const latencyMs = Date.now() - start;

    let content = '';
    let reasoningContent = '';
    const toolCalls: NormalizedToolCall[] = [];
    for (const block of data.content ?? []) {
      if (block.type === 'text' && block.text) content += block.text;
      else if (block.type === 'thinking' && block.thinking) reasoningContent += block.thinking;
      else if (block.type === 'tool_use' && block.name) {
        toolCalls.push({ id: block.id ?? `anthropic_call_${toolCalls.length}`, name: block.name, arguments: block.input ?? {} });
      }
    }

    const inputTokens = data.usage?.input_tokens ?? 0;
    const outputTokens = data.usage?.output_tokens ?? 0;
    const cachedReadTokens = data.usage?.cache_read_input_tokens ?? 0;
    const cachedWriteTokens = data.usage?.cache_creation_input_tokens ?? 0;

    return {
      content,
      ...(reasoningContent ? { reasoningContent } : {}),
      toolCalls,
      usage: buildNormalizedUsage({
        requestedModelId: request.modelId, upstreamProviderName: 'Anthropic API', providerGenerationId: data.id,
        inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens,
        totalTokens: inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens, latencyMs,
      }),
      rateLimits: {
        remainingRequests: parseNumericHeader(headers, 'anthropic-ratelimit-requests-remaining'),
        remainingTokens: parseNumericHeader(headers, 'anthropic-ratelimit-tokens-remaining'),
        resetAt: headers.get('anthropic-ratelimit-tokens-reset') ?? undefined,
      },
    };
  }

  /** Streams an Anthropic `/messages` turn as normalized chunks. */
  async *chatStream(
    request: LLMChatRequest,
    apiKeyId: string | null = null,
    signal?: AbortSignal,
  ): AsyncIterable<StreamChunk> {
    yield* streamAnthropicChat({
      baseUrl: this.baseUrl, anthropicVersion: this.anthropicVersion, fetchFn: this.fetchFn,
      resolveSecret: this.resolveSecret, request, payload: buildAnthropicPayload(request), apiKeyId, signal,
    });
  }
}
