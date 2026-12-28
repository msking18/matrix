/**
 * @fileoverview Wire types and payload/telemetry mapping helpers for `OpenRouterAdapter`.
 */

import type { DiscoveredModel, LLMChatRequest } from '../../../shared-types/src/index.ts';
import { buildByteStableMessages, toOpenAIChatMessages, toOpenAIToolDefinitions } from './adapter-utils.ts';
import { applyOpenRouterThinking } from './thinking-mapper.ts';

const OPENROUTER_NON_CHAT_RE = /:batch$|\b(?:embed|embedding|moderation|whisper|tts|audio-preview|realtime|imagen|flux|kling|sora|veo|stable-diffusion|midjourney|dall-e|lyria|rerank|voxtral|transcribe|nano-banana)\b|-tts\b|-image(?:-preview|-generation)?\b|\/(?:imagen|flux|kling|sora|veo|whisper)/i;

/** Upstream host & quantization capability returned by `/models/:slug/endpoints`. */
export interface OpenRouterEndpointInfo {
  providerName: string;
  quantization?: string;
  contextLength?: number;
  maxCompletionTokens?: number;
  supportedParameters?: string[];
}

/** Credit balance telemetry returned by `/auth/key`. */
export interface OpenRouterKeyBalance {
  limitUsd: number | null;
  limitRemainingUsd: number | null;
  usageUsd: number;
  isFreeTier: boolean;
}

/** Raw OpenRouter `/models/user` entry shape. */
export interface OpenRouterRawModel {
  id: string;
  name?: string;
  context_length?: number;
  top_provider?: { max_completion_tokens?: number };
  supported_parameters?: string[];
  architecture?: {
    modality?: string;
    input_modalities?: string[];
    output_modalities?: string[];
  };
  pricing?: { prompt?: string; completion?: string; input_cache_read?: string };
}

/** Raw OpenRouter `/chat/completions` response shape. */
export interface OpenRouterChatResponse {
  id?: string;
  model?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_details?: unknown[] | null;
      tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
    };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

/** Raw OpenRouter `/generation?id=` response shape. */
export interface OpenRouterGenerationResponse {
  data?: {
    id?: string;
    model?: string;
    provider_name?: string;
    total_cost?: number;
    cache_discount?: number;
    native_tokens_prompt?: number;
    native_tokens_completion?: number;
    native_tokens_cached?: number;
    native_tokens_reasoning?: number;
  };
}

function per1mUsd(perTokenStr?: string): number {
  const num = Number(perTokenStr ?? '0');
  return Number.isFinite(num) ? Number((num * 1_000_000).toFixed(6)) : 0;
}

/** Returns `true` when an OpenRouter model entry is a text-output chat/coding model. */
export function isOpenRouterChatModel(raw: OpenRouterRawModel): boolean {
  if (OPENROUTER_NON_CHAT_RE.test(raw.id)) return false;
  const inMods = raw.architecture?.input_modalities;
  if (Array.isArray(inMods) && inMods.length > 0 && !inMods.includes('text')) return false;
  const outMods = raw.architecture?.output_modalities;
  if (Array.isArray(outMods) && outMods.length > 0) {
    return outMods.includes('text') && !outMods.some((m) => m === 'image' || m === 'video' || m === 'audio');
  }
  const modality = raw.architecture?.modality;
  if (typeof modality === 'string' && modality.includes('->')) {
    const [inSide = '', outSide = ''] = modality.split('->');
    return /text/i.test(inSide) && /text/i.test(outSide) && !/image|video|audio/i.test(outSide);
  }
  return true;
}

function detectOpenRouterVision(arch?: OpenRouterRawModel['architecture']): boolean {
  if (Array.isArray(arch?.input_modalities)) {
    return arch.input_modalities.includes('image');
  }
  const modality = arch?.modality;
  if (typeof modality === 'string' && modality.includes('->')) {
    return /image/i.test(modality.split('->')[0] ?? '');
  }
  return /image/i.test(modality ?? '');
}

/** Maps a raw OpenRouter model record into Matrix `DiscoveredModel`. */
export function mapOpenRouterModel(
  raw: OpenRouterRawModel,
  apiKeyId: string | null,
  discoveredAt: string,
): DiscoveredModel {
  const params = raw.supported_parameters ?? [];
  return {
    id: `${apiKeyId}::${raw.id}`,
    apiKeyId,
    provider: 'openrouter',
    modelId: raw.id,
    displayName: raw.name ?? raw.id,
    contextWindow: raw.context_length ?? 0,
    maxOutputTokens: raw.top_provider?.max_completion_tokens,
    supportsTools: params.includes('tools'),
    supportsThinking: params.includes('reasoning') || params.includes('include_reasoning'),
    supportsCaching: Boolean(raw.pricing?.input_cache_read),
    supportsVision: detectOpenRouterVision(raw.architecture),
    isLoadedInVram: false,
    inputCostPer1mUsd: per1mUsd(raw.pricing?.prompt),
    outputCostPer1mUsd: per1mUsd(raw.pricing?.completion),
    cachedReadCostPer1mUsd: per1mUsd(raw.pricing?.input_cache_read),
    lastDiscoveredAt: discoveredAt,
  };
}

/** Builds an OpenRouter `/chat/completions` payload without forcing quantization/parameter filters. */
export function buildOpenRouterPayload(request: LLMChatRequest): Record<string, unknown> {
  const prefs = request.openRouterProviderPrefs;
  const provider: Record<string, unknown> = {};
  if (prefs?.order !== undefined) provider.order = prefs.order;
  if (prefs?.allowFallbacks !== undefined) provider.allow_fallbacks = prefs.allowFallbacks;
  if (prefs?.requireParameters !== undefined) provider.require_parameters = prefs.requireParameters;
  if (prefs?.zdr === true) { provider.zdr = true; provider.data_collection = 'deny'; }
  else if (prefs?.zdr === false) provider.data_collection = 'allow';
  if (prefs?.quantizations !== undefined) provider.quantizations = prefs.quantizations;

  const ordered = buildByteStableMessages(request.messages);
  const wireMessages = toOpenAIChatMessages(ordered);
  ordered.forEach((m, i) => {
    if (m.role === 'assistant' && m.reasoningDetails?.length && wireMessages[i]) {
      wireMessages[i].reasoning_details = m.reasoningDetails;
    }
  });
  if (/^(anthropic|google)\//i.test(request.modelId)) {
    const isAnthropic = /^anthropic\//i.test(request.modelId);
    const cacheCtrl = request.cacheTtl === 'extended' && isAnthropic
      ? { type: 'ephemeral', ttl: '1h' }
      : { type: 'ephemeral' };
    ordered.forEach((m, i) => {
      if ((!isAnthropic && m.role === 'tool') || !m.cacheBreakpoint || m.content.length === 0 || !wireMessages[i]) return;
      const cur = wireMessages[i].content;
      if (Array.isArray(cur) && cur.length > 0) {
        (cur[cur.length - 1] as Record<string, unknown>).cache_control = cacheCtrl;
      } else {
        wireMessages[i].content = [{ type: 'text', text: m.content, cache_control: cacheCtrl }];
      }
    });
  }

  const payload: Record<string, unknown> = {
    model: request.modelId,
    messages: wireMessages,
  };
  if (Object.keys(provider).length > 0) payload.provider = provider;
  if (request.fallbackModels?.length) {
    payload.models = [request.modelId, ...request.fallbackModels];
  }
  const useNativeWebSearch = Boolean(request.nativeWebSearch) && !/:free$/i.test(request.modelId) && request.modelId !== 'openrouter/free';
  const fnTools = useNativeWebSearch
    ? (request.tools ?? []).filter((t) => t.name !== 'web_search')
    : (request.tools ?? []);
  const orTools: Array<Record<string, unknown>> = fnTools.length
    ? toOpenAIToolDefinitions(fnTools, false)
    : [];
  if (useNativeWebSearch) {
    orTools.push({ type: 'openrouter:web_search' });
  }
  if (orTools.length > 0) payload.tools = orTools;
  if (request.temperature !== undefined) payload.temperature = request.temperature;
  if (request.maxOutputTokens !== undefined) payload.max_tokens = request.maxOutputTokens;
  applyOpenRouterThinking(payload, request);
  return payload;
}
