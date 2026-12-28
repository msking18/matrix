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
import { buildOpenRouterPayload } from '../src/adapters/openrouter-mappers.ts';
import { streamAnthropicChat } from '../src/adapters/cloud-streams.ts';
import { DEFAULT_LOCAL_ENDPOINTS, probeLlamaCppModels } from '../src/adapters/local-runtime-probes.ts';
import { UnifiedLocalAdapter } from '../src/adapters/local-runtime.adapter.ts';
import { CLOUD_OPENAI_COMPAT_PRESETS, OpenAICompatAdapter } from '../src/adapters/openai-compat.adapter.ts';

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

    // Gemini 3/4/helium vs 2.5
    const gem3: Record<string, unknown> = {};
    applyGeminiThinking(gem3, 'gemini-3-pro', { ...baseReq, modelId: 'gemini-3-pro', thinkingLevel: 'xhigh' });
    assert.deepEqual(gem3.thinkingConfig, { thinkingLevel: 'high', includeThoughts: true });

    const gemHelium: Record<string, unknown> = {};
    applyGeminiThinking(gemHelium, 'gemini-helium', { ...baseReq, modelId: 'gemini-helium', thinkingLevel: 'medium' });
    assert.deepEqual(gemHelium.thinkingConfig, { thinkingLevel: 'medium', includeThoughts: true });

    const gemHeliumOff: Record<string, unknown> = {};
    applyGeminiThinking(gemHeliumOff, 'gemini-helium', { ...baseReq, modelId: 'gemini-helium', thinkingLevel: 'off' });
    assert.deepEqual(gemHeliumOff.thinkingConfig, { thinkingLevel: 'minimal', includeThoughts: false });

    const gemHeliumXHigh: Record<string, unknown> = {};
    applyGeminiThinking(gemHeliumXHigh, 'gemini-helium', { ...baseReq, modelId: 'gemini-helium', thinkingLevel: 'xhigh' });
    assert.deepEqual(gemHeliumXHigh.thinkingConfig, { thinkingLevel: 'xhigh', includeThoughts: true });

    const gemHeliumMax: Record<string, unknown> = {};
    applyGeminiThinking(gemHeliumMax, 'gemini-helium', { ...baseReq, modelId: 'gemini-helium', thinkingLevel: 'max' });
    assert.deepEqual(gemHeliumMax.thinkingConfig, { thinkingLevel: 'xhigh', includeThoughts: true });

    const gem25: Record<string, unknown> = {};
    applyGeminiThinking(gem25, 'gemini-2.5-pro', { ...baseReq, modelId: 'gemini-2.5-pro', thinkingLevel: 'max' });
    assert.deepEqual(gem25.thinkingConfig, { thinkingBudget: 32768, includeThoughts: true });

    // OpenRouter (direct forwarding for xhigh/max) & Ollama
    const orXHigh: Record<string, unknown> = {};
    applyOpenRouterThinking(orXHigh, { ...baseReq, modelId: 'anthropic/claude-sonnet-5-5', thinkingLevel: 'xhigh' });
    assert.deepEqual(orXHigh.reasoning, { effort: 'xhigh' });
    const orDsXHigh: Record<string, unknown> = {};
    applyOpenRouterThinking(orDsXHigh, { ...baseReq, modelId: 'deepseek/deepseek-v4.1-flash-1214', thinkingLevel: 'xhigh' });
    assert.deepEqual(orDsXHigh.reasoning, { effort: 'xhigh' });
    const orMax: Record<string, unknown> = {};
    applyOpenRouterThinking(orMax, { ...baseReq, modelId: 'openai/gpt-6.3-astra', thinkingLevel: 'max' });
    assert.deepEqual(orMax.reasoning, { effort: 'max' });

    // Mistral 5 forwards max effort
    const mistralMax: Record<string, unknown> = {};
    applyOpenAIThinking(mistralMax, { ...baseReq, modelId: 'mistral-5-flash', thinkingLevel: 'max' });
    assert.equal(mistralMax.reasoning_effort, 'max');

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
    assert.deepEqual(anthOn.tools?.[1], { type: 'web_search_20260318', name: 'web_search' });

    const withWebTools = {
      ...reqBase,
      tools: [
        ...reqBase.tools,
        { name: 'web_search', description: 'client search', parametersSchema: { type: 'object', properties: {} } },
        { name: 'web_browse', description: 'browse', parametersSchema: { type: 'object', properties: {} } },
      ],
    };
    const anthOffWeb = buildAnthropicPayload({ ...withWebTools, modelId: 'claude-sonnet-5-5' }) as { tools?: Array<{ type?: string; name?: string }> };
    assert.deepEqual(anthOffWeb.tools?.map((t) => t.name), ['read_file', 'web_search', 'web_browse']);
    assert.equal(anthOffWeb.tools?.[1]?.type, undefined);

    const anthOnWeb = buildAnthropicPayload({ ...withWebTools, modelId: 'claude-sonnet-5-5', nativeWebSearch: true }) as { tools?: Array<{ type?: string; name?: string }> };
    assert.deepEqual(anthOnWeb.tools?.map((t) => t.name), ['read_file', 'web_browse', 'web_search']);
    assert.deepEqual(anthOnWeb.tools?.[2], { type: 'web_search_20260318', name: 'web_search' });

    const gemOffWeb = buildGeminiPayload(withWebTools) as { tools?: Array<{ functionDeclarations?: Array<{ name: string }> }> };
    assert.deepEqual(gemOffWeb.tools?.[0]?.functionDeclarations?.map((d) => d.name), ['read_file', 'web_search', 'web_browse']);

    const gemOnWeb = buildGeminiPayload({ ...withWebTools, nativeWebSearch: true }) as { tools?: Array<{ functionDeclarations?: Array<{ name: string }>; googleSearch?: object }> };
    assert.deepEqual(gemOnWeb.tools?.[0]?.functionDeclarations?.map((d) => d.name), ['read_file', 'web_browse']);
    assert.deepEqual(gemOnWeb.tools?.[1], { googleSearch: {} });

    const orPaidOn = buildOpenRouterPayload({ ...withWebTools, modelId: 'openai/gpt-6.3-astra', nativeWebSearch: true }) as { tools?: Array<{ type?: string; function?: { name: string } }> };
    assert.deepEqual(orPaidOn.tools?.map((t) => t.function?.name ?? t.type), ['read_file', 'web_browse', 'openrouter:web_search']);

    const orFreeColon = buildOpenRouterPayload({ ...withWebTools, modelId: 'deepseek/deepseek-r1:free', nativeWebSearch: true }) as { tools?: Array<{ type?: string; function?: { name: string } }> };
    assert.deepEqual(orFreeColon.tools?.map((t) => t.function?.name ?? t.type), ['read_file', 'web_search', 'web_browse']);

    const orFreeRouter = buildOpenRouterPayload({ ...withWebTools, modelId: 'openrouter/free', nativeWebSearch: true }) as { tools?: Array<{ type?: string; function?: { name: string } }> };
    assert.deepEqual(orFreeRouter.tools?.map((t) => t.function?.name ?? t.type), ['read_file', 'web_search', 'web_browse']);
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
    assert.equal(models[0]?.supportsThinking, true);
    assert.ok(seen.some((u) => u.startsWith('http://127.0.0.1:9931')));
    assert.ok(seen.some((u) => u.startsWith('http://127.0.0.1:8080')));
  });

  it('matches updated Mistral, DeepSeek, xAI, Cerebras heuristics and llama-cpp unloadModel', async () => {
    assert.equal(CLOUD_OPENAI_COMPAT_PRESETS.mistral.supportsReasoningEffort, true);
    assert.ok(CLOUD_OPENAI_COMPAT_PRESETS.mistral.thinkingRe.test('mistral-5-flash'));
    assert.ok(CLOUD_OPENAI_COMPAT_PRESETS.mistral.thinkingRe.test('glm-5.4'));
    assert.ok(CLOUD_OPENAI_COMPAT_PRESETS.mistral.visionRe.test('mistral-5-nano'));
    assert.ok(CLOUD_OPENAI_COMPAT_PRESETS.deepseek.visionRe.test('deepseek-v4.1-flash-1214'));
    assert.ok(CLOUD_OPENAI_COMPAT_PRESETS.deepseek.visionRe.test('deepseek-flash'));
    assert.ok(CLOUD_OPENAI_COMPAT_PRESETS.xai.nonChatRe.test('grok-voice-3.0'));
    assert.ok(CLOUD_OPENAI_COMPAT_PRESETS.xai.nonChatRe.test('grok-voice-transcribe-2.0'));
    assert.ok(CLOUD_OPENAI_COMPAT_PRESETS.cerebras.thinkingRe.test('inkling-2-small'));

    const xai = new OpenAICompatAdapter({
      provider: 'xai',
      resolveSecret: () => 'sk-xai',
      fetchFn: async () => new Response(JSON.stringify({
        data: [{ id: 'grok-4.7' }, { id: 'grok-voice-3.0' }],
      }), { status: 200 }),
    });
    const xaiModels = await xai.discoverModels('k1');
    assert.equal(xaiModels.length, 1);
    assert.equal(xaiModels[0]?.modelId, 'grok-4.7');
    assert.equal(xaiModels[0]?.contextWindow, 500000);

    let unloadUrl = '';
    let unloadBody = '';
    const llama = new UnifiedLocalAdapter({
      runtime: 'llama-cpp',
      fetchFn: async (input, init) => {
        unloadUrl = String(input);
        unloadBody = String(init?.body ?? '');
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    await llama.unloadModel('qwen4-coder');
    assert.equal(unloadUrl, 'http://127.0.0.1:9931/models/unload?wait=1');
    assert.deepEqual(JSON.parse(unloadBody), { model: 'qwen4-coder' });
  });

  it('inserts paragraph break and thought marker on Anthropic server_tool_use blocks', async () => {
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":10,"output_tokens":0}}}',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Checking sources."}}',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"server_tool_use","id":"srv_1","name":"web_search"}}',
      'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"web_search_tool_result","content":[]}}',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":3,"delta":{"type":"text_delta","text":"## Update"}}',
      'event: message_stop\ndata: {"type":"message_stop"}',
    ].join('\n\n') + '\n\n';

    const chunks = [];
    for await (const ch of streamAnthropicChat({
      baseUrl: 'https://api.anthropic.com/v1',
      anthropicVersion: '2023-06-01',
      fetchFn: async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      resolveSecret: async () => 'sk-ant-test',
      request: { modelId: 'claude-sonnet-5-5', role: 'coder', messages: [{ role: 'user', content: 'news' }] },
      payload: { model: 'claude-sonnet-5-5', max_tokens: 1024, messages: [] },
      apiKeyId: 'k1',
    })) {
      chunks.push(ch);
    }

    const texts = chunks.filter((c) => c.type === 'text').map((c) => c.text).join('');
    const thoughts = chunks.filter((c) => c.type === 'thought').map((c) => c.text).join('');
    const toolCalls = chunks.filter((c) => c.type === 'tool_call');
    assert.equal(texts, 'Checking sources.\n\n## Update');
    assert.ok(thoughts.includes('[Native web_search]'));
    assert.equal(toolCalls.length, 0);
  });
});
