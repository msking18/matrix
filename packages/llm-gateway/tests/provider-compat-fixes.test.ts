/**
 * @fileoverview Unit tests for Phase 1A provider compatibility, multimodal, and thinking fixes.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { LLMChatRequest, StreamChunk } from '../../shared-types/src/index.ts';
import { AnthropicAdapter, buildAnthropicPayload } from '../src/adapters/anthropic.adapter.ts';
import { buildGeminiPayload } from '../src/adapters/gemini.adapter.ts';
import { probeOllamaModels } from '../src/adapters/local-runtime-probes.ts';
import { buildChatPayload } from '../src/adapters/openai.adapter.ts';
import { OpenAICompatAdapter } from '../src/adapters/openai-compat.adapter.ts';
import { buildOpenRouterPayload } from '../src/adapters/openrouter-mappers.ts';
import { createMockFetch, jsonResponse } from './mock-fixtures.ts';

const enc = new TextEncoder();
const imgAtt = { kind: 'image' as const, name: 'shot.png', mimeType: 'image/png', contentBase64: 'iVBORw0KGgo=' };

function sseResp(chunks: string[]): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(ctrl) { for (const c of chunks) ctrl.enqueue(enc.encode(c)); ctrl.close(); },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

test('OpenAI: optional-param tools omit strict by default, honor opt-in strict, toolChoice, parallelToolCalls, image & reasoning temp strip', () => {
  const payload = buildChatPayload({
    modelId: 'gpt-5', role: 'coder', temperature: 0.7, thinkingLevel: 'auto',
    toolChoice: 'required', parallelToolCalls: false,
    tools: [
      { name: 'read_file', description: 'Read', parametersSchema: { type: 'object', properties: { p: { type: 'string' }, opt: { type: 'number' } }, required: ['p'] } },
      { name: 'strict_tool', description: 'Strict', strict: true, parametersSchema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false } },
    ],
    messages: [{ role: 'user', content: 'Look at this', attachments: [imgAtt] }],
  });
  const tools = payload.tools as Array<{ function: Record<string, unknown> }>;
  assert.equal('strict' in tools[0]!.function, false);
  assert.equal(tools[1]!.function.strict, true);
  assert.equal(payload.tool_choice, 'required');
  assert.equal(payload.parallel_tool_calls, false);
  assert.equal('temperature' in payload, false);
  assert.deepEqual((payload.messages as Array<{ content: unknown }>)[0]!.content, [
    { type: 'text', text: 'Look at this' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
  ]);

  for (const m of ['o1', 'o3-mini', 'o4-mini', 'gpt-5-mini']) {
    for (const lvl of ['auto', 'off', 'low', 'medium', 'high'] as const) {
      const p = buildChatPayload({ modelId: m, role: 'coder', temperature: 0.5, thinkingLevel: lvl, messages: [{ role: 'user', content: 'hi' }] });
      assert.equal('temperature' in p, false, `expected no temperature for ${m} at ${lvl}`);
    }
  }
  assert.equal(buildChatPayload({ modelId: 'gpt-4.1', role: 'coder', temperature: 0.3, thinkingLevel: 'auto', messages: [{ role: 'user', content: 'hi' }] }).temperature, 0.3);
});

test('Gemini: 2.5 Pro off->128, Flash off->0, functionCall.id & functionResponse.id, inlineData image', () => {
  const proOff = buildGeminiPayload({
    modelId: 'gemini-2.5-pro', role: 'coder', thinkingLevel: 'off',
    messages: [
      { role: 'user', content: 'Inspect', attachments: [imgAtt] },
      { role: 'assistant', content: '', toolCalls: [{ id: 'fc_1', name: 'read_file', arguments: { path: 'a.ts' } }] },
      { role: 'tool', toolCallId: 'fc_1', toolName: 'read_file', content: 'file body' },
    ],
  });
  assert.deepEqual((proOff.generationConfig as Record<string, unknown>).thinkingConfig, { thinkingBudget: 128, includeThoughts: false });
  const contents = proOff.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
  assert.deepEqual(contents[0]!.parts, [{ text: 'Inspect' }, { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }]);
  assert.deepEqual(contents[1]!.parts[0]!.functionCall, { id: 'fc_1', name: 'read_file', args: { path: 'a.ts' } });
  assert.deepEqual(contents[2]!.parts[0]!.functionResponse, { id: 'fc_1', name: 'read_file', response: { result: 'file body' } });

  const flashOff = buildGeminiPayload({ modelId: 'gemini-2.5-flash', role: 'coder', thinkingLevel: 'off', messages: [{ role: 'user', content: 'hi' }] });
  assert.deepEqual((flashOff.generationConfig as Record<string, unknown>).thinkingConfig, { thinkingBudget: 0, includeThoughts: false });
});

test('Anthropic: signature_delta + redacted_thinking stream, thinking replay only when enabled, off omits thinking, image part', async () => {
  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":10}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step 1"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_abc"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"enc_blob"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"Done"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ];
  const { fetchFn } = createMockFetch(() => sseResp(sse));
  const chunks: StreamChunk[] = [];
  for await (const c of new AnthropicAdapter({ resolveSecret: () => 'sk', fetchFn }).chatStream({
    modelId: 'claude-sonnet-4', role: 'coder', thinkingLevel: 'low', messages: [{ role: 'user', content: 'Go' }],
  }, 'k1')) chunks.push(c);

  const thoughts = chunks.filter((c) => c.type === 'thought');
  assert.equal(thoughts[0]?.text, 'Step 1');
  assert.equal(thoughts[1]?.signature, 'sig_abc');
  assert.equal(thoughts[2]?.redactedData, 'enc_blob');

  const historyMsgs: LLMChatRequest['messages'] = [
    { role: 'user', content: 'See img', attachments: [imgAtt] },
    {
      role: 'assistant', content: 'Calling tool',
      thinkingBlocks: [{ type: 'thinking', thinking: 'Step 1', signature: 'sig_abc' }, { type: 'redacted_thinking', data: 'enc_blob' }],
      toolCalls: [{ id: 'tu_1', name: 'read_file', arguments: { p: 'x' } }],
    },
    { role: 'tool', toolCallId: 'tu_1', toolName: 'read_file', content: 'ok' },
  ];
  const enabled = buildAnthropicPayload({ modelId: 'claude-sonnet-4', role: 'coder', thinkingLevel: 'low', messages: historyMsgs });
  const enMsgs = enabled.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
  assert.deepEqual(enMsgs[0]!.content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } });
  assert.deepEqual(enMsgs[1]!.content.map((b) => b.type), ['thinking', 'redacted_thinking', 'text', 'tool_use']);
  assert.equal(enMsgs[1]!.content[0]!.signature, 'sig_abc');

  const off = buildAnthropicPayload({ modelId: 'claude-sonnet-4', role: 'coder', thinkingLevel: 'off', messages: historyMsgs });
  assert.equal('thinking' in off, false);
  const offMsgs = off.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
  assert.deepEqual(offMsgs[1]!.content.map((b) => b.type), ['text', 'tool_use']);
});

test('DeepSeek reasoning_content, Mistral 9-char tool_call_id, OpenRouter plain tool string, Ollama missing capabilities', async () => {
  const dsPayload = new OpenAICompatAdapter({ provider: 'deepseek', resolveSecret: () => 'sk' }).buildPayload({
    modelId: 'deepseek-reasoner', role: 'coder',
    messages: [
      { role: 'user', content: 'Solve' },
      { role: 'assistant', content: 'Checking', reasoningContent: 'Let me think...', toolCalls: [{ id: 'call_1', name: 'read_file', arguments: {} }] },
      { role: 'tool', toolCallId: 'call_1', toolName: 'read_file', content: 'ok' },
    ],
  });
  assert.equal((dsPayload.messages as Array<Record<string, unknown>>)[1]!.reasoning_content, 'Let me think...');

  const groqPayload = new OpenAICompatAdapter({ provider: 'groq', resolveSecret: () => 'sk' }).buildPayload({
    modelId: 'openai/gpt-oss-120b', role: 'coder',
    messages: [
      { role: 'user', content: 'is git initialized?' },
      { role: 'assistant', content: '', reasoningContent: 'Need to check .git', toolCalls: [{ id: 'call_g1', name: 'run_shell', arguments: {} }] },
      { role: 'tool', toolCallId: 'call_g1', toolName: 'run_shell', content: 'true' },
    ],
  });
  assert.equal('reasoning_content' in (groqPayload.messages as Array<Record<string, unknown>>)[1]!, false);

  const mPayload = new OpenAICompatAdapter({ provider: 'mistral', resolveSecret: () => 'sk' }).buildPayload({
    modelId: 'mistral-large-latest', role: 'coder',
    messages: [
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_very_long_id_12345', name: 'read_file', arguments: {} }, { id: 'ValidId99', name: 'write_file', arguments: {} }] },
      { role: 'tool', toolCallId: 'call_very_long_id_12345', toolName: 'read_file', content: 'r1' },
      { role: 'tool', toolCallId: 'ValidId99', toolName: 'write_file', content: 'r2' },
    ],
  });
  const mMsgs = mPayload.messages as Array<Record<string, unknown>>;
  const [tc0, tc1] = (mMsgs[0]!.tool_calls as Array<{ id: string }>).map((t) => t.id);
  assert.match(tc0!, /^[a-zA-Z0-9]{9}$/);
  assert.equal(tc0, mMsgs[1]!.tool_call_id);
  assert.equal(tc1, 'ValidId99');
  assert.equal(tc1, mMsgs[2]!.tool_call_id);

  const orAnthMsgs = buildOpenRouterPayload({
    modelId: 'anthropic/claude-sonnet-4', role: 'coder',
    messages: [{ role: 'system', content: 'Sys', cacheBreakpoint: true }, { role: 'tool', toolCallId: 'c1', toolName: 'read_file', content: 'tool text', cacheBreakpoint: true }],
  }).messages as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(orAnthMsgs[0]!.content));
  assert.deepEqual(orAnthMsgs[1]!.content, [{ type: 'text', text: 'tool text', cache_control: { type: 'ephemeral' } }]);

  const orGoogMsgs = buildOpenRouterPayload({
    modelId: 'google/gemini-2.5-pro', role: 'coder',
    messages: [{ role: 'system', content: 'Sys', cacheBreakpoint: true }, { role: 'tool', toolCallId: 'c1', toolName: 'read_file', content: 'tool text', cacheBreakpoint: true }],
  }).messages as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(orGoogMsgs[0]!.content));
  assert.equal(orGoogMsgs[1]!.content, 'tool text');

  const { fetchFn } = createMockFetch((call) => {
    if (call.url.endsWith('/api/version')) return jsonResponse({ version: '0.6.0' });
    if (call.url.endsWith('/api/tags')) return jsonResponse({ models: [{ name: 'legacy:latest' }, { name: 'no-tools:latest' }] });
    if (call.url.endsWith('/api/ps')) return jsonResponse({ models: [] });
    return (call.body as { model: string }).model === 'legacy:latest'
      ? jsonResponse({ model_info: { 'llama.context_length': 16384 } })
      : jsonResponse({ capabilities: ['completion'], model_info: {} });
  });
  const models = await probeOllamaModels(fetchFn, 'http://127.0.0.1:11434');
  assert.equal(models[0]!.supportsTools, true);
  assert.equal(models[1]!.supportsTools, false);
});
