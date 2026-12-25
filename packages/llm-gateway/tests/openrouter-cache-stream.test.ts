/**
 * @fileoverview Unit test verifying `streamOpenAICompatChat` parses OpenRouter
 * `prompt_tokens_details.cache_write_tokens` and `usage.cache_discount`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { streamOpenAICompatChat } from '../src/adapters/cloud-streams.ts';

describe('streamOpenAICompatChat OpenRouter cache fields', () => {
  it('parses cache_write_tokens and cache_discount from streaming usage chunk', async () => {
    const sse = [
      'data: {"id":"gen-or-1","model":"anthropic/claude-opus-5.6","choices":[{"delta":{"content":"ok"},"index":0}]}',
      'data: {"id":"gen-or-1","model":"anthropic/claude-opus-5.6","choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":50,"total_tokens":1050,"cost":0.012,"cache_discount":0.0045,"prompt_tokens_details":{"cached_tokens":600,"cache_write_tokens":200}}}',
      'data: [DONE]',
    ].join('\n\n') + '\n\n';

    const fetchFn = (async () => new Response(sse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })) as unknown as typeof fetch;

    let usage: Record<string, unknown> | undefined;
    for await (const chunk of streamOpenAICompatChat({
      provider: 'openrouter',
      upstreamName: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      headers: {},
      fetchFn,
      request: { provider: 'openrouter', modelId: 'anthropic/claude-opus-5.6', role: 'coder', messages: [{ role: 'user', content: 'hi' }] },
      payload: { model: 'anthropic/claude-opus-5.6', messages: [{ role: 'user', content: 'hi' }], stream: true },
    })) {
      if (chunk.type === 'usage') usage = chunk.usage as unknown as Record<string, unknown>;
    }

    assert.ok(usage);
    assert.equal(usage.providerGenerationId, 'gen-or-1');
    assert.equal(usage.inputTokens, 200);
    assert.equal(usage.cachedReadTokens, 600);
    assert.equal(usage.cachedWriteTokens, 200);
    assert.equal(usage.outputTokens, 50);
    assert.equal(usage.exactCostUsd, 0.012);
    assert.equal(usage.cacheDiscountUsd, 0.0045);
  });
});
