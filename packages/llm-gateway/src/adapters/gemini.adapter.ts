/**
 * @fileoverview Google Gemini LLM adapter targeting the modern `@google/genai`
 * v1beta REST/SDK contract (`thinkingConfig`, `cachedContent`, `functionDeclarations`).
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
  buildNormalizedUsage, fetchJson, requireApiKey, subtractIncluded,
  type FetchLike, type SecretResolver,
} from './adapter-utils.ts';
import { streamGeminiChat } from './cloud-streams.ts';
import { buildGeminiPayload } from './gemini-payload.helper.ts';

export { buildGeminiPayload };

/** Configuration options for `GeminiAdapter`. */
export interface GeminiAdapterOptions {
  resolveSecret: SecretResolver;
  fetchFn?: FetchLike;
  baseUrl?: string;
}

interface GeminiGenerateResponse {
  modelVersion?: string;
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string; thought?: boolean; thoughtSignature?: string; thought_signature?: string; functionCall?: { id?: string; name: string; args?: Record<string, unknown> } }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
}

const GEMINI_NON_CHAT_RE = /(?:^|\/)(?:imagen|veo|lyria|aqa|text-embedding|embedding|gemini-embedding|chat-bison|text-bison|embedding-gecko)|(?:-tts\b|-image(?:-[a-z0-9-]+)?\b|nano-banana|embedding|imagen|veo|lyria|robotics|computer-use|transcribe|native-audio|speech)/i;

/** Gemini provider adapter compatible with Google `@google/genai` v1beta shapes. */
export class GeminiAdapter implements LLMProviderAdapter {
  readonly provider = 'gemini' as const;
  private readonly resolveSecret: SecretResolver;
  private readonly fetchFn: FetchLike;
  private readonly baseUrl: string;

  /** Creates a new `GeminiAdapter` instance. */
  constructor(options: GeminiAdapterOptions) {
    this.resolveSecret = options.resolveSecret;
    this.fetchFn = options.fetchFn ?? fetch;
    this.baseUrl = (options.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');
  }

  /** Discovers available Gemini models and capability metadata for the given API key. */
  async discoverModels(apiKeyId: string | null, options?: DiscoverModelsOptions): Promise<DiscoveredModel[]> {
    const apiKey = await requireApiKey(apiKeyId, this.resolveSecret, this.provider);
    const { data } = await fetchJson<{
      models?: Array<{
        name: string;
        displayName?: string;
        inputTokenLimit?: number;
        outputTokenLimit?: number;
        supportedGenerationMethods?: string[];
        thinking?: boolean | Record<string, unknown>;
      }>;
    }>(
      this.fetchFn,
      `${this.baseUrl}/models`,
      { method: 'GET', headers: { 'x-goog-api-key': apiKey } },
      this.provider,
    );
    const now = new Date().toISOString();
    return (data.models ?? [])
      .filter((raw) => {
        if (options?.includeNonChat) return true;
        const modelId = raw.name.replace(/^models\//, '');
        const methods = raw.supportedGenerationMethods ?? [];
        if (methods.length > 0 && !methods.includes('generateContent')) return false;
        return !GEMINI_NON_CHAT_RE.test(modelId);
      })
      .map((raw) => {
        const modelId = raw.name.replace(/^models\//, '');
        const methods = raw.supportedGenerationMethods ?? [];
        const supportsChat = methods.includes('generateContent');
        return {
          id: `${apiKeyId}::${modelId}`,
          apiKeyId,
          provider: this.provider,
          modelId,
          displayName: raw.displayName ?? modelId,
          contextWindow: raw.inputTokenLimit ?? 0,
          maxOutputTokens: raw.outputTokenLimit,
          supportsTools: supportsChat,
          supportsThinking:
            !/(-tts\b|-image(?:-[a-z0-9-]+)?\b|nano-banana|embedding|imagen|veo|transcribe|native-audio|speech)/i.test(modelId) &&
            (Boolean(raw.thinking) || /2\.5|gemini-(?:[34]|helium)|thinking|deep-research/i.test(modelId)),
          supportsCaching: methods.includes('createCachedContent'),
          supportsVision: supportsChat,
          isLoadedInVram: false,
          inputCostPer1mUsd: 0,
          outputCostPer1mUsd: 0,
          cachedReadCostPer1mUsd: 0,
          lastDiscoveredAt: now,
        };
      });
  }

  /** Executes a single `@google/genai`-compatible `generateContent` turn. */
  async chat(request: LLMChatRequest, apiKeyId: string | null): Promise<LLMChatResponse> {
    const apiKey = await requireApiKey(apiKeyId, this.resolveSecret, this.provider);
    const start = Date.now();
    const { data } = await fetchJson<GeminiGenerateResponse>(
      this.fetchFn,
      `${this.baseUrl}/models/${encodeURIComponent(request.modelId.replace(/^models\//, ''))}:generateContent`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }, body: JSON.stringify(buildGeminiPayload(request)) },
      this.provider,
    );
    const latencyMs = Date.now() - start;

    let content = '';
    let reasoningContent = '';
    const toolCalls: NormalizedToolCall[] = [];
    (data.candidates?.[0]?.content?.parts ?? []).forEach((part, index) => {
      if (part.thought && part.text) reasoningContent += part.text;
      else if (part.text) content += part.text;
      if (part.functionCall) {
        const sig = part.thoughtSignature ?? part.thought_signature;
        toolCalls.push({ id: part.functionCall.id ?? `gemini_call_${index}`, name: part.functionCall.name, arguments: part.functionCall.args ?? {}, ...(sig ? { thoughtSignature: sig } : {}) });
      }
    });

    const meta = data.usageMetadata ?? {};
    const reqBare = request.modelId.replace(/^models\//, '');
    const verBare = data.modelVersion?.replace(/^models\//, '');
    const resolvedModelId = verBare && verBare !== reqBare ? verBare : request.modelId;
    const [inputTokens, cachedReadTokens] = subtractIncluded(meta.promptTokenCount ?? 0, meta.cachedContentTokenCount ?? 0);
    return {
      content,
      ...(reasoningContent ? { reasoningContent } : {}),
      toolCalls,
      usage: buildNormalizedUsage({
        requestedModelId: request.modelId, resolvedModelId, upstreamProviderName: 'Google Gemini API',
        inputTokens, outputTokens: meta.candidatesTokenCount ?? 0,
        cachedReadTokens, reasoningTokens: meta.thoughtsTokenCount ?? 0,
        totalTokens: meta.totalTokenCount ?? ((meta.promptTokenCount ?? 0) + (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0)),
        latencyMs,
      }),
    };
  }

  /** Executes a streaming `@google/genai`-compatible `:streamGenerateContent` turn. */
  async *chatStream(
    request: LLMChatRequest,
    apiKeyId: string | null = null,
    signal?: AbortSignal,
  ): AsyncIterable<StreamChunk> {
    yield* streamGeminiChat({
      baseUrl: this.baseUrl, fetchFn: this.fetchFn, resolveSecret: this.resolveSecret,
      request, payload: buildGeminiPayload(request), apiKeyId, signal,
    });
  }
}
