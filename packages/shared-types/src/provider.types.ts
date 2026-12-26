/**
 * @fileoverview Shared provider, normalized token usage, model discovery, and
 * LLM gateway adapter contracts for the Matrix orchestrator.
 *
 * Invariant: Gemini integrations must always target `@google/genai` (never `@google/generative-ai`).
 */

import type { StreamChunk } from './stream.types.ts';
import type { LLMChatRequest, LLMChatResponse } from './chat-message.types.ts';

export type {
  ChatAttachmentPart,
  ChatMessage,
  LLMChatRequest,
  LLMChatResponse,
  NormalizedTokenUsage,
  NormalizedToolCall,
  NormalizedToolDefinition,
  ThinkingBlockPart,
} from './chat-message.types.ts';

/** Supported cloud and local LLM provider identifiers. */
export type ProviderId =
  | 'gemini' | 'anthropic' | 'openai' | 'openrouter'
  | 'groq' | 'deepseek' | 'xai' | 'mistral' | 'together' | 'cerebras'
  | 'ollama' | 'lm-studio' | 'llama-cpp' | 'vllm';

/** Execution role assigned to an agent turn or node. */
export type AgentRole = 'planner' | 'coder' | 'reviewer' | 'router' | 'cli-passthrough';

/** Normalized thinking/reasoning intensity level across all LLM providers. */
export type ThinkingLevel = 'auto' | 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Dynamically discovered model capability record stored per API key or local runtime. */
export interface DiscoveredModel {
  /** Composite identifier (`<apiKeyId>::<modelId>` or `local::<runtime>::<modelId>`). */
  id: string;
  /** Associated API key ID, or `null` for keyless local runtimes. */
  apiKeyId: string | null;
  /** Provider or local runtime family. */
  provider: ProviderId;
  /** Canonical provider model identifier. */
  modelId: string;
  /** Human-friendly label for UI display. */
  displayName: string;
  /** Maximum supported input context window in tokens. */
  contextWindow: number;
  /** Maximum supported output tokens, if known. */
  maxOutputTokens?: number;
  /** Whether the model supports native function/tool calling. */
  supportsTools: boolean;
  /** Whether the model supports thinking/reasoning configuration. */
  supportsThinking: boolean;
  /** Whether the model supports context/prompt caching. */
  supportsCaching: boolean;
  /** Whether the model accepts multimodal image inputs. */
  supportsVision: boolean;
  /** Model quantization (e.g., `Q4_K_M`, `bf16`, `fp8`). */
  quantization?: string;
  /** Estimated VRAM requirement in MB for local weights + default KV cache. */
  estimatedVramMb?: number;
  /** Live memory residency status (`true` when currently loaded in VRAM). */
  isLoadedInVram: boolean;
  isVisible?: boolean;
  defaultThinkingLevel?: ThinkingLevel;
  /** Input token price in USD per 1M tokens. */
  inputCostPer1mUsd: number;
  /** Output token price in USD per 1M tokens. */
  outputCostPer1mUsd: number;
  /** Cached read token price in USD per 1M tokens. */
  cachedReadCostPer1mUsd: number;
  /** Serialized OpenRouter `/endpoints` host availability metadata. */
  upstreamEndpointsJson?: string;
  /** ISO-8601 timestamp of last successful capability discovery. */
  lastDiscoveredAt: string;
}

/** Optional flags controlling model discovery filtering behavior. */
export interface DiscoverModelsOptions {
  /** When `true`, include non-chat/media/embedding models normally filtered out. */
  includeNonChat?: boolean;
}

/** Common interface implemented by every cloud and local LLM provider adapter. */
export interface LLMProviderAdapter {
  /** Canonical provider identifier. */
  readonly provider: ProviderId;
  /** Discovers available models and capabilities for the given API key or local endpoint. */
  discoverModels(apiKeyId: string | null, options?: DiscoverModelsOptions): Promise<DiscoveredModel[]>;
  /** Executes a single normalized completion turn. */
  chat(request: LLMChatRequest, apiKeyId: string | null): Promise<LLMChatResponse>;
  /** Executes a single normalized streaming completion turn. */
  chatStream?(request: LLMChatRequest, apiKeyId: string | null, signal?: AbortSignal): AsyncIterable<StreamChunk>;
}
