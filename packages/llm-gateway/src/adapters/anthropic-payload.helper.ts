/**
 * @fileoverview Anthropic `/messages` request payload builder supporting cache
 * breakpoints, multimodal image attachments, and thinking block replay.
 */

import type { ChatMessage, LLMChatRequest } from '../../../shared-types/src/index.ts';
import { buildByteStableMessages } from './adapter-utils.ts';
import { applyAnthropicThinking } from './thinking-mapper.ts';

function makeCacheControl(cacheTtl?: 'default' | 'extended'): { type: 'ephemeral'; ttl?: '1h' } {
  return { type: 'ephemeral' as const, ...(cacheTtl === 'extended' ? { ttl: '1h' as const } : {}) };
}

function buildAssistantBlocks(
  m: ChatMessage,
  thinkingEnabled: boolean,
  cacheControl: { type: 'ephemeral'; ttl?: '1h' },
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  if (thinkingEnabled && m.thinkingBlocks?.length) {
    for (const tb of m.thinkingBlocks) {
      if (tb.type === 'redacted_thinking' && tb.data) {
        blocks.push({ type: 'redacted_thinking', data: tb.data });
      } else if (tb.type === 'thinking') {
        blocks.push({
          type: 'thinking',
          thinking: tb.thinking ?? '',
          ...(tb.signature ? { signature: tb.signature } : {}),
        });
      }
    }
  }
  if (m.content) {
    blocks.push({
      type: 'text',
      text: m.content,
      ...(m.cacheBreakpoint ? { cache_control: cacheControl } : {}),
    });
  }
  const toolCalls = m.toolCalls ?? [];
  toolCalls.forEach((tc, idx) => {
    const bpOnTool = Boolean(m.cacheBreakpoint && !m.content && idx === toolCalls.length - 1);
    blocks.push({
      type: 'tool_use',
      id: tc.id,
      name: tc.name,
      input: tc.arguments ?? {},
      ...(bpOnTool ? { cache_control: cacheControl } : {}),
    });
  });
  return blocks;
}

function buildUserBlocks(
  m: ChatMessage,
  cacheControl: { type: 'ephemeral'; ttl?: '1h' },
): Array<Record<string, unknown>> {
  const imageAtts = (m.attachments ?? []).filter((a) => a.kind === 'image' && Boolean(a.contentBase64));
  const blocks: Array<Record<string, unknown>> = [];
  if (m.content || imageAtts.length === 0) {
    blocks.push({
      type: 'text',
      text: m.content,
      ...(m.cacheBreakpoint && imageAtts.length === 0 ? { cache_control: cacheControl } : {}),
    });
  }
  imageAtts.forEach((att, idx) => {
    blocks.push({
      type: 'image',
      source: { type: 'base64', media_type: att.mimeType, data: att.contentBase64 },
      ...(m.cacheBreakpoint && idx === imageAtts.length - 1 ? { cache_control: cacheControl } : {}),
    });
  });
  return blocks;
}

/** Builds an Anthropic `/messages` payload with ephemeral cache breakpoints, images, and thinking replay. */
export function buildAnthropicPayload(request: LLMChatRequest): Record<string, unknown> {
  const cacheControl = makeCacheControl(request.cacheTtl);
  const payload: Record<string, unknown> = {
    model: request.modelId,
    max_tokens: request.maxOutputTokens ?? 16384,
  };
  if (request.temperature !== undefined) payload.temperature = request.temperature;
  applyAnthropicThinking(payload, request);
  const thinkingType = (payload.thinking as { type?: string } | undefined)?.type;
  const thinkingEnabled = thinkingType === 'enabled' || thinkingType === 'adaptive';

  const ordered = buildByteStableMessages(request.messages);
  const systemBlocks = ordered
    .filter((m) => m.role === 'system')
    .map((m) => ({
      type: 'text' as const,
      text: m.content,
      ...(m.cacheBreakpoint ? { cache_control: cacheControl } : {}),
    }));

  const messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }> = [];
  for (const m of ordered) {
    if (m.role === 'system') continue;
    const role = m.role === 'tool' ? 'user' : m.role;
    const hasImages = m.role === 'user' && (m.attachments ?? []).some((a) => a.kind === 'image' && Boolean(a.contentBase64));
    const hasThinking = m.role === 'assistant' && thinkingEnabled && Boolean(m.thinkingBlocks?.length);
    const blocks: Array<Record<string, unknown>> = m.role === 'tool'
      ? [{ type: 'tool_result', tool_use_id: m.toolCallId ?? '', content: m.content, ...(m.cacheBreakpoint ? { cache_control: cacheControl } : {}) }]
      : m.role === 'assistant'
        ? buildAssistantBlocks(m, thinkingEnabled, cacheControl)
        : buildUserBlocks(m, cacheControl);

    const prev = messages.at(-1);
    if (role === 'user' && prev?.role === 'user') {
      const prevBlocks = typeof prev.content === 'string' ? [{ type: 'text', text: prev.content }] : prev.content;
      prev.content = [...prevBlocks, ...blocks];
    } else {
      const usePlainString = m.role !== 'tool' && !m.cacheBreakpoint && !hasImages && !hasThinking && !(m.role === 'assistant' && m.toolCalls?.length);
      messages.push({ role, content: usePlainString ? m.content : blocks });
    }
  }

  payload.messages = messages;
  if (systemBlocks.length > 0) payload.system = systemBlocks;
  const rawTools = request.nativeWebSearch
    ? (request.tools ?? []).filter((t) => t.name !== 'web_search')
    : (request.tools ?? []);
  const anthTools: Array<Record<string, unknown>> = rawTools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parametersSchema }));
  if (request.nativeWebSearch) {
    anthTools.push({ type: 'web_search_20260318', name: 'web_search' });
  }
  if (systemBlocks.length === 0 && anthTools.length > 0 && ordered.some((m) => m.cacheBreakpoint)) {
    anthTools[anthTools.length - 1] = { ...anthTools[anthTools.length - 1]!, cache_control: cacheControl };
  }
  let usedBp = anthTools.filter((t) => 'cache_control' in t).length + systemBlocks.filter((s) => 'cache_control' in s).length;
  const maxMsgBp = Math.max(0, 4 - usedBp);
  const msgBpRefs: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const blk of msg.content) {
      if (blk && typeof blk === 'object' && 'cache_control' in blk) msgBpRefs.push(blk);
    }
  }
  if (msgBpRefs.length > maxMsgBp) {
    for (let i = 0; i < msgBpRefs.length - maxMsgBp; i += 1) delete msgBpRefs[i]!.cache_control;
  }
  if (anthTools.length > 0) payload.tools = anthTools;
  return payload;
}
