/**
 * @fileoverview Comprehensive offline unit tests for `@matrix/llm-gateway` adapters,
 * local runtime probes, and `SmartRouter` failover behavior.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import './local-proxy.test.ts';
import './remediation.edge.test.ts';
import {
  AnthropicAdapter,
  GeminiAdapter,
  OpenAIAdapter,
  OpenRouterAdapter,
  SmartRouter,
  UnifiedLocalAdapter,
} from '../src/index.ts';
import {
  createLocalRuntimeMockFetch,
  createMockFetch,
  createOpenRouterMockFetch,
  GEMINI_CHAT_FIXTURE,
  GEMINI_MODELS_FIXTURE,
  jsonResponse,
} from './mock-fixtures.ts';

const resolveSecret = async (id: string) => `secret_${id}`;

test('GeminiAdapter: @google/genai model discovery, thinkingConfig, cache tokens & functionCall', async () => {
  const { fetchFn, calls } = createMockFetch((call) =>
    call.method === 'GET' ? jsonResponse(GEMINI_MODELS_FIXTURE) : jsonResponse(GEMINI_CHAT_FIXTURE),
  );
  const adapter = new GeminiAdapter({ resolveSecret, fetchFn });
  const models = await adapter.discoverModels('key_gem');
  assert.equal(models[0].modelId, 'gemini-2.5-pro');
  assert.equal(models[0].supportsCaching, true);
  assert.equal(models[0].supportsThinking, true);

  const res = await adapter.chat(
    {
      modelId: 'gemini-2.5-pro',
      role: 'coder',
      thinkingBudgetTokens: 2048,
      tools: [{ name: 'read_file', description: 'Read file', parametersSchema: { type: 'object' } }],
      messages: [
        { role: 'user', content: 'Inspect index.ts' },
        { role: 'system', content: 'Static rules', cacheBreakpoint: true },
      ],
    },
    'key_gem',
  );
  const postBody = calls[1].body as Record<string, unknown>;
  assert.ok(calls[1].url.includes('/v1beta/models/gemini-2.5-pro:generateContent'));
  assert.deepEqual(postBody.systemInstruction, { parts: [{ text: 'Static rules' }] });
  assert.deepEqual((postBody.generationConfig as Record<string, unknown>).thinkingConfig, {
    thinkingBudget: 2048,
    includeThoughts: true,
  });
  assert.equal(res.usage.cachedReadTokens, 900);
  assert.equal(res.usage.reasoningTokens, 310);
  assert.equal(res.toolCalls[0].name, 'read_file');
});

test('AnthropicAdapter: ephemeral cache_control injection & rate-limit headers', async () => {
  const { fetchFn, calls } = createMockFetch(() =>
    jsonResponse(
      { id: 'msg_01', content: [{ type: 'thinking', thinking: 'Plan' }, { type: 'text', text: 'Done' }], usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 800, cache_creation_input_tokens: 200 } },
      200,
      { 'anthropic-ratelimit-requests-remaining': '49', 'anthropic-ratelimit-tokens-remaining': '95000', 'anthropic-ratelimit-tokens-reset': '2026-11-18T14:15:00Z' },
    ),
  );
  const adapter = new AnthropicAdapter({ resolveSecret, fetchFn });
  const res = await adapter.chat(
    { modelId: 'claude-sonnet-4-20250514', role: 'planner', thinkingBudgetTokens: 4096, messages: [{ role: 'system', content: 'Repo map', cacheBreakpoint: true }, { role: 'user', content: 'Plan' }] },
    'key_ant',
  );
  const body = calls[0].body as { system: Array<{ cache_control?: { type: string } }> };
  assert.deepEqual(body.system[0].cache_control, { type: 'ephemeral' });
  assert.equal(res.usage.cachedReadTokens, 800);
  assert.equal(res.usage.cachedWriteTokens, 200);
  assert.equal(res.rateLimits?.remainingRequests, 49);
  assert.equal(res.rateLimits?.remainingTokens, 95000);
});

test('OpenAIAdapter: filters non-coding models & normalizes reasoning/cached usage', async () => {
  const { fetchFn } = createMockFetch((call) =>
    call.method === 'GET'
      ? jsonResponse({ data: [{ id: 'o3' }, { id: 'whisper-1' }, { id: 'dall-e-3' }, { id: 'text-embedding-3-large' }] })
      : jsonResponse(
          { id: 'chatcmpl_1', choices: [{ message: { content: 'Fixed.' } }], usage: { prompt_tokens: 500, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 300 }, completion_tokens_details: { reasoning_tokens: 70 } } },
          200,
          { 'x-ratelimit-remaining-requests': '99', 'x-ratelimit-remaining-tokens': '199000' },
        ),
  );
  const adapter = new OpenAIAdapter({ resolveSecret, fetchFn });
  const models = await adapter.discoverModels('key_oai');
  assert.deepEqual(models.map((m) => m.modelId), ['o3']);
  const res = await adapter.chat(
    { modelId: 'o3', role: 'reviewer', thinkingBudgetTokens: 4096, messages: [{ role: 'user', content: 'Review' }] },
    'key_oai',
  );
  assert.equal(res.usage.cachedReadTokens, 300);
  assert.equal(res.usage.reasoningTokens, 70);
  assert.equal(res.rateLimits?.remainingRequests, 99);
});

test('OpenRouterAdapter: discovery, endpoints, balance, coding guardrails & silent swap resolution', async () => {
  const { fetchFn, calls } = createOpenRouterMockFetch();
  const adapter = new OpenRouterAdapter({ resolveSecret, fetchFn });
  assert.equal((await adapter.discoverModels('key_or'))[0].inputCostPer1mUsd, 3);
  assert.equal((await adapter.probeModelEndpoints('anthropic/claude-sonnet-4', 'key_or'))[1].quantization, 'fp8');
  assert.equal((await adapter.syncKeyBalance('key_or')).limitRemainingUsd, 42.5);

  const res = await adapter.chat(
    { modelId: 'openrouter/auto', fallbackModels: ['anthropic/claude-sonnet-4'], role: 'coder', messages: [{ role: 'user', content: 'Patch' }] },
    'key_or',
  );
  const sent = calls.find((c) => c.url.endsWith('/chat/completions'))?.body as { provider?: unknown };
  assert.equal(sent.provider, undefined);
  assert.equal(res.usage.requestedModelId, 'openrouter/auto');
  assert.equal(res.usage.resolvedModelId, 'anthropic/claude-sonnet-4');
  assert.equal(res.usage.wasProviderSwapped, true);
  assert.equal(res.usage.upstreamProviderName, 'AWS Bedrock');
  assert.equal(res.usage.exactCostUsd, 0.0042);
});

test('UnifiedLocalAdapter: Ollama tags/show/ps VRAM spill, unload & LM Studio discovery', async () => {
  const { fetchFn, calls } = createLocalRuntimeMockFetch();
  const ollama = new UnifiedLocalAdapter({ runtime: 'ollama', fetchFn });
  const ollamaModels = await ollama.discoverModels();
  assert.equal(ollamaModels[0].supportsTools, true);
  assert.equal(ollamaModels[0].supportsThinking, true);
  assert.equal(ollamaModels[0].contextWindow, 32768);
  const vram = await ollama.getLiveVramStatus();
  assert.equal(vram[0].gpuResidencyRatio, 0.5);
  await ollama.unloadModel('qwen2.5-coder:32b');
  assert.equal((calls.at(-1)?.body as { keep_alive: number }).keep_alive, 0);

  const all = await UnifiedLocalAdapter.discoverAllRuntimes(fetchFn);
  assert.equal(all.length, 2);
  assert.equal(all.some((m) => m.provider === 'lm-studio' && m.isLoadedInVram), true);
});

test('SmartRouter: automatic 429 failover to local runtime with QuotaChecker & DLP scrubbing', async () => {
  const { fetchFn: gemFetch } = createMockFetch(() => jsonResponse({ error: 'rate limit' }, 429));
  const { fetchFn: ollamaFetch, calls: ollamaCalls } = createMockFetch(() =>
    jsonResponse({ model: 'qwen2.5-coder:14b', message: { content: 'Local ok' }, prompt_eval_count: 10, eval_count: 5 }),
  );
  const router = new SmartRouter({
    adapters: {
      gemini: new GeminiAdapter({ resolveSecret, fetchFn: gemFetch }),
      ollama: new UnifiedLocalAdapter({ runtime: 'ollama', fetchFn: ollamaFetch }),
    },
    roleRoutes: {
      coder: [
        { provider: 'gemini', modelId: 'gemini-2.5-pro', apiKeyId: 'key_blocked' },
        { provider: 'gemini', modelId: 'gemini-2.5-flash', apiKeyId: 'key_429' },
        { provider: 'ollama', modelId: 'qwen2.5-coder:14b', apiKeyId: null },
      ],
    },
    quotaChecker: (apiKeyId) => ({
      apiKeyId,
      allowed: apiKeyId !== 'key_blocked',
      softAlertTriggered: false,
      hardLimitReached: apiKeyId === 'key_blocked',
      maxUtilizationPct: apiKeyId === 'key_blocked' ? 1 : 0.2,
      reason: apiKeyId === 'key_blocked' ? 'Daily cap reached' : undefined,
    }),
    dlpScrubber: (text) => ({
      sanitizedText: text.replace(/sk-secret/g, '[REDACTED_MATRIX_SECRET]'),
      redactedCount: 1,
      matchedCategories: ['test'],
    }),
  });

  const result = await router.routeChat({ role: 'coder', messages: [{ role: 'user', content: 'Use sk-secret' }] });
  assert.equal(result.routeTaken.provider, 'ollama');
  assert.equal(result.failoverEvents.length, 2);
  assert.match(result.failoverEvents[0].reason, /QUOTA_EXHAUSTED/);
  assert.equal(result.failoverEvents[1].statusCode, 429);
  assert.equal(result.response.usage.exactCostUsd, 0);
  const sentMsg = (ollamaCalls[0].body as { messages: Array<{ content: string }> }).messages[0].content;
  assert.equal(sentMsg, 'Use [REDACTED_MATRIX_SECRET]');
});

test('OpenRouterAdapter: forwards explicit openRouterProviderPrefs only', async () => {
  const { fetchFn, calls } = createOpenRouterMockFetch();
  const adapter = new OpenRouterAdapter({ resolveSecret, fetchFn });
  await adapter.chat(
    {
      modelId: 'anthropic/claude-sonnet-4',
      role: 'coder',
      openRouterProviderPrefs: { order: ['Anthropic'], allowFallbacks: false, zdr: true, quantizations: ['fp8'] },
      messages: [{ role: 'user', content: 'Hi' }],
    },
    'key_or',
  );
  const sent = calls.find((c) => c.url.endsWith('/chat/completions'))?.body as { provider?: Record<string, unknown> };
  assert.deepEqual(sent.provider, { order: ['Anthropic'], allow_fallbacks: false, zdr: true, data_collection: 'deny', quantizations: ['fp8'] });
});
