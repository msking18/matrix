/**
 * @fileoverview Wire-format parsers and response formatters for the OpenAI
 * (`/v1/chat/completions`) and Anthropic (`/v1/messages`) loopback passthrough endpoints.
 */

import { randomUUID } from 'node:crypto';
import type {
  ChatMessage,
  LLMChatRequest,
  LLMChatResponse,
  NormalizedToolDefinition,
} from '../../../shared-types/src/index.ts';
import type { DlpSecretFirewall } from '../../../security-vault/src/index.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Extracts plain text from string or multi-block message content arrays. */
function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item);
    } else if (isRecord(item)) {
      if (typeof item.text === 'string') parts.push(item.text);
      else if (item.content !== undefined) {
        const nested = extractContentText(item.content);
        if (nested.length > 0) parts.push(nested);
      }
    }
  }
  return parts.join('\n');
}

function normalizeRole(role: unknown): ChatMessage['role'] {
  if (role === 'system' || role === 'user' || role === 'assistant' || role === 'tool') return role;
  if (role === 'developer') return 'system';
  return 'user';
}

function scrubMessages(rawMessages: unknown, dlpFirewall: DlpSecretFirewall): ChatMessage[] {
  if (!Array.isArray(rawMessages)) return [];
  const messages: ChatMessage[] = [];
  for (const item of rawMessages) {
    if (!isRecord(item)) continue;
    const rawText = extractContentText(item.content);
    const { sanitizedText } = dlpFirewall.scrub(rawText);
    const msg: ChatMessage = {
      role: normalizeRole(item.role),
      content: sanitizedText,
    };
    if (typeof item.tool_call_id === 'string') msg.toolCallId = item.tool_call_id;
    if (typeof item.name === 'string') msg.toolName = item.name;
    messages.push(msg);
  }
  return messages;
}

function mapOpenAITools(rawTools: unknown): NormalizedToolDefinition[] | undefined {
  if (!Array.isArray(rawTools) || rawTools.length === 0) return undefined;
  const tools: NormalizedToolDefinition[] = [];
  for (const entry of rawTools) {
    if (!isRecord(entry)) continue;
    const fn = isRecord(entry.function) ? entry.function : entry;
    if (typeof fn.name !== 'string' || fn.name.length === 0) continue;
    tools.push({
      name: fn.name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parametersSchema: isRecord(fn.parameters) ? fn.parameters : {},
    });
  }
  return tools.length > 0 ? tools : undefined;
}

function mapAnthropicTools(rawTools: unknown): NormalizedToolDefinition[] | undefined {
  if (!Array.isArray(rawTools) || rawTools.length === 0) return undefined;
  const tools: NormalizedToolDefinition[] = [];
  for (const entry of rawTools) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || entry.name.length === 0) continue;
    tools.push({
      name: entry.name,
      description: typeof entry.description === 'string' ? entry.description : '',
      parametersSchema: isRecord(entry.input_schema) ? entry.input_schema : {},
    });
  }
  return tools.length > 0 ? tools : undefined;
}

/**
 * Parses an OpenAI `/v1/chat/completions` JSON payload into a DLP-scrubbed `LLMChatRequest`.
 */
export function parseOpenAIChatRequest(
  payload: Record<string, unknown>,
  dlpFirewall: DlpSecretFirewall,
): LLMChatRequest {
  const modelId = typeof payload.model === 'string' && payload.model.length > 0 ? payload.model : 'default';
  const maxOutputTokens =
    typeof payload.max_completion_tokens === 'number'
      ? payload.max_completion_tokens
      : typeof payload.max_tokens === 'number'
        ? payload.max_tokens
        : undefined;
  const tools = mapOpenAITools(payload.tools);
  return {
    modelId,
    role: 'cli-passthrough',
    messages: scrubMessages(payload.messages, dlpFirewall),
    ...(tools ? { tools } : {}),
    ...(typeof payload.temperature === 'number' ? { temperature: payload.temperature } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };
}

/**
 * Parses an Anthropic `/v1/messages` JSON payload into a DLP-scrubbed `LLMChatRequest`.
 */
export function parseAnthropicMessageRequest(
  payload: Record<string, unknown>,
  dlpFirewall: DlpSecretFirewall,
): LLMChatRequest {
  const modelId = typeof payload.model === 'string' && payload.model.length > 0 ? payload.model : 'default';
  const messages: ChatMessage[] = [];
  if (payload.system !== undefined) {
    const sysText = extractContentText(payload.system);
    if (sysText.length > 0) {
      messages.push({ role: 'system', content: dlpFirewall.scrub(sysText).sanitizedText });
    }
  }
  messages.push(...scrubMessages(payload.messages, dlpFirewall));
  const tools = mapAnthropicTools(payload.tools);
  return {
    modelId,
    role: 'cli-passthrough',
    messages,
    ...(tools ? { tools } : {}),
    ...(typeof payload.temperature === 'number' ? { temperature: payload.temperature } : {}),
    ...(typeof payload.max_tokens === 'number' ? { maxOutputTokens: payload.max_tokens } : {}),
  };
}

/**
 * Formats a normalized `LLMChatResponse` as an OpenAI Chat Completion JSON response.
 */
export function formatOpenAIChatResponse(response: LLMChatResponse): Record<string, unknown> {
  const hasTools = response.toolCalls.length > 0;
  const toolCallsWire = response.toolCalls.map((tc) => ({
    id: tc.id,
    type: 'function',
    function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
  }));
  const u = response.usage;
  return {
    id: u.providerGenerationId ?? `chatcmpl_${randomUUID()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: u.resolvedModelId,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: response.content, ...(hasTools ? { tool_calls: toolCallsWire } : {}) },
      finish_reason: hasTools ? 'tool_calls' : 'stop',
    }],
    usage: {
      prompt_tokens: u.inputTokens + u.cachedReadTokens + u.cachedWriteTokens,
      completion_tokens: u.outputTokens + u.reasoningTokens,
      total_tokens: u.totalTokens,
    },
  };
}

/**
 * Formats a normalized `LLMChatResponse` as an Anthropic Messages JSON response.
 */
export function formatAnthropicMessageResponse(response: LLMChatResponse): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = [{ type: 'text', text: response.content }];
  for (const tc of response.toolCalls) {
    content.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments });
  }
  return {
    id: response.usage.providerGenerationId ?? `msg_${randomUUID()}`,
    type: 'message',
    role: 'assistant',
    model: response.usage.resolvedModelId,
    content,
    stop_reason: response.toolCalls.length > 0 ? 'tool_use' : 'end_turn',
    usage: {
      input_tokens: response.usage.inputTokens,
      output_tokens: response.usage.outputTokens + response.usage.reasoningTokens,
      cache_read_input_tokens: response.usage.cachedReadTokens,
      cache_creation_input_tokens: response.usage.cachedWriteTokens,
    },
  };
}
