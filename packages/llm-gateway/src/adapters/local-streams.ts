/**
 * @fileoverview Normalized NDJSON & OpenAI-compatible SSE stream runners and
 * payload builder for local runtimes (Ollama, LM Studio, llama.cpp, vLLM).
 */

import type { LLMChatRequest, StreamChunk } from '../../../shared-types/src/index.ts';
import {
  buildNormalizedUsage,
  parseJsonArgs,
  toOpenAIChatMessages,
  toOpenAIToolDefinitions,
  type FetchLike,
} from './adapter-utils.ts';
import { streamOpenAICompatChat } from './cloud-streams.ts';
import type { LocalRuntimeId } from './local-runtime-probes.ts';
import { openStreamResponse, parseNdjsonLines } from './stream-parser.ts';
import { applyLocalThinking } from './thinking-mapper.ts';

interface OllamaStreamChunk {
  model?: string;
  done?: boolean;
  message?: {
    content?: string;
    thinking?: string;
    tool_calls?: Array<{ id?: string; function: { name: string; arguments?: Record<string, unknown> | string } }>;
  };
  prompt_eval_count?: number;
  eval_count?: number;
}

/** Builds a local runtime chat payload for Ollama or OpenAI-compatible endpoints. */
export function buildLocalChatPayload(
  provider: LocalRuntimeId,
  request: LLMChatRequest,
  stream: boolean,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model: request.modelId,
    messages: toOpenAIChatMessages(request.messages, provider === 'ollama'),
    ...(request.tools?.length ? { tools: toOpenAIToolDefinitions(request.tools, false) } : {}),
  };
  if (provider === 'ollama') {
    payload.stream = stream;
    if (request.temperature !== undefined || request.maxOutputTokens !== undefined) {
      payload.options = {
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.maxOutputTokens !== undefined ? { num_predict: request.maxOutputTokens } : {}),
      };
    }
    applyLocalThinking(payload, provider, request.modelId, request);
    return payload;
  }
  if (request.temperature !== undefined) payload.temperature = request.temperature;
  if (request.maxOutputTokens !== undefined) payload.max_tokens = request.maxOutputTokens;
  applyLocalThinking(payload, provider, request.modelId, request);
  return payload;
}

/** Streams normalized chunks from Ollama `/api/chat` NDJSON lines. */
export async function* streamOllamaChat(opts: {
  baseUrl: string;
  fetchFn: FetchLike;
  request: LLMChatRequest;
  payload: Record<string, unknown>;
  signal?: AbortSignal;
}): AsyncIterable<StreamChunk> {
  const start = Date.now();
  let ttft: number | undefined;
  const markTtft = () => { if (ttft === undefined) ttft = Date.now() - start; };
  const openOllama = (payload: Record<string, unknown>) => openStreamResponse(
    opts.fetchFn,
    `${opts.baseUrl}/api/chat`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, stream: true }),
    },
    'ollama',
    opts.signal,
  );
  let res: Awaited<ReturnType<typeof openStreamResponse>>;
  try {
    res = await openOllama(opts.payload);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (opts.payload.think !== undefined && /does not support thinking|unknown field.*think/i.test(msg)) {
      const { think: _ignored, ...fallbackPayload } = opts.payload;
      res = await openOllama(fallbackPayload);
    } else {
      throw err;
    }
  }
  const { body } = res;

  let resolvedModelId = opts.request.modelId;
  let inputTokens = 0;
  let outputTokens = 0;
  let toolIdx = 0;

  for await (const raw of parseNdjsonLines(body, opts.signal)) {
    const chunk = raw as OllamaStreamChunk;
    if (chunk.model) resolvedModelId = chunk.model;
    if (typeof chunk.prompt_eval_count === 'number') inputTokens = chunk.prompt_eval_count;
    if (typeof chunk.eval_count === 'number') outputTokens = chunk.eval_count;
    if (chunk.message?.thinking) {
      markTtft();
      yield { type: 'thought', text: chunk.message.thinking };
    }
    if (chunk.message?.content) {
      markTtft();
      yield { type: 'text', text: chunk.message.content };
    }
    for (const tc of chunk.message?.tool_calls ?? []) {
      markTtft();
      const rawArgs = tc.function.arguments;
      const args = typeof rawArgs === 'string' ? parseJsonArgs(rawArgs) : (rawArgs ?? {});
      yield {
        type: 'tool_call',
        toolCall: { id: tc.id ?? `ollama_call_${toolIdx++}`, name: tc.function.name, arguments: args },
      };
    }
    if (chunk.done === true) break;
  }

  const latencyMs = Date.now() - start;
  yield {
    type: 'usage',
    usage: buildNormalizedUsage({
      requestedModelId: opts.request.modelId,
      resolvedModelId,
      upstreamProviderName: 'Local Ollama',
      inputTokens,
      outputTokens,
      exactCostUsd: 0,
      latencyMs,
      timeToFirstTokenMs: ttft ?? latencyMs,
      wasProviderSwapped: false,
    }),
  };
  yield { type: 'done' };
}

/** Streams normalized chunks from local OpenAI-compatible runtimes (LM Studio, llama.cpp, vLLM). */
export async function* streamLocalOpenAICompatChat(opts: {
  provider: Exclude<LocalRuntimeId, 'ollama'>;
  baseUrl: string;
  fetchFn: FetchLike;
  request: LLMChatRequest;
  payload: Record<string, unknown>;
  signal?: AbortSignal;
}): AsyncIterable<StreamChunk> {
  yield* streamOpenAICompatChat({
    provider: opts.provider,
    upstreamName: `Local ${opts.provider}`,
    baseUrl: `${opts.baseUrl}/v1`,
    headers: { 'Content-Type': 'application/json' },
    fetchFn: opts.fetchFn,
    request: opts.request,
    payload: opts.payload,
    signal: opts.signal,
    exactCostUsd: 0,
  });
}
