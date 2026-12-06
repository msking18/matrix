/**
 * @fileoverview Tool-definition schema mapping, chat message prefix ordering,
 * argument JSON parsing, and normalized token usage builders for LLM adapters.
 */

import { createHash } from 'node:crypto';
import type {
  ChatMessage,
  NormalizedTokenUsage,
  NormalizedToolDefinition,
} from '../../../shared-types/src/index.ts';

/** Parses a JSON tool-argument string into a plain object without throwing. */
export function parseJsonArgs(rawArgs?: string): Record<string, unknown> {
  if (!rawArgs) return {};
  try {
    const parsed = JSON.parse(rawArgs) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Orders messages into a byte-stable prefix layout by hoisting static `system`
 * messages first while preserving all non-system messages in their original order.
 */
export function buildByteStableMessages(messages: ChatMessage[]): ChatMessage[] {
  const systemPrefix: ChatMessage[] = [];
  const conversation: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role === 'system') systemPrefix.push(message);
    else conversation.push(message);
  }
  return [...systemPrefix, ...conversation];
}

/** Converts normalized `ChatMessage[]` into OpenAI-compatible (or Ollama object-args) wire messages. */
export function toOpenAIChatMessages(
  messages: ChatMessage[],
  toolArgsAsObject = false,
  includeReasoningContent = true,
): Array<Record<string, unknown>> {
  return buildByteStableMessages(messages).map((m) => {
    const imageAtts = m.role === 'user'
      ? (m.attachments ?? []).filter((a) => a.kind === 'image' && Boolean(a.contentBase64))
      : [];
    const content: unknown = imageAtts.length > 0
      ? [
          { type: 'text', text: m.content },
          ...imageAtts.map((a) => ({
            type: 'image_url',
            image_url: { url: `data:${a.mimeType};base64,${a.contentBase64}` },
          })),
        ]
      : m.content;
    return {
      role: m.role,
      content,
      ...(includeReasoningContent && m.role === 'assistant' && m.reasoningContent ? { reasoning_content: m.reasoningContent } : {}),
      ...(m.role === 'tool' && m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
      ...(m.role === 'tool' && m.toolName ? { name: m.toolName } : {}),
      ...(m.role === 'assistant' && m.toolCalls?.length
        ? {
            tool_calls: m.toolCalls.map((tc) => ({
              id: tc.id,
              type: 'function',
              function: {
                name: tc.name,
                arguments: toolArgsAsObject ? (tc.arguments ?? {}) : JSON.stringify(tc.arguments ?? {}),
              },
            })),
          }
        : {}),
    };
  });
}

const MISTRAL_ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const MISTRAL_ID_RE = /^[a-zA-Z0-9]{9}$/;

function toMistralId(rawId: string, used: Set<string>): string {
  if (MISTRAL_ID_RE.test(rawId) && !used.has(rawId)) return rawId;
  for (let nonce = 0; nonce < 100; nonce++) {
    const digest = createHash('sha256').update(nonce === 0 ? rawId : `${rawId}:${nonce}`).digest();
    let id = '';
    for (let i = 0; i < 9; i++) id += MISTRAL_ALNUM[digest[i]! % MISTRAL_ALNUM.length];
    if (!used.has(id)) return id;
  }
  return 'm00000000';
}

/** Sanitizes OpenAI-format wire messages so Mistral `tool_call_id`s are 9-char alphanumeric consistently. */
export function sanitizeMistralToolCallIds(
  messages: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const idMap = new Map<string, string>();
  const used = new Set<string>();
  const mapId = (raw: string): string => {
    const existing = idMap.get(raw);
    if (existing) return existing;
    const next = toMistralId(raw, used);
    idMap.set(raw, next);
    used.add(next);
    return next;
  };
  return messages.map((msg) => {
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      return {
        ...msg,
        tool_calls: (msg.tool_calls as Array<Record<string, unknown>>).map((tc) =>
          typeof tc.id === 'string' ? { ...tc, id: mapId(tc.id) } : tc,
        ),
      };
    }
    if (msg.role === 'tool' && typeof msg.tool_call_id === 'string') {
      return { ...msg, tool_call_id: mapId(msg.tool_call_id) };
    }
    return msg;
  });
}

/** Converts normalized tool definitions into OpenAI-compatible function tools. */
export function toOpenAIToolDefinitions(
  tools: NormalizedToolDefinition[],
  strict = false,
): Array<Record<string, unknown>> {
  return tools.map((t) => {
    const useStrict = t.strict !== undefined ? t.strict : strict;
    return {
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parametersSchema,
        ...(useStrict ? { strict: true } : {}),
      },
    };
  });
}

/** Splits a provider total into `[remainder, includedSubset]` without underflow or double-counting. */
export function subtractIncluded(total: number, subset: number): [number, number] {
  const sub = Math.max(0, Math.min(total, subset));
  return [Math.max(0, total - sub), sub];
}

/** Builds a normalized token usage record with sensible defaults. */
export function buildNormalizedUsage(
  params: Partial<NormalizedTokenUsage> & {
    requestedModelId: string;
    resolvedModelId?: string;
    latencyMs: number;
  },
): NormalizedTokenUsage {
  const inputTokens = params.inputTokens ?? 0;
  const outputTokens = params.outputTokens ?? 0;
  const cachedReadTokens = params.cachedReadTokens ?? 0;
  const cachedWriteTokens = params.cachedWriteTokens ?? 0;
  const reasoningTokens = params.reasoningTokens ?? 0;
  const resolvedModelId = params.resolvedModelId ?? params.requestedModelId;
  return {
    requestedModelId: params.requestedModelId,
    resolvedModelId,
    upstreamProviderName: params.upstreamProviderName,
    providerGenerationId: params.providerGenerationId,
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    reasoningTokens,
    totalTokens: params.totalTokens ?? inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens + reasoningTokens,
    exactCostUsd: params.exactCostUsd ?? 0,
    cacheDiscountUsd: params.cacheDiscountUsd,
    latencyMs: params.latencyMs,
    timeToFirstTokenMs: params.timeToFirstTokenMs ?? params.latencyMs,
    wasProviderSwapped: params.wasProviderSwapped ?? resolvedModelId !== params.requestedModelId,
  };
}
