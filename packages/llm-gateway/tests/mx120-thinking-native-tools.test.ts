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

describe('MX-120: Provider-specific thinking levels (max) & native web search', () => {
  it('maps max and clamped off levels accurately across all provider thinking mappers', () => {
    const baseReq = { role: 'coder' as const, messages: [{ role: 'user' as const, content: 'hi' }] };

    // Anthropic adaptive (5.x) vs legacy (3.7)
    const anthAdaptive: Record<string, unknown> = { max_tokens: 4096 };
    applyAnthropicThinking(anthAdaptive, { ...baseReq, modelId: 'claude-sonnet-5-5', thinkingLevel: 'max' });
    assert.deepEqual(anthAdaptive.output_config, { effort: 'max' });
    assert.equal((anthAdaptive.thinking as { display?: string })?.display, 'summarized');

    const anthLegacy: Record<string, unknown> = { max_tokens: 4096 };
    applyAnthropicThinking(anthLegacy, { ...baseReq, modelId: 'claude-3-7-sonnet', thinkingLevel: 'max' });
    assert.deepEqual(anthLegacy.thinking, { type: 'enabled', budget_tokens: 32768 });

    // OpenAI: max -> high; o3 off -> low clamp
    const o3Max: Record<string, unknown> = {};
    applyOpenAIThinking(o3Max, { ...baseReq, modelId: 'o3', thinkingLevel: 'max' });
    assert.equal(o3Max.reasoning_effort, 'high');

    const o3Off: Record<string, unknown> = { temperature: 0.2 };
    applyOpenAIThinking(o3Off, { ...baseReq, modelId: 'o3', thinkingLevel: 'off' });
    assert.equal(o3Off.reasoning_effort, undefined);
    assert.equal(o3Off.temperature, undefined);

    // Gemini 3/4 vs 2.5
    const gem3: Record<string, unknown> = {};
    applyGeminiThinking(gem3, 'gemini-3-pro', { ...baseReq, modelId: 'gemini-3-pro', thinkingLevel: 'max' });
    assert.deepEqual(gem3.thinkingConfig, { thinkingLevel: 'high', includeThoughts: true });

    const gem25: Record<string, unknown> = {};
    applyGeminiThinking(gem25, 'gemini-2.5-pro', { ...baseReq, modelId: 'gemini-2.5-pro', thinkingLevel: 'max' });
    assert.deepEqual(gem25.thinkingConfig, { thinkingBudget: 32768, includeThoughts: true });

    // OpenRouter & Ollama
    const orMax: Record<string, unknown> = {};
    applyOpenRouterThinking(orMax, { ...baseReq, modelId: 'anthropic/claude-sonnet-5-5', thinkingLevel: 'max' });
    assert.deepEqual(orMax.reasoning, { effort: 'high' });

    const olMax: Record<string, unknown> = {};
    applyLocalThinking(olMax, 'ollama', 'gpt-oss:20b', { ...baseReq, modelId: 'gpt-oss:20b', thinkingLevel: 'max' });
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
});
