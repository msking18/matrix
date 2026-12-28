/**
 * @fileoverview OpenAI Responses API (`/v1/responses`) payload builder, result parser,
 * and SSE stream runner for GPT-6+ reasoning + concurrent tool-calling turns.
 */

import type {
  LLMChatRequest,
  LLMChatResponse,
  NormalizedToolCall,
  StreamChunk,
} from '../../../shared-types/src/index.ts';
import {
  buildByteStableMessages,
  buildNormalizedUsage,
  GatewayHttpError,
  parseJsonArgs,
  parseNumericHeader,
  parseToolCallArgs,
  subtractIncluded,
  type FetchLike,
} from './adapter-utils.ts';
import { openStreamResponse, parseSseJsonLines } from './stream-parser.ts';

interface OpenAIResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  input_tokens_details?: { cached_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
}

interface OpenAIResponsesOutputItem {
  type?: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: Array<{ type?: string; text?: string }>;
  summary?: Array<{ type?: string; text?: string }>;
}

export interface OpenAIResponsesApiResponse {
  id?: string;
  model?: string;
  status?: string;
  incomplete_details?: { reason?: string };
  output?: OpenAIResponsesOutputItem[];
  usage?: OpenAIResponsesUsage;
}

interface OpenAIResponsesSseEvent {
  type?: string;
  delta?: string;
  item_id?: string;
  arguments?: string;
  item?: OpenAIResponsesOutputItem;
  response?: OpenAIResponsesApiResponse;
  error?: { message?: string; code?: string };
  message?: string;
}

const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/** Returns true when the OpenAI request should route through `/v1/responses`. */
export function shouldUseOpenAIResponses(request: LLMChatRequest): boolean {
  return /^gpt-[6-9]/i.test(request.modelId);
}

/** Builds an OpenAI `/v1/responses` payload from a normalized `LLMChatRequest`. */
export function buildResponsesPayload(request: LLMChatRequest): Record<string, unknown> {
  const ordered = buildByteStableMessages(request.messages);
  const instructions = ordered.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const input: Array<Record<string, unknown>> = [];

  for (const m of ordered) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: m.toolCallId ?? '', output: m.content });
    } else if (m.role === 'assistant') {
      if (m.content) input.push({ role: 'assistant', content: m.content });
      for (const tc of m.toolCalls ?? []) {
        input.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.name,
          arguments: JSON.stringify(tc.arguments ?? {}),
        });
      }
    } else {
      const imageAtts = (m.attachments ?? []).filter((a) => a.kind === 'image' && Boolean(a.contentBase64));
      const content = imageAtts.length > 0
        ? [
            { type: 'input_text', text: m.content },
            ...imageAtts.map((a) => ({ type: 'input_image', image_url: `data:${a.mimeType};base64,${a.contentBase64}` })),
          ]
        : m.content;
      input.push({ role: 'user', content });
    }
  }

  const payload: Record<string, unknown> = { model: request.modelId, input };
  if (instructions) payload.instructions = instructions;
  const fnTools = request.nativeWebSearch
    ? (request.tools ?? []).filter((t) => t.name !== 'web_search')
    : (request.tools ?? []);
  const respTools: Array<Record<string, unknown>> = fnTools.map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.parametersSchema,
    ...(t.strict ? { strict: true } : {}),
  }));
  if (request.nativeWebSearch) {
    respTools.push({ type: 'web_search' });
  }
  if (respTools.length > 0) payload.tools = respTools;
  if (request.toolChoice !== undefined) payload.tool_choice = request.toolChoice;
  if (request.parallelToolCalls !== undefined) payload.parallel_tool_calls = request.parallelToolCalls;
  if (request.maxOutputTokens !== undefined) payload.max_output_tokens = request.maxOutputTokens;
  if (request.cacheKey) payload.prompt_cache_key = request.cacheKey;
  if (request.cacheTtl === 'extended') payload.prompt_cache_retention = '24h';
  if (request.thinkingLevel && EFFORT_LEVELS.has(request.thinkingLevel)) {
    payload.reasoning = { effort: request.thinkingLevel, summary: 'auto' };
  }
  return payload;
}

function extractRateLimits(headers: Headers): LLMChatResponse['rateLimits'] {
  return {
    remainingRequests: parseNumericHeader(headers, 'x-ratelimit-remaining-requests'),
    remainingTokens: parseNumericHeader(headers, 'x-ratelimit-remaining-tokens'),
    resetAt: headers.get('x-ratelimit-reset-tokens') ?? undefined,
  };
}

function buildResponsesUsage(
  usage: OpenAIResponsesUsage | undefined,
  request: LLMChatRequest,
  meta: { id?: string; model?: string; latencyMs: number; timeToFirstTokenMs?: number },
) {
  const rawIn = usage?.input_tokens ?? 0;
  const rawOut = usage?.output_tokens ?? 0;
  const [inputTokens, cachedReadTokens] = subtractIncluded(rawIn, usage?.input_tokens_details?.cached_tokens ?? 0);
  const [outputTokens, reasoningTokens] = subtractIncluded(rawOut, usage?.output_tokens_details?.reasoning_tokens ?? 0);
  return buildNormalizedUsage({
    requestedModelId: request.modelId,
    resolvedModelId: meta.model ?? request.modelId,
    upstreamProviderName: 'OpenAI API',
    providerGenerationId: meta.id,
    inputTokens,
    outputTokens,
    cachedReadTokens,
    reasoningTokens,
    totalTokens: usage?.total_tokens ?? (rawIn + rawOut),
    latencyMs: meta.latencyMs,
    ...(meta.timeToFirstTokenMs !== undefined ? { timeToFirstTokenMs: meta.timeToFirstTokenMs } : {}),
  });
}

/** Parses a non-streaming OpenAI `/v1/responses` JSON payload into `LLMChatResponse`. */
export function parseResponsesResult(
  data: OpenAIResponsesApiResponse,
  headers: Headers,
  request: LLMChatRequest,
  latencyMs: number,
): LLMChatResponse {
  let content = '';
  let reasoningContent = '';
  const toolCalls: NormalizedToolCall[] = [];
  for (const item of data.output ?? []) {
    if (item.type === 'message') {
      for (const part of item.content ?? []) {
        if (part.type === 'output_text' && part.text) content += part.text;
      }
    } else if (item.type === 'reasoning') {
      for (const s of item.summary ?? []) {
        if (s.text) reasoningContent += s.text;
      }
    } else if (item.type === 'function_call' && item.name) {
      toolCalls.push({
        id: item.call_id ?? item.id ?? `openai_call_${toolCalls.length}`,
        name: item.name,
        arguments: parseJsonArgs(item.arguments),
      });
    }
  }
  return {
    content,
    ...(reasoningContent ? { reasoningContent } : {}),
    toolCalls,
    usage: buildResponsesUsage(data.usage, request, { id: data.id, model: data.model, latencyMs }),
    rateLimits: extractRateLimits(headers),
  };
}

/** Streams normalized chunks from OpenAI `/v1/responses` SSE events. */
export async function* streamOpenAIResponses(opts: {
  baseUrl: string;
  headers: Record<string, string>;
  fetchFn: FetchLike;
  request: LLMChatRequest;
  payload: Record<string, unknown>;
  signal?: AbortSignal;
}): AsyncIterable<StreamChunk> {
  const start = Date.now();
  let ttft: number | undefined;
  const markTtft = () => { if (ttft === undefined) ttft = Date.now() - start; };
  const { body, headers } = await openStreamResponse(
    opts.fetchFn,
    `${opts.baseUrl}/responses`,
    { method: 'POST', headers: opts.headers, body: JSON.stringify({ ...opts.payload, stream: true }) },
    'openai',
    opts.signal,
  );
  let genId: string | undefined, resolvedModel: string | undefined, finishReason = '';
  let usageMeta: OpenAIResponsesUsage | undefined;
  const toolBuffers = new Map<string, { id: string; name: string; args: string }>();

  for await (const { event, data } of parseSseJsonLines(body, opts.signal)) {
    const ev = data as OpenAIResponsesSseEvent;
    const evType = ev.type ?? event;
    if (evType === 'error' || evType === 'response.failed') {
      throw new GatewayHttpError(`openai responses stream error: ${ev.error?.message ?? ev.message ?? 'unknown'}`, 502, { provider: 'openai', retryable: true });
    }
    if (evType === 'response.output_text.delta' && ev.delta) {
      markTtft(); yield { type: 'text', text: ev.delta };
    } else if (evType === 'response.reasoning_summary_text.delta' && ev.delta) {
      markTtft(); yield { type: 'thought', text: ev.delta };
    } else if (evType === 'response.output_item.added' && ev.item?.type === 'function_call') {
      const key = ev.item.id ?? ev.item.call_id ?? `openai_call_${toolBuffers.size}`;
      toolBuffers.set(key, { id: ev.item.call_id ?? key, name: ev.item.name ?? '', args: '' });
    } else if (evType === 'response.output_item.added' && ev.item?.type === 'web_search_call') {
      markTtft(); yield { type: 'thought', text: '\n[Native web_search]\n' };
    } else if (evType === 'response.function_call_arguments.delta' && ev.item_id && ev.delta) {
      const buf = toolBuffers.get(ev.item_id);
      if (buf) buf.args += ev.delta;
    } else if (evType === 'response.function_call_arguments.done' && ev.item_id) {
      const buf = toolBuffers.get(ev.item_id);
      if (buf) {
        toolBuffers.delete(ev.item_id);
        const { args, parseError } = parseToolCallArgs(ev.arguments ?? buf.args, finishReason);
        markTtft();
        yield { type: 'tool_call', toolCall: { id: buf.id, name: buf.name, arguments: args, ...(parseError ? { parseError } : {}) } };
      }
    } else if ((evType === 'response.completed' || evType === 'response.incomplete') && ev.response) {
      genId = ev.response.id ?? genId;
      resolvedModel = ev.response.model ?? resolvedModel;
      usageMeta = ev.response.usage ?? usageMeta;
      finishReason = ev.response.status === 'incomplete'
        ? (ev.response.incomplete_details?.reason === 'max_output_tokens' ? 'length' : (ev.response.incomplete_details?.reason ?? 'incomplete'))
        : (ev.response.status ?? 'completed');
    }
  }
  for (const [, buf] of toolBuffers) {
    const { args, parseError } = parseToolCallArgs(buf.args, finishReason);
    markTtft();
    yield { type: 'tool_call', toolCall: { id: buf.id, name: buf.name, arguments: args, ...(parseError ? { parseError } : {}) } };
  }
  const latencyMs = Date.now() - start;
  yield {
    type: 'usage',
    usage: buildResponsesUsage(usageMeta, opts.request, { id: genId, model: resolvedModel, latencyMs, timeToFirstTokenMs: ttft ?? latencyMs }),
    rateLimits: extractRateLimits(headers),
  };
  yield { type: 'done', ...(finishReason ? { finishReason } : {}) };
}
