/**
 * @fileoverview Streaming unit tests for all 5 `@matrix/llm-gateway` adapters
 * (Gemini, Anthropic, OpenAI, OpenRouter, Ollama & LM Studio) + abort behavior.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { LLMChatRequest, StreamChunk } from '../../../shared-types/src/index.ts';
import {
  AnthropicAdapter,
  GatewayHttpError,
  GeminiAdapter,
  OpenAIAdapter,
  OpenRouterAdapter,
  UnifiedLocalAdapter,
} from '../src/index.ts';
import { createMockFetch } from './mock-fixtures.ts';

const resolveSecret = async (id: string) => `secret_${id}`;
const enc = new TextEncoder();

function streamResponse(chunks: string[], headers: Record<string, string> = {}): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream', ...headers } });
}

async function collect(iter: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const chunk of iter) out.push(chunk);
  return out;
}

const baseReq = (modelId: string): LLMChatRequest => ({
  modelId,
  role: 'coder',
  thinkingBudgetTokens: 2048,
  tools: [{ name: 'read_file', description: 'Read file', parametersSchema: { type: 'object' } }],
  messages: [{ role: 'system', content: 'Rules', cacheBreakpoint: true }, { role: 'user', content: 'Go' }],
});

test('GeminiAdapter.chatStream: streams thought, text, tool_call, usage & done over SSE', async () => {
  const sse = [
    'data: {"candidates":[{"content":{"parts":[{"text":"Think","thought":true}]}}]}\n\n',
    'data: {"candidates":[{"content":{"parts":[{"text":"Answer "},{"functionCall":{"id":"g1","name":"read_file","args":{"path":"a.ts"}}}]}}],',
    '"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":25,"cachedContentTokenCount":40,"thoughtsTokenCount":15,"totalTokenCount":140}}\n\n',
  ];
  const { fetchFn, calls } = createMockFetch(() => streamResponse(sse));
  const chunks = await collect(new GeminiAdapter({ resolveSecret, fetchFn }).chatStream(baseReq('models/gemini-2.5-pro'), 'k1'));

  assert.match(calls[0].url, /\/models\/gemini-2\.5-pro:streamGenerateContent\?alt=sse$/);
  assert.equal(calls[0].headers['x-goog-api-key'], 'secret_k1');
  assert.deepEqual(chunks.map((c) => c.type), ['thought', 'text', 'tool_call', 'usage', 'done']);
  assert.equal(chunks[0].text, 'Think');
  assert.equal(chunks[1].text, 'Answer ');
  assert.deepEqual(chunks[2].toolCall, { id: 'g1', name: 'read_file', arguments: { path: 'a.ts' } });
  assert.equal(chunks[3].usage?.cachedReadTokens, 40);
  assert.equal(chunks[3].usage?.reasoningTokens, 15);
});

test('AnthropicAdapter.chatStream: handles thinking, text, partial tool JSON & rate limits', async () => {
  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_9","usage":{"input_tokens":80,"cache_read_input_tokens":30,"cache_creation_input_tokens":10}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Plan"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Ok"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_1","name":"read_file","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\\"b.ts\\"}"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ];
  const { fetchFn, calls } = createMockFetch(() =>
    streamResponse(sse, { 'anthropic-ratelimit-requests-remaining': '19', 'anthropic-ratelimit-tokens-remaining': '5000' }),
  );
  const chunks = await collect(new AnthropicAdapter({ resolveSecret, fetchFn }).chatStream(baseReq('claude-sonnet-4-20250514'), 'k2'));

  assert.equal((calls[0].body as { stream: boolean }).stream, true);
  assert.deepEqual(chunks.map((c) => c.type), ['thought', 'text', 'tool_call', 'usage', 'done']);
  assert.deepEqual(chunks[2].toolCall, { id: 'tu_1', name: 'read_file', arguments: { path: 'b.ts' } });
  assert.equal(chunks[3].usage?.outputTokens, 42);
  assert.equal(chunks[3].usage?.cachedReadTokens, 30);
  assert.equal(chunks[3].rateLimits?.remainingRequests, 19);
});

test('OpenAIAdapter.chatStream: merges indexed tool_calls, usage chunk & [DONE]', async () => {
  const sse = [
    'data: {"id":"cmpl_1","choices":[{"delta":{"reasoning_content":"Step 1"}}]}\n\n',
    'data: {"id":"cmpl_1","choices":[{"delta":{"content":"Hi"}}]}\n\n',
    'data: {"id":"cmpl_1","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"read_","arguments":"{\\"p\\":"}}]}}]}\n\n',
    'data: {"id":"cmpl_1","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"file","arguments":"1}"}}]},"finish_reason":"tool_calls"}]}\n\n',
    'data: {"id":"cmpl_1","choices":[],"usage":{"prompt_tokens":50,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":10},"completion_tokens_details":{"reasoning_tokens":8}}}\n\ndata: [DONE]\n\n',
  ];
  const { fetchFn, calls } = createMockFetch(() => streamResponse(sse, { 'x-ratelimit-remaining-requests': '88' }));
  const chunks = await collect(new OpenAIAdapter({ resolveSecret, fetchFn }).chatStream(baseReq('o3'), 'k3'));

  assert.deepEqual((calls[0].body as { stream_options: unknown }).stream_options, { include_usage: true });
  assert.deepEqual(chunks.map((c) => c.type), ['thought', 'text', 'tool_call', 'usage', 'done']);
  assert.deepEqual(chunks[2].toolCall, { id: 'call_a', name: 'read_file', arguments: { p: 1 } });
  assert.equal(chunks[3].usage?.cachedReadTokens, 10);
  assert.equal(chunks[3].usage?.reasoningTokens, 8);
  assert.equal(chunks[3].rateLimits?.remainingRequests, 88);
});

test('OpenRouterAdapter.chatStream: ignores comments & tracks silent model swap', async () => {
  const sse = [
    ': OPENROUTER PROCESSING\n\n',
    'data: {"id":"gen-9","model":"anthropic/claude-sonnet-4","provider":"AWS Bedrock","choices":[{"delta":{"reasoning":"Why"}}]}\n\n',
    'data: {"id":"gen-9","model":"anthropic/claude-sonnet-4","choices":[{"delta":{"content":"Patched"},"finish_reason":"stop"}]}\n\n',
    'data: {"id":"gen-9","model":"anthropic/claude-sonnet-4","usage":{"prompt_tokens":12,"completion_tokens":6,"cost":0.0012}}\n\ndata: [DONE]\n\n',
  ];
  const { fetchFn } = createMockFetch(() => streamResponse(sse));
  const chunks = await collect(
    new OpenRouterAdapter({ resolveSecret, fetchFn }).chatStream({ ...baseReq('openrouter/auto'), fallbackModels: ['anthropic/claude-sonnet-4'] }, 'k4'),
  );

  assert.deepEqual(chunks.map((c) => c.type), ['thought', 'text', 'usage', 'done']);
  assert.equal(chunks[2].usage?.wasProviderSwapped, true);
  assert.equal(chunks[2].usage?.resolvedModelId, 'anthropic/claude-sonnet-4');
  assert.equal(chunks[2].usage?.upstreamProviderName, 'AWS Bedrock');
  assert.equal(chunks[2].usage?.exactCostUsd, 0.0012);
});

test('UnifiedLocalAdapter.chatStream: streams Ollama NDJSON & LM Studio SSE at $0 cost', async () => {
  const ndjson = [
    '{"model":"qwen2.5-coder:32b","message":{"thinking":"Inspect"}}\n',
    '{"model":"qwen2.5-coder:32b","message":{"content":"Done","tool_calls":[{"function":{"name":"read_file","arguments":{"path":"x.ts"}}}]}}\n',
    '{"model":"qwen2.5-coder:32b","done":true,"prompt_eval_count":33,"eval_count":11}\n',
  ];
  const { fetchFn: ollamaFetch } = createMockFetch(() => streamResponse(ndjson));
  const ollamaChunks = await collect(new UnifiedLocalAdapter({ runtime: 'ollama', fetchFn: ollamaFetch }).chatStream(baseReq('qwen2.5-coder:32b')));
  assert.deepEqual(ollamaChunks.map((c) => c.type), ['thought', 'text', 'tool_call', 'usage', 'done']);
  assert.equal(ollamaChunks[3].usage?.exactCostUsd, 0);
  assert.equal(ollamaChunks[3].usage?.inputTokens, 33);

  const lmsSse = [
    'data: {"model":"deepseek-r1","choices":[{"delta":{"reasoning_content":"Think"}}]}\n\n',
    'data: {"model":"deepseek-r1","choices":[{"delta":{"content":"Ok"}}]}\n\n',
    'data: {"model":"deepseek-r1","choices":[{"delta":{"tool_calls":[{"index":0,"id":"l1","function":{"name":"read_file","arguments":"{\\"a\\":1}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
  ];
  const { fetchFn: lmsFetch, calls: lmsCalls } = createMockFetch(() => streamResponse(lmsSse));
  const lmsChunks = await collect(new UnifiedLocalAdapter({ runtime: 'lm-studio', fetchFn: lmsFetch }).chatStream(baseReq('deepseek-r1')));
  assert.ok(lmsCalls[0].url.endsWith('/v1/chat/completions'));
  assert.deepEqual(lmsChunks.map((c) => c.type), ['thought', 'text', 'tool_call', 'usage', 'done']);
  assert.equal(lmsChunks[3].usage?.exactCostUsd, 0);
});

test('Streaming: aborts stalled stream immediately and propagates GatewayHttpError on non-2xx', async () => {
  const controller = new AbortController();
  const stalledFetch = async () => new Response(new ReadableStream<Uint8Array>({
    start(ctrl) { ctrl.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"First"}}]}\n\n')); },
  }), { status: 200 });
  const seen: StreamChunk[] = [];
  await assert.rejects(async () => {
    for await (const chunk of new OpenAIAdapter({ resolveSecret, fetchFn: stalledFetch }).chatStream(baseReq('o3'), 'k5', controller.signal)) {
      seen.push(chunk);
      controller.abort();
    }
  }, (err: unknown) => err instanceof Error && err.name === 'AbortError');
  assert.equal(seen[0]?.text, 'First');

  const { fetchFn: errFetch } = createMockFetch(() => new Response('rate limited', { status: 429 }));
  await assert.rejects(
    () => collect(new GeminiAdapter({ resolveSecret, fetchFn: errFetch }).chatStream(baseReq('gemini-2.5-pro'), 'k6')),
    (err: unknown) => err instanceof GatewayHttpError && err.statusCode === 429,
  );
});
