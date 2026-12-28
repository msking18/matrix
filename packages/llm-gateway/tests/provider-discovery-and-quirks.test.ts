/**
 * @fileoverview MX-141 Phase 1 contract tests for non-chat/media-gen discovery filtering,
 * OpenRouter vision-input detection & `reasoning_details` round-trips, and Mistral normalization.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  GeminiAdapter,
  OpenAIAdapter,
  OpenAICompatAdapter,
  OpenRouterAdapter,
  normalizeMistralMessages,
  type FetchLike,
} from '../src/index.ts';
import { buildOpenRouterPayload, isOpenRouterChatModel } from '../src/adapters/openrouter-mappers.ts';

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sseRes(events: unknown[]): Response {
  const payload = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(payload, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

const keyResolver = async () => 'test-secret-key';

describe('MX-141 Phase 1: OpenRouter discovery, vision detection & reasoning_details', () => {
  const sampleModels = [
    { id: 'klingai/kling-v2', name: 'Kling v2 Video', architecture: { modality: 'text->video', input_modalities: ['text'], output_modalities: ['video'] } },
    { id: 'black-forest-labs/flux-pro', name: 'FLUX Pro', architecture: { modality: 'text->image', input_modalities: ['text'], output_modalities: ['image'] } },
    { id: 'openai/whisper-large-v3', name: 'Whisper Large', architecture: { modality: 'audio->text', input_modalities: ['audio'], output_modalities: ['text'] } },
    { id: 'openai/text-embedding-3-large', name: 'Embedding 3 Large', architecture: { modality: 'text->embeddings' } },
    { id: 'acme/legacy-image-gen', name: 'Legacy Image Gen', architecture: { modality: 'text->image' } },
    { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4', context_length: 200000, supported_parameters: ['tools', 'reasoning'], architecture: { modality: 'text+image->text' }, pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '0.0000003' } },
    { id: 'mistralai/mistral-5-flash', name: 'Mistral 5 Flash', context_length: 1000000, supported_parameters: ['tools', 'reasoning'], architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, pricing: { prompt: '0.000001', completion: '0.000003' } },
    { id: 'google/gemini-helium', name: 'Gemini Helium', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
    { id: 'google/gemini-helium:batch', name: 'Gemini Helium (batch)', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
    { id: 'google/gemini-nano-banana-2.1', name: 'Nano Banana 2.1', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text', 'image'] } },
    { id: 'google/gemini-nano-banana-3', name: 'Nano Banana 3', architecture: { modality: 'text+image->text+image' } },
    { id: 'google/gemini-omni-1.1-flash', name: 'Gemini Omni 1.1 Flash', architecture: { input_modalities: ['text', 'audio'], output_modalities: ['text', 'audio'] } },
    { id: 'acme/doc-ocr-v1', name: 'Doc OCR v1', architecture: { input_modalities: ['image'], output_modalities: ['text'] } },
  ];

  it('filters non-chat/media-gen models by default and keeps chat+vision models', async () => {
    const fetchFn: FetchLike = async () => jsonRes({ data: sampleModels });
    const adapter = new OpenRouterAdapter({ resolveSecret: keyResolver, fetchFn });

    const filtered = await adapter.discoverModels('k-or');
    assert.deepEqual(
      filtered.map((m) => m.modelId),
      ['anthropic/claude-sonnet-4', 'mistralai/mistral-5-flash', 'google/gemini-helium'],
    );
    assert.equal(filtered[0].supportsVision, true);
    assert.equal(filtered[1].supportsVision, true);

    const all = await adapter.discoverModels('k-or', { includeNonChat: true });
    assert.equal(all.length, sampleModels.length);
    const flux = all.find((m) => m.modelId === 'black-forest-labs/flux-pro');
    const legacyImg = all.find((m) => m.modelId === 'acme/legacy-image-gen');
    assert.equal(flux?.supportsVision, false);
    assert.equal(legacyImg?.supportsVision, false);
    assert.equal(isOpenRouterChatModel(sampleModels[0]), false);
    assert.equal(isOpenRouterChatModel(sampleModels[6]), true);
  });

  it('captures reasoning_details in chat(), chatStream(), and replays them in buildOpenRouterPayload()', async () => {
    const detail = { type: 'reasoning.text', text: 'step 1', signature: 'sig_abc' };
    const fetchFn: FetchLike = async (url) => {
      const u = String(url);
      if (u.includes('/generation?')) return jsonRes({ data: { id: 'gen-1', model: 'anthropic/claude-sonnet-4', provider_name: 'Anthropic' } });
      return jsonRes({
        id: 'gen-1',
        model: 'anthropic/claude-sonnet-4',
        choices: [{ message: { content: 'Done.', reasoning: 'step 1', reasoning_details: [detail] } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    };
    const adapter = new OpenRouterAdapter({ resolveSecret: keyResolver, fetchFn });
    const res = await adapter.chat(
      { modelId: 'anthropic/claude-sonnet-4', role: 'coder', messages: [{ role: 'user', content: 'hi' }] },
      'k-or',
    );
    assert.deepEqual(res.reasoningDetails, [detail]);

    const streamAdapter = new OpenRouterAdapter({
      resolveSecret: keyResolver,
      fetchFn: async () => sseRes([
        { choices: [{ delta: { reasoning: 'thinking', reasoning_details: [detail] } }] },
        { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
      ]),
    });
    const collectedDetails: unknown[] = [];
    for await (const ch of streamAdapter.chatStream(
      { modelId: 'anthropic/claude-sonnet-4', role: 'coder', messages: [{ role: 'user', content: 'hi' }] },
      'k-or',
    )) {
      if (ch.type === 'thought' && ch.reasoningDetails) collectedDetails.push(...ch.reasoningDetails);
    }
    assert.deepEqual(collectedDetails, [detail]);

    const payload = buildOpenRouterPayload({
      modelId: 'anthropic/claude-sonnet-4',
      role: 'coder',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'a', reasoningDetails: [detail] },
        { role: 'user', content: 'follow-up' },
      ],
    });
    const wire = payload.messages as Array<Record<string, unknown>>;
    assert.deepEqual(wire[1].reasoning_details, [detail]);
  });
});

describe('MX-141 Phase 1: Gemini, OpenAI, and OpenAI-compat non-chat filtering', () => {
  it('filters Gemini non-chat models while allowing generateContent chat models', async () => {
    const fetchFn: FetchLike = async () => jsonRes({
      models: [
        { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent', 'createCachedContent'] },
        { name: 'models/gemini-2.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3-flash-preview', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-helium', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-2.5-flash-image', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3-pro-image', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3-pro-image-preview', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3.1-flash-image', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/imagen-3.0-generate-002', supportedGenerationMethods: ['predict'] },
        { name: 'models/veo-2.0-generate-001', supportedGenerationMethods: ['predictLongRunning'] },
        { name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-2.5-pro-preview-tts', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-transcribe-1', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
        { name: 'models/gemini-embedding-exp', supportedGenerationMethods: ['embedContent'] },
      ],
    });
    const adapter = new GeminiAdapter({ resolveSecret: keyResolver, fetchFn });
    const filtered = await adapter.discoverModels('k-gem');
    assert.deepEqual(
      filtered.map((m) => m.modelId),
      ['gemini-2.5-pro', 'gemini-2.5-flash-lite', 'gemini-3-flash-preview', 'gemini-helium'],
    );
    const all = await adapter.discoverModels('k-gem', { includeNonChat: true });
    assert.equal(all.length, 15);
    assert.equal(all.find((m) => m.modelId === 'gemini-3-pro-image')?.supportsThinking, false);
  });

  it('filters OpenAI non-chat/media/realtime/legacy models', async () => {
    const fetchFn: FetchLike = async () => jsonRes({
      data: [
        { id: 'gpt-6.2-astra' },
        { id: 'gpt-4.1' },
        { id: 'o4-mini' },
        { id: 'gpt-image-1' },
        { id: 'gpt-live-1.2' },
        { id: 'sora-2' },
        { id: 'gpt-4o-realtime-preview' },
        { id: 'gpt-4o-transcribe' },
        { id: 'gpt-4o-audio-preview' },
        { id: 'whisper-1' },
        { id: 'tts-1' },
        { id: 'text-embedding-3-large' },
        { id: 'omni-moderation-latest' },
        { id: 'babbage-002' },
        { id: 'davinci-002' },
        { id: 'computer-use-preview' },
      ],
    });
    const adapter = new OpenAIAdapter({ resolveSecret: keyResolver, fetchFn });
    const filtered = await adapter.discoverModels('k-oai');
    assert.deepEqual(filtered.map((m) => m.modelId), ['gpt-6.2-astra', 'gpt-4.1', 'o4-mini']);
    const all = await adapter.discoverModels('k-oai', { includeNonChat: true });
    assert.equal(all.length, 16);
  });

  it('filters media/voice/ocr/video models across all 6 OpenAI-compat providers', async () => {
    const cases = [
      { provider: 'groq' as const, drop: ['kling-v2', 'sora-2', 'whisper-large-v3', 'flux-pro', 'playai-tts'], keep: 'qwen/qwen3-32b' },
      { provider: 'deepseek' as const, drop: ['deepseek-embed', 'kling-v1', 'veo-2', 'rerank-v1'], keep: 'deepseek-chat' },
      { provider: 'xai' as const, drop: ['grok-voice-3.0', 'grok-voice-transcribe-2.0', 'grok-2-image', 'sora-2'], keep: 'grok-4.7' },
      { provider: 'mistral' as const, drop: ['voxtral-mini', 'mistral-ocr-latest', 'mistral-embed', 'kling-v2', 'flux-dev'], keep: 'mistral-5-flash' },
      { provider: 'together' as const, drop: ['black-forest-labs/FLUX.1-pro', 'klingai/kling-v2', 'BAAI/bge-rerank', 'mistral-ocr'], keep: 'Qwen/Qwen2.5-Coder-32B-Instruct' },
      { provider: 'cerebras' as const, drop: ['whisper-turbo', 'veo-2', 'sora-1', 'realtime-audio'], keep: 'qwen-3-32b' },
    ];
    for (const c of cases) {
      const fetchFn: FetchLike = async () => jsonRes({
        data: [...c.drop.map((id) => ({ id })), { id: c.keep }],
      });
      const adapter = new OpenAICompatAdapter({ provider: c.provider, resolveSecret: keyResolver, fetchFn });
      const models = await adapter.discoverModels(`k-${c.provider}`);
      assert.deepEqual(models.map((m) => m.modelId), [c.keep], `Failed filter for ${c.provider}`);
    }

    const cerebrasAdapter = new OpenAICompatAdapter({
      provider: 'cerebras',
      resolveSecret: keyResolver,
      fetchFn: async () => jsonRes({ data: [{ id: 'inkling-2-small' }, { id: 'qwen-3-32b' }] }),
    });
    const cbModels = await cerebrasAdapter.discoverModels('k-cerebras');
    const inkling = cbModels.find((m) => m.modelId === 'inkling-2-small');
    const qwen = cbModels.find((m) => m.modelId === 'qwen-3-32b');
    assert.equal(inkling?.supportsThinking, true);
    assert.equal(inkling?.supportsVision, true);
    assert.equal(inkling?.supportsCaching, true);
    assert.equal(qwen?.supportsVision, false);
    assert.equal(qwen?.supportsCaching, false);
  });
});

describe('MX-141 Phase 1: Mistral message normalization', () => {
  it('sanitizes tool IDs, strips reasoning_content, fills empty tool_call content, and bridges tool->user', () => {
    const normalized = normalizeMistralMessages([
      { role: 'user', content: 'run tool' },
      {
        role: 'assistant',
        content: null,
        reasoning_content: 'private chain of thought',
        tool_calls: [{ id: 'call_very_long_id_12345', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_very_long_id_12345', name: 'read_file', content: 42 },
      { role: 'user', content: 'now summarize' },
    ]);

    assert.equal(normalized.length, 5);
    const assistantCall = normalized[1];
    assert.equal(assistantCall.content, '');
    assert.equal('reasoning_content' in assistantCall, false);
    const callId = ((assistantCall.tool_calls as Array<{ id: string }>)[0]).id;
    assert.match(callId, /^[a-zA-Z0-9]{9}$/);

    const toolMsg = normalized[2];
    assert.equal(toolMsg.tool_call_id, callId);
    assert.equal(toolMsg.content, '42');

    assert.deepEqual(normalized[3], { role: 'assistant', content: 'Understood.' });
    assert.equal(normalized[4].role, 'user');
    assert.equal(normalized[4].content, 'now summarize');
  });

  it('OpenAICompatAdapter(mistral) drops reasoning_content and applies normalization in buildPayload()', () => {
    const adapter = new OpenAICompatAdapter({ provider: 'mistral', resolveSecret: keyResolver });
    const payload = adapter.buildPayload({
      modelId: 'mistral-5-flash',
      role: 'coder',
      messages: [
        { role: 'user', content: 'check' },
        { role: 'assistant', content: '', reasoningContent: 'secret thought', toolCalls: [{ id: 'tc-123-abc', name: 'ping', arguments: {} }] },
        { role: 'tool', toolCallId: 'tc-123-abc', toolName: 'ping', content: 'pong' },
        { role: 'user', content: 'next' },
      ],
    });
    const msgs = payload.messages as Array<Record<string, unknown>>;
    assert.equal(msgs.length, 5);
    assert.equal('reasoning_content' in msgs[1], false);
    assert.equal(msgs[3].role, 'assistant');
    assert.equal(msgs[4].role, 'user');
  });
});
