/**
 * @fileoverview Unit tests for OpenAI Responses API (`/v1/responses`) routing,
 * payload serialization, non-streaming parsing, and SSE streaming for GPT-6+ models.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { LLMChatRequest, StreamChunk } from '../../shared-types/src/index.ts';
import { buildResponsesPayload, OpenAIAdapter, shouldUseOpenAIResponses } from '../src/adapters/openai.adapter.ts';

const enc = new TextEncoder();

function sseResp(chunks: string[]): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(ctrl) { for (const c of chunks) ctrl.enqueue(enc.encode(c)); ctrl.close(); },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

test('shouldUseOpenAIResponses routes only gpt-[6-9] models to /v1/responses', () => {
  const base = (modelId: string): LLMChatRequest => ({ modelId, role: 'coder', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(shouldUseOpenAIResponses(base('gpt-6.3-astra')), true);
  assert.equal(shouldUseOpenAIResponses(base('gpt-6.2-sol')), true);
  assert.equal(shouldUseOpenAIResponses(base('gpt-5.1')), false);
  assert.equal(shouldUseOpenAIResponses(base('o3')), false);
});

test('buildResponsesPayload maps instructions, tools, tool results, images, and reasoning effort', () => {
  const payload = buildResponsesPayload({
    modelId: 'gpt-6.3-astra',
    role: 'coder',
    temperature: 0.4,
    thinkingLevel: 'xhigh',
    maxOutputTokens: 4096,
    cacheKey: 'proj:1',
    cacheTtl: 'extended',
    tools: [{ name: 'read_file', description: 'Read file', parametersSchema: { type: 'object', properties: { p: { type: 'string' } }, required: ['p'] } }],
    messages: [
      { role: 'system', content: 'System rules' },
      { role: 'user', content: 'Check image', attachments: [{ kind: 'image', name: 'a.png', mimeType: 'image/png', contentBase64: 'AAA=' }] },
      { role: 'assistant', content: 'Checking', toolCalls: [{ id: 'call_1', name: 'read_file', arguments: { p: 'a.ts' } }] },
      { role: 'tool', toolCallId: 'call_1', toolName: 'read_file', content: 'const x = 1;' },
    ],
  });

  assert.equal(payload.instructions, 'System rules');
  assert.equal('temperature' in payload, false);
  assert.deepEqual(payload.reasoning, { effort: 'xhigh', summary: 'auto' });
  assert.equal(payload.max_output_tokens, 4096);
  assert.equal(payload.prompt_cache_key, 'proj:1');
  assert.equal(payload.prompt_cache_retention, '24h');
  assert.deepEqual(payload.tools, [{
    type: 'function',
    name: 'read_file',
    description: 'Read file',
    parameters: { type: 'object', properties: { p: { type: 'string' } }, required: ['p'] },
  }]);
  const input = payload.input as Array<Record<string, unknown>>;
  assert.deepEqual(input[0], {
    role: 'user',
    content: [
      { type: 'input_text', text: 'Check image' },
      { type: 'input_image', image_url: 'data:image/png;base64,AAA=' },
    ],
  });
  assert.deepEqual(input[1], { role: 'assistant', content: 'Checking' });
  assert.deepEqual(input[2], { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"p":"a.ts"}' });
  assert.deepEqual(input[3], { type: 'function_call_output', call_id: 'call_1', output: 'const x = 1;' });

  const offPayload = buildResponsesPayload({ modelId: 'gpt-6.3-astra', role: 'coder', thinkingLevel: 'off', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal('reasoning' in offPayload, false);
});

test('OpenAIAdapter.chat routes gpt-6.3-astra to /v1/responses and parses output + usage', async () => {
  let seenUrl = '';
  const adapter = new OpenAIAdapter({
    resolveSecret: () => 'sk-test',
    fetchFn: async (input) => {
      seenUrl = String(input);
      return new Response(JSON.stringify({
        id: 'resp_123',
        model: 'gpt-6.3-astra',
        output: [
          { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Plan first.' }] },
          { type: 'message', content: [{ type: 'output_text', text: 'Done.' }] },
          { type: 'function_call', id: 'fc_item_1', call_id: 'call_99', name: 'read_file', arguments: '{"filePath":"index.ts"}' },
        ],
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          total_tokens: 1200,
          input_tokens_details: { cached_tokens: 400 },
          output_tokens_details: { reasoning_tokens: 50 },
        },
      }), { status: 200, headers: { 'x-ratelimit-remaining-requests': '99' } });
    },
  });

  const res = await adapter.chat({
    modelId: 'gpt-6.3-astra',
    role: 'coder',
    thinkingLevel: 'max',
    messages: [{ role: 'user', content: 'Run' }],
    tools: [{ name: 'read_file', description: 'Read', parametersSchema: { type: 'object', properties: {} } }],
  }, 'k1');

  assert.equal(seenUrl, 'https://api.openai.com/v1/responses');
  assert.equal(res.content, 'Done.');
  assert.equal(res.reasoningContent, 'Plan first.');
  assert.deepEqual(res.toolCalls, [{ id: 'call_99', name: 'read_file', arguments: { filePath: 'index.ts' } }]);
  assert.equal(res.usage.inputTokens, 600);
  assert.equal(res.usage.cachedReadTokens, 400);
  assert.equal(res.usage.outputTokens, 150);
  assert.equal(res.usage.reasoningTokens, 50);
  assert.equal(res.rateLimits?.remainingRequests, 99);
});

test('OpenAIAdapter.chatStream parses /v1/responses SSE deltas, function calls, and usage', async () => {
  let seenUrl = '';
  const sse = [
    'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"Thinking..."}\n\n',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello "}\n\n',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"world"}\n\n',
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read_file"}}\n\n',
    'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"p\\":\\"a"}\n\n',
    'event: response.function_call_arguments.done\ndata: {"type":"response.function_call_arguments.done","item_id":"fc_1","arguments":"{\\"p\\":\\"a.ts\\"}"}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_stream","model":"gpt-6.3-astra","status":"completed","usage":{"input_tokens":500,"output_tokens":100,"input_tokens_details":{"cached_tokens":100},"output_tokens_details":{"reasoning_tokens":20}}}}\n\n',
  ];
  const adapter = new OpenAIAdapter({
    resolveSecret: () => 'sk-test',
    fetchFn: async (input) => {
      seenUrl = String(input);
      return sseResp(sse);
    },
  });

  const chunks: StreamChunk[] = [];
  for await (const c of adapter.chatStream({
    modelId: 'gpt-6.3-astra',
    role: 'coder',
    thinkingLevel: 'xhigh',
    messages: [{ role: 'user', content: 'Hi' }],
  }, 'k1')) chunks.push(c);

  assert.equal(seenUrl, 'https://api.openai.com/v1/responses');
  assert.deepEqual(chunks.filter((c) => c.type === 'thought').map((c) => c.text), ['Thinking...']);
  assert.equal(chunks.filter((c) => c.type === 'text').map((c) => c.text).join(''), 'Hello world');
  assert.deepEqual(chunks.filter((c) => c.type === 'tool_call').map((c) => c.toolCall), [{ id: 'call_1', name: 'read_file', arguments: { p: 'a.ts' } }]);
  const usageChunk = chunks.find((c) => c.type === 'usage');
  assert.equal(usageChunk?.usage.inputTokens, 400);
  assert.equal(usageChunk?.usage.cachedReadTokens, 100);
  assert.equal(usageChunk?.usage.outputTokens, 80);
  assert.equal(usageChunk?.usage.reasoningTokens, 20);
  assert.equal(chunks.at(-1)?.type, 'done');
});

test('buildResponsesPayload and streamOpenAIResponses support nativeWebSearch', async () => {
  const payload = buildResponsesPayload({
    modelId: 'gpt-6.3-astra',
    role: 'coder',
    nativeWebSearch: true,
    tools: [
      { name: 'read_file', description: 'Read', parametersSchema: { type: 'object', properties: {} } },
      { name: 'web_search', description: 'Client search', parametersSchema: { type: 'object', properties: {} } },
    ],
    messages: [{ role: 'user', content: 'Search docs' }],
  });
  assert.deepEqual(payload.tools, [
    { type: 'function', name: 'read_file', description: 'Read', parameters: { type: 'object', properties: {} } },
    { type: 'web_search' },
  ]);

  const adapter = new OpenAIAdapter({
    resolveSecret: () => 'sk-test',
    fetchFn: async () => sseResp([
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"type":"web_search_call","id":"ws_1"}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Result"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_ws","model":"gpt-6.3-astra","status":"completed"}}\n\n',
    ]),
  });
  const chunks: StreamChunk[] = [];
  for await (const c of adapter.chatStream({
    modelId: 'gpt-6.3-astra',
    role: 'coder',
    nativeWebSearch: true,
    messages: [{ role: 'user', content: 'Search docs' }],
  }, 'k1')) chunks.push(c);
  assert.deepEqual(chunks.filter((c) => c.type === 'thought').map((c) => c.text), ['\n[Native web_search]\n']);
  assert.equal(chunks.filter((c) => c.type === 'text').map((c) => c.text).join(''), 'Result');
});
