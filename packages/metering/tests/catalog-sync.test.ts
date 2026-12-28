import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_PRICING_CATALOG,
  getModelPricing,
  parseLiteLLMCatalog,
  parseOpenRouterCatalog,
  setSyncedPricingCatalog,
  syncPricingCatalog,
} from '../src/index.ts';

describe('MX-116: Provider pricing catalog & live sync', () => {
  it('covers latest models across all supported cloud providers in DEFAULT_PRICING_CATALOG', () => {
    for (const id of [
      'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2',
      'claude-haiku-4-5', 'claude-opus-4-6',
      'gpt-5', 'gpt-5-mini', 'gpt-4.1-mini', 'o3',
      'gemini-2.5-flash-lite', 'gemini-4-argon',
      'grok-4', 'grok-4-fast', 'grok-code-fast',
      'deepseek-chat', 'deepseek-reasoner',
      'openai/gpt-oss-20b', 'devstral-medium', 'magistral-medium', 'qwen-3-235b-a22b',
    ]) {
      assert.ok(DEFAULT_PRICING_CATALOG[id], `expected ${id} in DEFAULT_PRICING_CATALOG`);
      assert.ok(DEFAULT_PRICING_CATALOG[id].inputPer1mUsd > 0);
    }
  });

  it('prefers provider::modelId gateway rates and falls back to discoveredPricing for unknown models', () => {
    const custom = {
      'openrouter::anthropic/claude-sonnet-5-5': {
        inputPer1mUsd: 1.5, outputPer1mUsd: 7.5, cachedReadPer1mUsd: 0.08, cachedWritePer1mUsd: 1.5, reasoningPer1mUsd: 7.5,
      },
    };
    const orRate = getModelPricing('openrouter', 'anthropic/claude-sonnet-5-5', custom);
    assert.equal(orRate.inputPer1mUsd, 1.5);
    const directRate = getModelPricing('anthropic', 'claude-sonnet-5-5', custom);
    assert.equal(directRate.inputPer1mUsd, 2.0);

    const discRate = getModelPricing('openrouter', 'brand-new/unlisted-model-v9', undefined, {
      inputCostPer1mUsd: 0.42, outputCostPer1mUsd: 1.26, cachedReadCostPer1mUsd: 0.1,
    });
    assert.equal(discRate.inputPer1mUsd, 0.42);
    assert.equal(discRate.outputPer1mUsd, 1.26);
    assert.equal(discRate.cachedReadPer1mUsd, 0.1);
  });

  it('parses LiteLLM (>200k tiers) & OpenRouter catalogs and caches for 24h with offline fallback', async () => {
    const lite = parseLiteLLMCatalog({
      'anthropic/claude-test-6': {
        mode: 'chat',
        input_cost_per_token: 3e-6,
        output_cost_per_token: 15e-6,
        cache_read_input_token_cost: 0.3e-6,
        input_cost_per_token_above_200k_tokens: 6e-6,
        output_cost_per_token_above_200k_tokens: 22.5e-6,
      },
    });
    assert.equal(lite['claude-test-6']?.inputPer1mUsd, 3);
    assert.equal(lite['claude-test-6']?.contextThresholdTokens, 200_000);
    assert.equal(lite['claude-test-6']?.inputOverThresholdPer1mUsd, 6);

    const or = parseOpenRouterCatalog({
      data: [{ id: 'anthropic/claude-test-6', pricing: { prompt: '0.0000025', completion: '0.000012' } }],
    });
    assert.equal(or['openrouter::anthropic/claude-test-6']?.inputPer1mUsd, 2.5);

    const dir = mkdtempSync(join(tmpdir(), 'mx-cat-'));
    const cachePath = join(dir, 'pricing-cache.json');
    try {
      let calls = 0;
      const mockFetch = (async (url: string) => {
        calls += 1;
        if (String(url).includes('litellm')) {
          return { ok: true, json: async () => ({ 'claude-test-6': { mode: 'chat', input_cost_per_token: 3e-6, output_cost_per_token: 15e-6 } }) } as Response;
        }
        return { ok: true, json: async () => ({ data: [{ id: 'anthropic/claude-test-6', pricing: { prompt: '0.0000025', completion: '0.000012' } }] }) } as Response;
      }) as typeof fetch;

      const first = await syncPricingCatalog({ cacheFilePath: cachePath, fetchFn: mockFetch });
      assert.equal(first.ok, true);
      assert.equal(first.fromCache, false);
      assert.equal(first.source, 'merged');
      assert.equal(calls, 2);

      // Second call within 24h serves from cache without hitting network.
      const second = await syncPricingCatalog({ cacheFilePath: cachePath, fetchFn: mockFetch });
      assert.equal(second.fromCache, true);
      assert.equal(calls, 2);

      // Forced refresh when offline returns cached entries without throwing.
      const offline = await syncPricingCatalog({
        cacheFilePath: cachePath,
        force: true,
        fetchFn: (async () => { throw new Error('offline'); }) as typeof fetch,
      });
      assert.equal(offline.ok, false);
      assert.equal(offline.fromCache, true);
      assert.equal(offline.entries['openrouter::anthropic/claude-test-6']?.inputPer1mUsd, 2.5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves unlisted models via setSyncedPricingCatalog while keeping custom & built-in priority', () => {
    try {
      setSyncedPricingCatalog({
        'gpt-6.1-terra': { inputPer1mUsd: 5.0, outputPer1mUsd: 25.0, cachedReadPer1mUsd: 0.5, cachedWritePer1mUsd: 5.0, reasoningPer1mUsd: 25.0 },
        'gemini-helium': { inputPer1mUsd: 99.0, outputPer1mUsd: 99.0, cachedReadPer1mUsd: 99.0, cachedWritePer1mUsd: 99.0, reasoningPer1mUsd: 99.0 },
      });
      assert.equal(getModelPricing('openai', 'gpt-6.1-terra').inputPer1mUsd, 5.0);
      assert.equal(getModelPricing('gemini', 'gemini-helium').inputPer1mUsd, 1.5);
      const custom = { 'openai::gpt-6.1-terra': { inputPer1mUsd: 3.0, outputPer1mUsd: 15.0, cachedReadPer1mUsd: 0.3, cachedWritePer1mUsd: 3.0, reasoningPer1mUsd: 15.0 } };
      assert.equal(getModelPricing('openai', 'gpt-6.1-terra', custom).inputPer1mUsd, 3.0);
    } finally {
      setSyncedPricingCatalog({});
    }
  });
});
