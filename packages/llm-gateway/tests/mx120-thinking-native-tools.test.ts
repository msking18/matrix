import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyAnthropicThinking,
  applyGeminiThinking,
  applyLocalThinking,
  applyOpenAIThinking,
  applyOpenRouterThinking,
} from '../src/adapters/thinking-mapper.ts';
import { buildGeminiPayload } from '../src/adapters/gemini-payload.helper.ts';
import { buildAnthropicPayload } from '../src/adapters/anthropic-payload.helper.ts';
import { DEFAULT_LOCAL_ENDPOINTS, probeLlamaCppModels } from '../src/adapters/local-runtime-probes.ts';

describe('MX-120: Provider-specific thinking levels (max) & native web search', () => {
  it('maps max and clamped off levels accurately across all provider thinking mappers', () => {
    const baseReq = { role: 'coder' as const, messages: [{ role: 'user' as const, content: 'hi' }] };

    // Anthropic adaptive (5.x / 4.6+ / fable / mythos) vs legacy (3.7)
    const anthAdaptive: Record<string, unknown> = { max_tokens: 4096 };
    applyAnthropicThinking(anthAdaptive, { ...baseReq, modelId: 'claude-sonnet-5-5', thinkingLevel: 'max' });
    assert.deepEqual(anthAdaptive.output_config, { effort: 'max' });
    assert.equal(anthAdaptive.max_tokens, 65536);
    assert.equal((anthAdaptive.thinking as { display?: string })?.display, 'summarized');

    const anthXHigh: Record<string, unknown> = { max_tokens: 16384 };
    applyAnthropicThinking(anthXHigh, { ...baseReq, modelId: 'claude-opus-4-7', thinkingLevel: 'xhigh' });
    assert.deepEqual(anthXHigh.output_config, { effort: 'xhigh' });
    assert.equal(anthXHigh.max_tokens, 32768);

    const anthFableXHigh: Record<string, unknown> = { max_tokens: 16384 };
    applyAnthropicThinking(anthFableXHigh, { ...baseReq, modelId: 'claude-fable-5-2', thinkingLevel: 'xhigh' });
    assert.deepEqual(anthFableXHigh.output_config, { effort: 'xhigh' });
    assert.equal(anthFableXHigh.max_tokens, 32768);

    const anthOpus46Clamped: Record<string, unknown> = { max_tokens: 16384 };
    applyAnthropicThinking(anthOpus46Clamped, { ...baseReq, modelId: 'claude-opus-4-6', thinkingLevel: 'xhigh' });
    assert.deepEqual(anthOpus46Clamped.output_config, { effort: 'high' });
    assert.equal(anthOpus46Clamped.max_tokens, 16384);

    const anthMythosPreview: Record<string, unknown> = { max_tokens: 16384 };
    applyAnthropicThinking(anthMythosPreview, { ...baseReq, modelId: 'claude-mythos-preview', thinkingLevel: 'xhigh' });
    assert.deepEqual(anthMythosPreview.output_config, { effort: 'high' });
    assert.equal((anthMythosPreview.thinking as { type?: string })?.type, 'adaptive');

    const anthLegacy: Record<string, unknown> = { max_tokens: 4096 };
    applyAnthropicThinking(anthLegacy, { ...baseReq, modelId: 'claude-3-7-sonnet', thinkingLevel: 'max' });
    assert.deepEqual(anthLegacy.thinking, { type: 'enabled', budget_tokens: 32768 });

    // OpenAI: xhigh/max -> high; o3 off -> low clamp
    const o3Max: Record<string, unknown> = {};
    applyOpenAIThinking(o3Max, { ...baseReq, modelId: 'o3', thinkingLevel: 'max' });
    assert.equal(o3Max.reasoning_effort, 'high');

    const o3XHigh: Record<string, unknown> = {};
    applyOpenAIThinking(o3XHigh, { ...baseReq, modelId: 'o3', thinkingLevel: 'xhigh' });
    assert.equal(o3XHigh.reasoning_effort, 'high');

    const o3Off: Record<string, unknown> = { temperature: 0.2 };
    applyOpenAIThinking(o3Off, { ...baseReq, modelId: 'o3', thinkingLevel: 'off' });
    assert.equal(o3Off.reasoning_effort, undefined);
    assert.equal(o3Off.temperature, undefined);

    const astraXHigh: Record<string, unknown> = { temperature: 0.4 };
    applyOpenAIThinking(astraXHigh, { ...baseReq, modelId: 'gpt-6.3-astra', thinkingLevel: 'xhigh' });
    assert.equal(astraXHigh.reasoning_effort, 'xhigh');
    assert.equal(astraXHigh.temperature, undefined);

    const astraMax: Record<string, unknown> = { temperature: 0.4 };
    applyOpenAIThinking(astraMax, { ...baseReq, modelId: 'gpt-6.3-astra', thinkingLevel: 'max' });
    assert.equal(astraMax.reasoning_effort, 'max');
    assert.equal(astraMax.temperature, undefined);

    const astraOff: Record<string, unknown> = { temperature: 0.4 };
    applyOpenAIThinking(astraOff, { ...baseReq, modelId: 'gpt-6.3-astra', thinkingLevel: 'off' });
    assert.equal(astraOff.reasoning_effort, undefined);
    assert.equal(astraOff.temperature, undefined);

    // Gemini 3/4 vs 2.5
    const gem3: Record<string, unknown> = {};
    applyGeminiThinking(gem3, 'gemini-3-pro', { ...baseReq, modelId: 'gemini-3-pro', thinkingLevel: 'xhigh' });
    assert.deepEqual(gem3.thinkingConfig, { thinkingLevel: 'high', includeThoughts: true });

    const gem25: Record<string, unknown> = {};
    applyGeminiThinking(gem25, 'gemini-2.5-pro', { ...baseReq, modelId: 'gemini-2.5-pro', thinkingLevel: 'max' });
    assert.deepEqual(gem25.thinkingConfig, { thinkingBudget: 32768, includeThoughts: true });

    // OpenRouter & Ollama
    const orMax: Record<string, unknown> = {};
    applyOpenRouterThinking(orMax, { ...baseReq, modelId: 'anthropic/claude-sonnet-5-5', thinkingLevel: 'xhigh' });
    assert.deepEqual(orMax.reasoning, { effort: 'xhigh' });
    const orClamp: Record<string, unknown> = {};
    applyOpenRouterThinking(orClamp, { ...baseReq, modelId: 'deepseek/deepseek-v4.1-flash-1214', thinkingLevel: 'xhigh' });
    assert.deepEqual(orClamp.reasoning, { effort: 'high' });

    const olMax: Record<string, unknown> = {};
    applyLocalThinking(olMax, 'ollama', 'gpt-oss:20b', { ...baseReq, modelId: 'gpt-oss:20b', thinkingLevel: 'xhigh' });
    assert.equal(olMax.think, 'high');
  });

  it('appends provider-native web search tools only when nativeWebSearch is enabled', () => {
    const reqBase = {
      modelId: 'gemini-2.5-pro',
      role: 'coder' as const,
      messages: [{ role: 'user' as const, content: 'latest docs' }],
      tools: [{ name: 'read_file', description: 'read', parametersSchema: { type: 'object', properties: {} } }],
    };

    const gemOff = buildGeminiPayload(reqBase) as { tools?: unknown[] };
    assert.equal(gemOff.tools?.length, 1);

    const gemOn = buildGeminiPayload({ ...reqBase, nativeWebSearch: true }) as { tools?: unknown[] };
    assert.equal(gemOn.tools?.length, 2);
    assert.deepEqual(gemOn.tools?.[1], { googleSearch: {} });

    const anthOff = buildAnthropicPayload({ ...reqBase, modelId: 'claude-sonnet-5-5' }) as { tools?: Array<{ name?: string }> };
    assert.equal(anthOff.tools?.length, 1);

    const anthOn = buildAnthropicPayload({ ...reqBase, modelId: 'claude-sonnet-5-5', nativeWebSearch: true }) as { tools?: Array<{ type?: string; name?: string }> };
    assert.equal(anthOn.tools?.length, 2);
    assert.deepEqual(anthOn.tools?.[1], { type: 'web_search_20250305', name: 'web_search' });
  });

  it('probes llama.cpp on default 9931 and falls back to legacy 8080 when 9931 is unreachable', async () => {
    assert.equal(DEFAULT_LOCAL_ENDPOINTS['llama-cpp'], 'http://127.0.0.1:9931');
    const seen: string[] = [];
    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.startsWith('http://127.0.0.1:9931')) throw new Error('ECONNREFUSED');
      if (url.endsWith('/v1/models')) return new Response(JSON.stringify({ data: [{ id: 'qwen4-coder' }] }), { status: 200 });
      if (url.endsWith('/props')) return new Response(JSON.stringify({ default_generation_settings: { n_ctx: 16384 } }), { status: 200 });
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;

    const models = await probeLlamaCppModels(mockFetch, DEFAULT_LOCAL_ENDPOINTS['llama-cpp']);
    assert.equal(models.length, 1);
    assert.equal(models[0]?.modelId, 'qwen4-coder');
    assert.equal(models[0]?.contextWindow, 16384);
    assert.ok(seen.some((u) => u.startsWith('http://127.0.0.1:9931')));
    assert.ok(seen.some((u) => u.startsWith('http://127.0.0.1:8080')));
  });
});
