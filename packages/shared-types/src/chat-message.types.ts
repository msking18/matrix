/**
 * @fileoverview Normalized chat message, tool definition/call, token usage,
 * and LLM request/response contracts shared across all provider adapters.
 */

import type { AgentRole, ThinkingLevel } from './provider.types.ts';

/**
 * Normalized token, cost, and provider-resolution telemetry returned by every gateway turn.
 * Separates `requestedModelId` from `resolvedModelId` so OpenRouter dynamic swaps are tracked accurately.
 */
export interface NormalizedTokenUsage {
  /** Model requested by Matrix or the user (e.g., `openrouter/auto`). */
  requestedModelId: string;
  /** Actual model ID that generated the response. */
  resolvedModelId: string;
  /** Underlying compute host if routed (e.g., `AWS Bedrock`, `Google Vertex`, `Local Ollama`). */
  upstreamProviderName?: string;
  /** Provider-assigned generation ID (e.g., OpenRouter `gen-...`) for post-turn reconciliation. */
  providerGenerationId?: string;
  /** Prompt tokens counted by the resolved model's native tokenizer. */
  inputTokens: number;
  /** Completion tokens counted by the resolved model's native tokenizer. */
  outputTokens: number;
  /** Tokens served from provider prompt cache. */
  cachedReadTokens: number;
  /** Tokens written into provider prompt cache. */
  cachedWriteTokens: number;
  /** Extended thinking or reasoning tokens (Gemini thinking, Claude thinking, OpenAI o-series). */
  reasoningTokens: number;
  /** Aggregate total tokens for the turn. */
  totalTokens: number;
  /** Authoritative USD cost for the turn (`0` for local runtimes). */
  exactCostUsd: number;
  /** USD saved via prompt caching, when reported by provider. */
  cacheDiscountUsd?: number;
  /** Total end-to-end request latency in milliseconds. */
  latencyMs: number;
  /** Time to first streamed chunk in milliseconds. */
  timeToFirstTokenMs: number;
  /** True when the resolved model differs from the requested model. */
  wasProviderSwapped: boolean;
}

/** Tool schema definition normalized across all LLM provider adapters. */
export interface NormalizedToolDefinition {
  /** Unique tool identifier. */
  name: string;
  /** Human- and model-readable tool description. */
  description: string;
  /** JSON Schema object describing accepted tool parameters. */
  parametersSchema: Record<string, unknown>;
  /** Opt-in strict structured-output schema enforcement (OpenAI `strict: true`). */
  strict?: boolean;
}

/** Tool invocation requested by an LLM turn. */
export interface NormalizedToolCall {
  /** Call correlation ID. */
  id: string;
  /** Name of the invoked tool. */
  name: string;
  /** Parsed JSON arguments object. */
  arguments: Record<string, unknown>;
  /** Optional provider thought signature (e.g. Gemini functionCall thoughtSignature). */
  thoughtSignature?: string;
  /** Non-fatal argument JSON parse/truncation error captured by the streaming adapter. */
  parseError?: string;
}

/** Multimodal attachment part carried alongside a user chat message. */
export interface ChatAttachmentPart {
  kind: 'image' | 'text';
  name: string;
  mimeType: string;
  contentBase64?: string;
  textContent?: string;
}

/** Preserved provider thinking or redacted_thinking block for multi-turn replay. */
export interface ThinkingBlockPart {
  type: 'thinking' | 'redacted_thinking';
  thinking?: string;
  signature?: string;
  data?: string;
}

/** Single chat message inside a normalized gateway request. */
export interface ChatMessage {
  /** Message author role. */
  role: 'system' | 'user' | 'assistant' | 'tool';
  /** Message text content (scrubbed by DLP firewall before dispatch). */
  content: string;
  /** Optional cache breakpoint hint for prefix cache optimization. */
  cacheBreakpoint?: boolean;
  /** Optional tool call identifier when `role === 'tool'`. */
  toolCallId?: string;
  /** Optional tool name when `role === 'tool'`. */
  toolName?: string;
  toolCalls?: NormalizedToolCall[];
  /** Optional multimodal attachments (e.g. base64 images) on user messages. */
  attachments?: ChatAttachmentPart[];
  /** Optional provider thinking blocks (e.g. Anthropic thinking + signature) for replay. */
  thinkingBlocks?: ThinkingBlockPart[];
  /** Optional raw reasoning content on assistant messages (e.g. DeepSeek reasoner). */
  reasoningContent?: string;
  /** Optional opaque provider reasoning detail blocks (e.g. OpenRouter `reasoning_details`) for replay. */
  reasoningDetails?: unknown[];
}

/** Provider-agnostic chat/generation request accepted by `LLMProviderAdapter`. */
export interface LLMChatRequest {
  /** Target model identifier. */
  modelId: string;
  /** Ordered fallback model IDs (used by OpenRouter or SmartRouter). */
  fallbackModels?: string[];
  /** Execution role for metering attribution. */
  role: AgentRole;
  /** Ordered messages, with static rules/skills placed first for prefix caching. */
  messages: ChatMessage[];
  /** Available normalized tools. */
  tools?: NormalizedToolDefinition[];
  /** Tool selection policy forwarded to supporting providers. */
  toolChoice?: 'auto' | 'none' | 'required';
  /** Whether the model may invoke multiple tools in parallel. */
  parallelToolCalls?: boolean;
  /** Sampling temperature override. */
  temperature?: number;
  /** Maximum completion token cap. */
  maxOutputTokens?: number;
  /** Thinking token budget (for Gemini `thinkingConfig`, Claude, or OpenAI reasoning). */
  thinkingBudgetTokens?: number;
  thinkingLevel?: ThinkingLevel;
  /** Optional opt-in to provider-native web search / grounding tools (Gemini googleSearch / Anthropic web_search / OpenAI Responses web_search / OpenRouter openrouter:web_search on paid tool-capable models). */
  nativeWebSearch?: boolean;
  /** Optional per-conversation/node cache affinity key for provider KV routing. */
  cacheKey?: string;
  /** Optional prompt cache TTL policy ('default' = provider standard, 'extended' = 1h Anthropic/OpenRouter, 24h OpenAI). */
  cacheTtl?: 'default' | 'extended';
  /** OpenRouter provider routing guardrails (require_parameters, quantizations). */
  openRouterProviderPrefs?: {
    order?: string[];
    allowFallbacks?: boolean;
    requireParameters?: boolean;
    quantizations?: string[];
    zdr?: boolean;
  };
}

/** Normalized response returned from a single gateway turn. */
export interface LLMChatResponse {
  /** Primary assistant text output. */
  content: string;
  /** Optional reasoning/thinking summary text. */
  reasoningContent?: string;
  /** Optional opaque provider reasoning detail blocks (e.g. OpenRouter `reasoning_details`). */
  reasoningDetails?: unknown[];
  /** Tool calls requested by the model. */
  toolCalls: NormalizedToolCall[];
  /** Normalized token and cost telemetry. */
  usage: NormalizedTokenUsage;
  /** Live provider rate-limit headers captured from the HTTP response. */
  rateLimits?: {
    remainingRequests?: number;
    remainingTokens?: number;
    resetAt?: string;
  };
}
