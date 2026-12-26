/**
 * @fileoverview Normalized streaming chunk contracts emitted by LLM provider adapters.
 */

import type {
  LLMChatResponse,
  NormalizedTokenUsage,
  NormalizedToolCall,
} from './provider.types.ts';

/** Discriminator for normalized streaming chunks emitted by `LLMProviderAdapter.chatStream`. */
export type StreamChunkType = 'thought' | 'text' | 'tool_call' | 'usage' | 'done';

/** Single normalized streaming delta or terminal telemetry payload for an LLM turn. */
export interface StreamChunk {
  /** Chunk discriminator identifying which optional payload fields are populated. */
  type: StreamChunkType;
  /** Incremental reasoning (`thought`) or assistant text (`text`) delta. */
  text?: string;
  /** Optional thinking-block cryptographic signature delta (e.g. Anthropic `signature_delta`). */
  signature?: string;
  /** Optional opaque redacted thinking payload (e.g. Anthropic `redacted_thinking.data`). */
  redactedData?: string;
  /** Optional raw reasoning content delta (e.g. DeepSeek `reasoning_content`). */
  reasoningContent?: string;
  /** Optional opaque provider reasoning detail blocks (e.g. OpenRouter `reasoning_details`). */
  reasoningDetails?: unknown[];
  /** Normalized tool invocation emitted when `type === 'tool_call'`. */
  toolCall?: NormalizedToolCall;
  /** Final normalized token/cost telemetry emitted when `type === 'usage'`. */
  usage?: NormalizedTokenUsage;
  /** Live provider rate-limit headers captured from the streaming HTTP response. */
  rateLimits?: LLMChatResponse['rateLimits'];
  /** Terminal provider finish/stop reason emitted on `type === 'done'` (e.g. `stop`, `length`, `max_tokens`). */
  finishReason?: string;
}
