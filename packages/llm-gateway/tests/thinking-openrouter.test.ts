/**
 * @fileoverview Unit tests for `thinkingLevel` mapping across all 5 providers
 * (Anthropic, OpenAI, Gemini, OpenRouter, Local) and OpenRouter provider prefs.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { LLMChatRequest } from '../../shared-types/src/index.ts';
import { buildAnthropicPayload } from '../src/adapters/anthropic.adapter.ts';
import { buildGeminiPayload } from '../src/adapters/gemini.adapter.ts';
import { buildLocalChatPayload } from '../src/adapters/local-streams.ts';
import { buildChatPayload } from '../src/adapters/openai.adapter.ts';
import { OpenAICompatAdapter } from '../src/adapters/openai-compat.adapter.ts';
import { buildOpenRouterPayload } from '../src/adapters/openrouter-mappers.ts';

const base = (modelId: string, extra: Partial<LLMChatRequest> = {}): LLMChatRequest => ({
  modelId,
  role: 'coder',
  messages: [{ role: 'user', content: 'Solve' }],
  ...extra,
});

test('Anthropic thinkingLevel: off, low, medium, high, auto', () => {
  const off = buildAnthropicPayload(base('claude-sonnet-4', { thinkingLevel: 'off', temperature: 0.3 }));
  assert.equal(off.thinking, undefined);
  assert.equal(off.temperature, 0.3);

  const low = buildAnthropicPayload(base('claude-sonnet-4', { thinkingLevel: 'low', temperature: 0.3 }));
  assert.deepEqual(low.thinking, { type: 'enabled', budget_tokens: 2048 });
  assert.equal(low.temperature, undefined);
  assert.equal(low.max_tokens, 4096);

  const med = buildAnthropicPayload(base('claude-sonnet-4', { thinkingLevel: 'medium', maxOutputTokens: 2000 }));
  assert.deepEqual(med.thinking, { type: 'enabled', budget_tokens: 8192 });
  assert.equal(med.max_tokens, 9216);

  const high = buildAnthropicPayload(base('claude-sonnet-4', { thinkingLevel: 'high' }));
  assert.deepEqual(high.thinking, { type: 'enabled', budget_tokens: 24576 });
  assert.equal(high.max_tokens, 25600);

  const auto = buildAnthropicPayload(base('claude-sonnet-4', { thinkingLevel: 'auto', temperature: 0.2 }));
  assert.equal(auto.thinking, undefined);
  assert.equal(auto.temperature, 0.2);
});

test('OpenAI thinkingLevel: off, low, medium, high, auto & legacy budget 0', () => {
  const off = buildChatPayload(base('o3', { thinkingLevel: 'off', temperature: 0.4 }));
  assert.equal(off.reasoning_effort, undefined);
  assert.equal(off.temperature, undefined);

  const zero = buildChatPayload(base('o3', { thinkingBudgetTokens: 0, temperature: 0.4 }));
  assert.equal(zero.reasoning_effort, undefined);
  assert.equal(zero.temperature, undefined);

  for (const level of ['low', 'medium', 'high'] as const) {
    const p = buildChatPayload(base('o3', { thinkingLevel: level, temperature: 0.4 }));
    assert.equal(p.reasoning_effort, level);
    assert.equal(p.temperature, undefined);
  }

  const auto = buildChatPayload(base('o3', { thinkingLevel: 'auto', temperature: 0.5 }));
  assert.equal(auto.reasoning_effort, undefined);
  assert.equal(auto.temperature, undefined);

  const gpt4 = buildChatPayload(base('gpt-4.1', { thinkingLevel: 'off', temperature: 0.4 }));
  assert.equal(gpt4.temperature, 0.4);
});

test('Gemini thinkingLevel: gemini-3 uses thinkingLevel, gemini-2.5 uses thinkingBudget', () => {
  const off = buildGeminiPayload(base('gemini-2.5-pro', { thinkingLevel: 'off' }));
  assert.deepEqual((off.generationConfig as Record<string, unknown>).thinkingConfig, {
    thinkingBudget: 128,
    includeThoughts: false,
  });

  const offFlash = buildGeminiPayload(base('gemini-2.5-flash', { thinkingLevel: 'off' }));
  assert.deepEqual((offFlash.generationConfig as Record<string, unknown>).thinkingConfig, {
    thinkingBudget: 0,
    includeThoughts: false,
  });

  const g3 = buildGeminiPayload(base('gemini-3-pro', { thinkingLevel: 'high' }));
  assert.deepEqual((g3.generationConfig as Record<string, unknown>).thinkingConfig, {
    thinkingLevel: 'high',
    includeThoughts: true,
  });

  const g25 = buildGeminiPayload(base('gemini-2.5-pro', { thinkingLevel: 'medium' }));
  assert.deepEqual((g25.generationConfig as Record<string, unknown>).thinkingConfig, {
    thinkingBudget: 8192,
    includeThoughts: true,
  });

  const g25Low = buildGeminiPayload(base('gemini-2.5-flash', { thinkingLevel: 'low' }));
  assert.deepEqual((g25Low.generationConfig as Record<string, unknown>).thinkingConfig, {
    thinkingBudget: 2048,
    includeThoughts: true,
  });

  const autoNoBudget = buildGeminiPayload(base('gemini-2.5-pro', { thinkingLevel: 'auto' }));
  assert.deepEqual((autoNoBudget.generationConfig as Record<string, unknown>).thinkingConfig, {
    includeThoughts: true,
  });

  const autoNonThinking = buildGeminiPayload(base('gemini-2.0-flash', { thinkingLevel: 'auto' }));
  assert.equal(autoNonThinking.generationConfig, undefined);

  const autoBudget = buildGeminiPayload(base('gemini-2.5-pro', { thinkingLevel: 'auto', thinkingBudgetTokens: 1024 }));
  assert.deepEqual((autoBudget.generationConfig as Record<string, unknown>).thinkingConfig, {
    thinkingBudget: 1024,
    includeThoughts: true,
  });
});

test('OpenRouter thinkingLevel: off, low, medium, high, auto & no forced provider', () => {
  const off = buildOpenRouterPayload(base('anthropic/claude-sonnet-4', { thinkingLevel: 'off' }));
  assert.deepEqual(off.reasoning, { enabled: false });
  assert.equal(off.provider, undefined);

  for (const level of ['low', 'medium', 'high'] as const) {
    const p = buildOpenRouterPayload(base('openai/o3', { thinkingLevel: level }));
    assert.deepEqual(p.reasoning, { effort: level });
  }

  const autoEmpty = buildOpenRouterPayload(base('openai/o3', { thinkingLevel: 'auto' }));
  assert.equal(autoEmpty.reasoning, undefined);

  const autoBudget = buildOpenRouterPayload(base('openai/o3', { thinkingLevel: 'auto', thinkingBudgetTokens: 4096 }));
  assert.deepEqual(autoBudget.reasoning, { max_tokens: 4096 });
});

test('Local thinkingLevel: Ollama gpt-oss vs standard & LM Studio reasoning_effort', () => {
  assert.equal(buildLocalChatPayload('ollama', base('qwen3:14b', { thinkingLevel: 'off' }), false).think, false);
  assert.equal(buildLocalChatPayload('ollama', base('qwen3:14b', { thinkingLevel: 'medium' }), false).think, true);
  assert.equal(buildLocalChatPayload('ollama', base('gpt-oss:20b', { thinkingLevel: 'high' }), false).think, 'high');
  assert.equal(buildLocalChatPayload('ollama', base('qwen3:14b', { thinkingLevel: 'auto' }), false).think, undefined);

  assert.equal(buildLocalChatPayload('lm-studio', base('local-r1', { thinkingLevel: 'low' }), false).reasoning_effort, 'low');
  assert.equal(buildLocalChatPayload('vllm', base('local-r1', { thinkingLevel: 'off' }), false).reasoning_effort, undefined);
  assert.equal(buildLocalChatPayload('llama-cpp', base('local-r1', { thinkingLevel: 'auto' }), false).reasoning_effort, undefined);
});

test('OpenRouter cache_control applies only to anthropic/* & google/* and keeps tool content plain string', () => {
  const messages = [
    { role: 'system' as const, content: 'Rules', cacheBreakpoint: true },
    { role: 'user' as const, content: 'Prompt', cacheBreakpoint: true },
    { role: 'tool' as const, toolCallId: 'c1', toolName: 'read_file', content: '[masked]', cacheBreakpoint: true },
  ];
  const anth = buildOpenRouterPayload(base('anthropic/claude-sonnet-4.5', { messages }));
  const gem = buildOpenRouterPayload(base('google/gemini-2.5-pro', { messages }));
  const oss = buildOpenRouterPayload(base('meta-llama/llama-3.3-70b', { messages }));
  assert.deepEqual((anth.messages as Array<Record<string, unknown>>)[0]?.content, [{ type: 'text', text: 'Rules', cache_control: { type: 'ephemeral' } }]);
  assert.equal((gem.messages as Array<Record<string, unknown>>)[2]?.content, '[masked]');
  assert.equal((oss.messages as Array<Record<string, unknown>>)[0]?.content, 'Rules');
});

test('Anthropic serializes assistant toolCalls to tool_use and attaches cache_control to tool_result', () => {
  const payload = buildAnthropicPayload(base('claude-sonnet-4-5', {
    messages: [
      { role: 'system', content: 'Sys', cacheBreakpoint: true },
      { role: 'assistant', content: 'Checking', toolCalls: [{ id: 'tc1', name: 'read_file', arguments: { filePath: 'a.ts' } }] },
      { role: 'tool', toolCallId: 'tc1', toolName: 'read_file', content: '[masked]', cacheBreakpoint: true },
    ],
  }));
  const msgs = payload.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
  assert.deepEqual(msgs[0]?.content, [{ type: 'text', text: 'Checking' }, { type: 'tool_use', id: 'tc1', name: 'read_file', input: { filePath: 'a.ts' } }]);
  assert.deepEqual(msgs[1]?.content[0]?.cache_control, { type: 'ephemeral' });
});

test('OpenAI prompt_cache_key, DeepSeek prompt_cache_hit_tokens, and xAI x-grok-conv-id work end-to-end', async () => {
  const oa = buildChatPayload(base('gpt-4.1', { cacheKey: 'project:node-1' } as never));
  assert.equal(oa.prompt_cache_key, 'project:node-1');

  let xaiHeader: string | undefined;
  const ds = new OpenAICompatAdapter({
    provider: 'deepseek',
    resolveSecret: () => 'sk-ds',
    fetchFn: async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1000, completion_tokens: 20, prompt_cache_hit_tokens: 800 } }), { status: 200 }),
  });
  const dsRes = await ds.chat(base('deepseek-chat'), 'k1');
  assert.equal(dsRes.usage.cachedReadTokens, 800);
  assert.equal(dsRes.usage.inputTokens, 200);

  const xai = new OpenAICompatAdapter({
    provider: 'xai',
    resolveSecret: () => 'sk-xai',
    fetchFn: async (_u, init) => { xaiHeader = (init?.headers as Record<string, string>)['x-grok-conv-id']; return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 }); },
  });
  await xai.chat(base('grok-4', { cacheKey: 'project:node-2' } as never), 'k2');
  assert.equal(xaiHeader, 'project:node-2');
});
