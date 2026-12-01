/**
 * @fileoverview Edge-case regression tests for `@matrix/llm-gateway` adapters and SmartRouter.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AnthropicAdapter,
  GeminiAdapter,
  OpenAIAdapter,
  OpenRouterAdapter,
  SmartRouter,
  UnifiedLocalAdapter,
  buildByteStableMessages,
  parseJsonArgs,
} from '../src/index.ts';
import { createMockFetch, jsonResponse } from './mock-fixtures.ts';

const resolveSecret = async (id: string) => `secret_${id}`;

test('OpenRouterAdapter: falls back gracefully on /generation 404 & encodes endpoint slugs', async () => {
  const { fetchFn, calls } = createMockFetch((call) => {
    if (call.url.includes('/endpoints')) return jsonResponse({ data: { endpoints: [] } });
    if (call.url.endsWith('/chat/completions')) {
      return jsonResponse({
        id: 'gen-404',
        model: 'anthropic/claude-sonnet-4',
        choices: [{ message: { content: 'Billed turn OK' } }],
        usage: { prompt_tokens: 120, completion_tokens: 30 },
      });
    }
    return jsonResponse({ error: 'Not Found' }, 404);
  });

  const adapter = new OpenRouterAdapter({ resolveSecret, fetchFn });
  await adapter.probeModelEndpoints('org with space/model:v1', 'key_or');
  assert.ok(calls[0].url.includes('/models/org%20with%20space/model%3Av1/endpoints'));

  const res = await adapter.chat(
    { modelId: 'openrouter/auto', role: 'coder', messages: [{ role: 'user', content: 'hi' }] },
    'key_or',
  );
  assert.equal(res.content, 'Billed turn OK');
  assert.equal(res.usage.resolvedModelId, 'anthropic/claude-sonnet-4');
  assert.equal(res.usage.inputTokens, 120);
  assert.equal(res.usage.outputTokens, 30);
});

test('SmartRouter: fails over when fetchFn rejects on network timeout', async () => {
  const timeoutFetch = async () => {
    throw new DOMException('The operation timed out.', 'TimeoutError');
  };
  const { fetchFn: localFetch } = createMockFetch(() =>
    jsonResponse({ model: 'qwen2.5-coder:14b', message: { content: 'Fallback OK' }, prompt_eval_count: 5, eval_count: 3 }),
  );
  const router = new SmartRouter({
    adapters: {
      openai: new OpenAIAdapter({ resolveSecret, fetchFn: timeoutFetch }),
      ollama: new UnifiedLocalAdapter({ runtime: 'ollama', fetchFn: localFetch }),
    },
    roleRoutes: {
      coder: [
        { provider: 'openai', modelId: 'gpt-4o', apiKeyId: 'key_oai' },
        { provider: 'ollama', modelId: 'qwen2.5-coder:14b', apiKeyId: null },
      ],
    },
  });

  const result = await router.routeChat({ role: 'coder', messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(result.routeTaken.provider, 'ollama');
  assert.equal(result.failoverEvents.length, 1);
  assert.equal(result.failoverEvents[0].statusCode, 504);
});

test('Adapter edge guards: Anthropic merges user blocks, OpenAI omits temperature on reasoning, Gemini strips models/', async () => {
  const { fetchFn: antFetch, calls: antCalls } = createMockFetch(() =>
    jsonResponse({ id: 'm1', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }),
  );
  await new AnthropicAdapter({ resolveSecret, fetchFn: antFetch }).chat(
    {
      modelId: 'claude-sonnet-4',
      role: 'coder',
      thinkingBudgetTokens: 6000,
      messages: [
        { role: 'tool', toolCallId: 't1', content: 'res1' },
        { role: 'user', content: 'follow-up' },
      ],
    },
    'k',
  );
  const antBody = antCalls[0].body as { max_tokens: number; messages: Array<{ role: string; content: unknown[] }> };
  assert.equal(antBody.max_tokens, 7024);
  assert.equal(antBody.messages.length, 1);
  assert.equal(antBody.messages[0].role, 'user');
  assert.equal(antBody.messages[0].content.length, 2);

  const { fetchFn: oaiFetch, calls: oaiCalls } = createMockFetch(() =>
    jsonResponse({ id: 'c1', choices: [{ message: { content: 'ok' } }], usage: {} }),
  );
  await new OpenAIAdapter({ resolveSecret, fetchFn: oaiFetch }).chat(
    { modelId: 'o3', role: 'coder', temperature: 0.7, thinkingBudgetTokens: 2048, messages: [{ role: 'user', content: 'hi' }] },
    'k',
  );
  assert.equal('temperature' in (oaiCalls[0].body as Record<string, unknown>), false);

  const { fetchFn: gemFetch, calls: gemCalls } = createMockFetch(() => jsonResponse({ candidates: [] }));
  await new GeminiAdapter({ resolveSecret, fetchFn: gemFetch }).chat(
    { modelId: 'models/gemini-2.5-pro', role: 'coder', messages: [{ role: 'user', content: 'hi' }] },
    'k',
  );
  assert.ok(gemCalls[0].url.endsWith('/models/gemini-2.5-pro:generateContent'));

  assert.deepEqual(parseJsonArgs('[1,2,3]'), {});
  const ordered = buildByteStableMessages([
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1', cacheBreakpoint: true },
    { role: 'system', content: 'sys' },
  ]);
  assert.deepEqual(ordered.map((m) => m.role), ['system', 'user', 'assistant']);
});
