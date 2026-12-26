/**
 * @fileoverview Normalized SSE stream runners for Gemini (`@google/genai` v1beta),
 * Anthropic Messages, and OpenAI-compatible (`/chat/completions`) providers.
 */

import type { LLMChatRequest, LLMChatResponse, ProviderId, StreamChunk } from '../../../shared-types/src/index.ts';
import { buildNormalizedUsage, GatewayHttpError, parseNumericHeader, parseToolCallArgs, requireApiKey, subtractIncluded, type FetchLike, type SecretResolver } from './adapter-utils.ts';
import { openStreamResponse, parseSseJsonLines } from './stream-parser.ts';

interface GeminiChunk {
  modelVersion?: string; error?: { code?: number; message?: string };
  promptFeedback?: { blockReason?: string; blockReasonMessage?: string };
  candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean; thoughtSignature?: string; thought_signature?: string; functionCall?: { id?: string; name: string; args?: Record<string, unknown> } }> } }>;
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number; thoughtsTokenCount?: number; totalTokenCount?: number };
}
interface AnthropicEvent {
  type?: string; index?: number;
  message?: { id?: string; usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
  content_block?: { type?: string; id?: string; name?: string; input?: Record<string, unknown>; data?: string };
  delta?: { type?: string; text?: string; thinking?: string; signature?: string; partial_json?: string; stop_reason?: string };
  usage?: { input_tokens?: number; output_tokens?: number };
}
interface OpenAIChunk {
  id?: string; model?: string; provider?: string;
  choices?: Array<{ delta?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null; reasoning_details?: unknown[] | null; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> }; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number; cache_discount?: number; prompt_cache_hit_tokens?: number; prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number } };
  x_groq?: { usage?: OpenAIChunk['usage'] };
}

function createStreamTiming() {
  const start = Date.now();
  let ttft: number | undefined;
  return {
    markTtft: () => { if (ttft === undefined) ttft = Date.now() - start; },
    finish: () => { const latencyMs = Date.now() - start; return { latencyMs, timeToFirstTokenMs: ttft ?? latencyMs }; },
  };
}

function extractOpenAIRateLimits(headers: Headers): LLMChatResponse['rateLimits'] | undefined {
  const remainingRequests = parseNumericHeader(headers, 'x-ratelimit-remaining-requests');
  const remainingTokens = parseNumericHeader(headers, 'x-ratelimit-remaining-tokens');
  const resetAt = headers.get('x-ratelimit-reset-tokens') ?? undefined;
  return remainingRequests !== undefined || remainingTokens !== undefined || resetAt !== undefined ? { remainingRequests, remainingTokens, resetAt } : undefined;
}

/** Streams normalized chunks from Gemini `:streamGenerateContent?alt=sse`. */
export async function* streamGeminiChat(opts: {
  baseUrl: string; fetchFn: FetchLike; resolveSecret: SecretResolver; request: LLMChatRequest; payload: Record<string, unknown>; apiKeyId: string | null; signal?: AbortSignal;
}): AsyncIterable<StreamChunk> {
  const apiKey = await requireApiKey(opts.apiKeyId, opts.resolveSecret, 'gemini');
  const timer = createStreamTiming();
  const slug = encodeURIComponent(opts.request.modelId.replace(/^models\//, ''));
  const { body } = await openStreamResponse(
    opts.fetchFn, `${opts.baseUrl}/models/${slug}:streamGenerateContent?alt=sse`,
    { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }, body: JSON.stringify(opts.payload) },
    'gemini', opts.signal,
  );
  const reqBare = opts.request.modelId.replace(/^models\//, '');
  let resolvedModelId = opts.request.modelId, meta: NonNullable<GeminiChunk['usageMetadata']> = {}, toolIdx = 0, emittedOut = false, blockReason = '', finishReason = '';
  for await (const { data } of parseSseJsonLines(body, opts.signal)) {
    const chunk = data as GeminiChunk;
    if (chunk.error) throw new GatewayHttpError(`gemini stream error: ${chunk.error.message || chunk.error.code || 'unknown'}`, chunk.error.code || 502, { provider: 'gemini', retryable: true });
    if (chunk.modelVersion) { const v = chunk.modelVersion.replace(/^models\//, ''); if (v && v !== reqBare) resolvedModelId = v; }
    if (chunk.promptFeedback?.blockReason) blockReason = chunk.promptFeedback.blockReason;
    if (chunk.usageMetadata) meta = chunk.usageMetadata;
    const cand = chunk.candidates?.[0];
    if (cand?.finishReason) finishReason = cand.finishReason;
    for (const part of cand?.content?.parts ?? []) {
      if (part.thought && part.text) { timer.markTtft(); yield { type: 'thought', text: part.text }; }
      else if (part.text) { timer.markTtft(); emittedOut = true; yield { type: 'text', text: part.text }; }
      if (part.functionCall) {
        timer.markTtft(); emittedOut = true;
        const sig = part.thoughtSignature ?? part.thought_signature;
        yield { type: 'tool_call', toolCall: { id: part.functionCall.id ?? `gemini_call_${toolIdx++}`, name: part.functionCall.name, arguments: part.functionCall.args ?? {}, ...(sig ? { thoughtSignature: sig } : {}) } };
      }
    }
  }
  if (!emittedOut && (blockReason || (finishReason && finishReason !== 'STOP' && finishReason !== 'MAX_TOKENS'))) {
    throw new GatewayHttpError(`gemini response blocked (${blockReason || finishReason})`, 502, { provider: 'gemini', retryable: false });
  }
  const [inT, cRead] = subtractIncluded(meta.promptTokenCount ?? 0, meta.cachedContentTokenCount ?? 0);
  yield { type: 'usage', usage: buildNormalizedUsage({ requestedModelId: opts.request.modelId, resolvedModelId, upstreamProviderName: 'Google Gemini API', inputTokens: inT, outputTokens: meta.candidatesTokenCount ?? 0, cachedReadTokens: cRead, reasoningTokens: meta.thoughtsTokenCount ?? 0, totalTokens: meta.totalTokenCount ?? ((meta.promptTokenCount ?? 0) + (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0)), ...timer.finish() }) };
  yield { type: 'done', ...(finishReason ? { finishReason } : {}) };
}

/** Streams normalized chunks from Anthropic `/messages` SSE events. */
export async function* streamAnthropicChat(opts: {
  baseUrl: string; anthropicVersion: string; fetchFn: FetchLike; resolveSecret: SecretResolver; request: LLMChatRequest; payload: Record<string, unknown>; apiKeyId: string | null; signal?: AbortSignal;
}): AsyncIterable<StreamChunk> {
  const apiKey = await requireApiKey(opts.apiKeyId, opts.resolveSecret, 'anthropic');
  const timer = createStreamTiming();
  const hasBinding = Boolean((opts.payload.thinking as { block_binding?: unknown } | undefined)?.block_binding);
  const { body, headers } = await openStreamResponse(
    opts.fetchFn, `${opts.baseUrl}/messages`,
    { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': opts.anthropicVersion, ...(hasBinding ? { 'anthropic-beta': 'thinking-binding-controls-2026-08-01' } : {}) }, body: JSON.stringify({ ...opts.payload, stream: true }) },
    'anthropic', opts.signal,
  );
  const rateLimits: LLMChatResponse['rateLimits'] = {
    remainingRequests: parseNumericHeader(headers, 'anthropic-ratelimit-requests-remaining'),
    remainingTokens: parseNumericHeader(headers, 'anthropic-ratelimit-tokens-remaining'),
    resetAt: headers.get('anthropic-ratelimit-tokens-reset') ?? undefined,
  };
  let generationId: string | undefined, inputTokens = 0, outputTokens = 0, cachedReadTokens = 0, cachedWriteTokens = 0, stopReason = '', emittedText = false, needsTextBreak = false;
  const toolBuffers = new Map<number, { id: string; name: string; json: string; initial?: Record<string, unknown> }>();
  const toTool = (b: { id: string; name: string; json: string; initial?: Record<string, unknown> }, reason?: string): StreamChunk => {
    if (!b.json) return { type: 'tool_call', toolCall: { id: b.id, name: b.name, arguments: b.initial ?? {} } };
    const { args, parseError } = parseToolCallArgs(b.json, reason);
    return { type: 'tool_call', toolCall: { id: b.id, name: b.name, arguments: args, ...(parseError ? { parseError } : {}) } };
  };

  for await (const { event, data } of parseSseJsonLines(body, opts.signal)) {
    const ev = data as AnthropicEvent;
    const evType = ev.type ?? event;
    const idx = typeof ev.index === 'number' ? ev.index : 0;
    if (evType === 'message_start') {
      generationId = ev.message?.id ?? generationId;
      const u = ev.message?.usage;
      if (u) { inputTokens = u.input_tokens ?? inputTokens; outputTokens = u.output_tokens ?? outputTokens; cachedReadTokens = u.cache_read_input_tokens ?? cachedReadTokens; cachedWriteTokens = u.cache_creation_input_tokens ?? cachedWriteTokens; }
    } else if (evType === 'content_block_start' && ev.content_block?.type === 'tool_use' && ev.content_block.name) {
      const init = ev.content_block.input;
      toolBuffers.set(idx, { id: ev.content_block.id ?? `anthropic_call_${idx}`, name: ev.content_block.name, json: '', initial: init && Object.keys(init).length > 0 ? init : undefined });
    } else if (evType === 'content_block_start' && ev.content_block?.type === 'server_tool_use') {
      if (emittedText) needsTextBreak = true;
      timer.markTtft(); yield { type: 'thought', text: `\n[Native ${ev.content_block.name || 'web_search'}]\n` };
    } else if (evType === 'content_block_start' && ev.content_block?.type === 'web_search_tool_result') {
      if (emittedText) needsTextBreak = true;
    } else if (evType === 'content_block_start' && ev.content_block?.type === 'redacted_thinking' && ev.content_block.data) {
      timer.markTtft(); yield { type: 'thought', redactedData: ev.content_block.data };
    } else if (evType === 'content_block_delta' && ev.delta) {
      if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) { timer.markTtft(); yield { type: 'thought', text: ev.delta.thinking }; }
      else if (ev.delta.type === 'signature_delta' && ev.delta.signature) { timer.markTtft(); yield { type: 'thought', signature: ev.delta.signature }; }
      else if (ev.delta.type === 'text_delta' && ev.delta.text) {
        timer.markTtft();
        const prefix = needsTextBreak && !ev.delta.text.startsWith('\n') ? '\n\n' : '';
        needsTextBreak = false; emittedText = true;
        yield { type: 'text', text: prefix + ev.delta.text };
      }
      else if (ev.delta.type === 'input_json_delta' && typeof ev.delta.partial_json === 'string') { const b = toolBuffers.get(idx); if (b) b.json += ev.delta.partial_json; }
    } else if (evType === 'content_block_stop') {
      const b = toolBuffers.get(idx);
      if (b) { toolBuffers.delete(idx); timer.markTtft(); yield toTool(b); }
    } else if (evType === 'message_delta') {
      if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
      if (ev.usage) { outputTokens = ev.usage.output_tokens ?? outputTokens; inputTokens = ev.usage.input_tokens ?? inputTokens; }
    } else if (evType === 'message_stop') break;
  }
  for (const [, b] of [...toolBuffers.entries()].sort((a, b) => a[0] - b[0])) { timer.markTtft(); yield toTool(b, stopReason); }
  yield {
    type: 'usage', rateLimits,
    usage: buildNormalizedUsage({
      requestedModelId: opts.request.modelId, upstreamProviderName: 'Anthropic API', providerGenerationId: generationId,
      inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, totalTokens: inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens, ...timer.finish(),
    }),
  };
  yield { type: 'done', ...(stopReason ? { finishReason: stopReason } : {}) };
}

/** Streams normalized chunks from OpenAI-compatible `/chat/completions` SSE endpoints. */
export async function* streamOpenAICompatChat(opts: {
  provider: ProviderId; upstreamName: string; baseUrl: string; headers: Record<string, string>; fetchFn: FetchLike;
  request: LLMChatRequest; payload: Record<string, unknown>; signal?: AbortSignal; exactCostUsd?: number; includeStreamOptions?: boolean;
}): AsyncIterable<StreamChunk> {
  const timer = createStreamTiming();
  const streamBody: Record<string, unknown> = { ...opts.payload, stream: true };
  if (opts.includeStreamOptions !== false) streamBody.stream_options = { include_usage: true };
  const { body, headers } = await openStreamResponse(
    opts.fetchFn, `${opts.baseUrl}/chat/completions`,
    { method: 'POST', headers: opts.headers, body: JSON.stringify(streamBody) },
    opts.provider, opts.signal,
  );
  const rateLimits = extractOpenAIRateLimits(headers);
  let generationId: string | undefined, resolvedModelId = opts.request.modelId, upstreamProvider = opts.upstreamName, finishReason = '';
  let usageMeta: OpenAIChunk['usage'];
  const tools = new Map<number, { id: string; name: string; args: string }>();
  const flushTools = (reason?: string): StreamChunk[] => {
    const out = [...tools.entries()].sort((a, b) => a[0] - b[0]).map(([, t]): StreamChunk => {
      const { args, parseError } = parseToolCallArgs(t.args, reason);
      return { type: 'tool_call', toolCall: { id: t.id, name: t.name, arguments: args, ...(parseError ? { parseError } : {}) } };
    });
    tools.clear();
    return out;
  };
  for await (const { data } of parseSseJsonLines(body, opts.signal)) {
    const chunk = data as OpenAIChunk;
    if (chunk.id) generationId = chunk.id;
    if (chunk.model) resolvedModelId = chunk.model;
    if (chunk.provider) upstreamProvider = chunk.provider;
    const u = chunk.usage ?? chunk.x_groq?.usage;
    if (u) usageMeta = u;
    const choice = chunk.choices?.[0], delta = choice?.delta;
    const thought = delta?.reasoning_content ?? delta?.reasoning;
    const rDetails = Array.isArray(delta?.reasoning_details) && delta.reasoning_details.length > 0 ? delta.reasoning_details : undefined;
    if (thought || rDetails) { timer.markTtft(); yield { type: 'thought', ...(thought ? { text: thought } : {}), ...(delta?.reasoning_content ? { reasoningContent: delta.reasoning_content } : {}), ...(rDetails ? { reasoningDetails: rDetails } : {}) }; }
    if (delta?.content) { timer.markTtft(); yield { type: 'text', text: delta.content }; }
    for (const tc of delta?.tool_calls ?? []) {
      const idx = tc.index ?? 0;
      const existing = tools.get(idx);
      const fallbackPrefix = `${opts.provider}_call_`;
      if (existing && tc.id && existing.id !== tc.id && !existing.id.startsWith(fallbackPrefix) && existing.args) {
        const { args, parseError } = parseToolCallArgs(existing.args, finishReason);
        timer.markTtft();
        yield { type: 'tool_call', toolCall: { id: existing.id, name: existing.name, arguments: args, ...(parseError ? { parseError } : {}) } };
        tools.delete(idx);
      }
      const entry = tools.get(idx) ?? { id: tc.id ?? `${fallbackPrefix}${idx}`, name: '', args: '' };
      if (tc.id) entry.id = tc.id;
      if (tc.function?.name) entry.name += tc.function.name;
      if (tc.function?.arguments) entry.args += tc.function.arguments;
      tools.set(idx, entry);
    }
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    if (choice?.finish_reason && tools.size > 0) { timer.markTtft(); yield* flushTools(finishReason); }
  }
  if (tools.size > 0) { timer.markTtft(); yield* flushTools(finishReason); }
  const rawIn = usageMeta?.prompt_tokens ?? 0, rawOut = usageMeta?.completion_tokens ?? 0;
  const rawCachedRead = usageMeta?.prompt_tokens_details?.cached_tokens ?? usageMeta?.prompt_cache_hit_tokens ?? 0;
  const rawCachedWrite = usageMeta?.prompt_tokens_details?.cache_write_tokens ?? 0;
  const [afterRead, cRead] = subtractIncluded(rawIn, rawCachedRead);
  const [inT, cWrite] = subtractIncluded(afterRead, rawCachedWrite);
  const [outT, rTok] = subtractIncluded(rawOut, usageMeta?.completion_tokens_details?.reasoning_tokens ?? 0);
  const cacheDiscountUsd = typeof usageMeta?.cache_discount === 'number' && Number.isFinite(usageMeta.cache_discount) ? usageMeta.cache_discount : undefined;
  yield { type: 'usage', usage: buildNormalizedUsage({ requestedModelId: opts.request.modelId, resolvedModelId, upstreamProviderName: upstreamProvider, providerGenerationId: generationId, inputTokens: inT, outputTokens: outT, cachedReadTokens: cRead, cachedWriteTokens: cWrite, reasoningTokens: rTok, totalTokens: usageMeta?.total_tokens ?? (rawIn + rawOut), exactCostUsd: opts.exactCostUsd ?? usageMeta?.cost ?? 0, ...(cacheDiscountUsd !== undefined ? { cacheDiscountUsd } : {}), ...timer.finish() }), ...(rateLimits ? { rateLimits } : {}) };
  yield { type: 'done', ...(finishReason ? { finishReason } : {}) };
}
