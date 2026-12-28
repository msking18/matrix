import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clampThinkingLevel, getSupportedThinkingLevels } from '../src/ui/components/llm/thinking-levels.helper.js';

const vals = (opts: Array<[string, string]>) => opts.map(([v]) => v);

describe('Model-aware UI thinking level options', () => {
  it('exposes 7 levels for Anthropic xhigh-capable models and 6 levels for earlier models', () => {
    assert.deepEqual(vals(getSupportedThinkingLevels('anthropic', 'claude-sonnet-5-5', true)), ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(vals(getSupportedThinkingLevels('anthropic', 'claude-opus-4-7', true)), ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(vals(getSupportedThinkingLevels('anthropic', 'claude-fable-5-2', true)), ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(vals(getSupportedThinkingLevels('anthropic', 'claude-sonnet-4-5', true)), ['auto', 'off', 'low', 'medium', 'high', 'max']);
    assert.deepEqual(vals(getSupportedThinkingLevels('anthropic', 'claude-opus-4-6', true)), ['auto', 'off', 'low', 'medium', 'high', 'max']);
    assert.deepEqual(vals(getSupportedThinkingLevels('anthropic', 'claude-mythos-preview', true)), ['auto', 'off', 'low', 'medium', 'high', 'max']);
  });

  it('exposes 7 levels for gpt-6+, hides Max on gpt-5/o3, and hides Off on o1/o3', () => {
    assert.deepEqual(vals(getSupportedThinkingLevels('openai', 'gpt-6.3-astra', true)), ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(vals(getSupportedThinkingLevels('openai', 'o3', true)), ['auto', 'low', 'medium', 'high']);
    assert.deepEqual(vals(getSupportedThinkingLevels('openai', 'gpt-5.1', true)), ['auto', 'off', 'low', 'medium', 'high']);
    assert.deepEqual(vals(getSupportedThinkingLevels('openai', 'gpt-4.1', false)), ['off']);
  });

  it('matches Gemini 3/4 3-tier effort, Helium 5-tier effort, 2.5-pro no-off, and 2.5-flash full levels', () => {
    assert.deepEqual(vals(getSupportedThinkingLevels('gemini', 'gemini-3-pro', true)), ['auto', 'off', 'low', 'medium', 'high']);
    assert.deepEqual(vals(getSupportedThinkingLevels('gemini', 'gemini-helium', true)), ['auto', 'off', 'low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(vals(getSupportedThinkingLevels('gemini', 'gemini-2.5-pro', true)), ['auto', 'low', 'medium', 'high', 'max']);
    assert.deepEqual(vals(getSupportedThinkingLevels('gemini', 'gemini-2.5-flash', true)), ['auto', 'off', 'low', 'medium', 'high', 'max']);
  });

  it('exposes max on Mistral 5 and all 7 levels on OpenRouter reasoning models', () => {
    assert.deepEqual(vals(getSupportedThinkingLevels('mistral', 'mistral-5-flash', true)), ['auto', 'off', 'low', 'medium', 'high', 'max']);
    assert.deepEqual(vals(getSupportedThinkingLevels('openrouter', 'deepseek/deepseek-v4.1-flash-1214', true)), ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(vals(getSupportedThinkingLevels('openrouter', 'openai/gpt-6.3-astra', true)), ['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('collapses non-gpt-oss Ollama reasoning models to Auto/Off/On', () => {
    const qwen = getSupportedThinkingLevels('ollama', 'qwen3:32b', true);
    assert.deepEqual(qwen, [['auto', 'Auto'], ['off', 'Off'], ['medium', 'On']]);
    assert.equal(clampThinkingLevel('high', qwen), 'medium');

    const gptOss = getSupportedThinkingLevels('ollama', 'gpt-oss:20b', true);
    assert.deepEqual(vals(gptOss), ['auto', 'off', 'low', 'medium', 'high']);
  });

  it('clamps unsupported max and xhigh down to high or medium when switching models', () => {
    const anthSixOpts = getSupportedThinkingLevels('anthropic', 'claude-opus-4-6', true);
    assert.equal(clampThinkingLevel('xhigh', anthSixOpts), 'high');
    const openaiOpts = getSupportedThinkingLevels('openai', 'gpt-5', true);
    assert.equal(clampThinkingLevel('max', openaiOpts), 'high');
    assert.equal(clampThinkingLevel('xhigh', openaiOpts), 'high');
    const qwenOpts = getSupportedThinkingLevels('ollama', 'qwen3:32b', true);
    assert.equal(clampThinkingLevel('xhigh', qwenOpts), 'medium');
    const o3Opts = getSupportedThinkingLevels('openai', 'o3', true);
    assert.equal(clampThinkingLevel('off', o3Opts), 'auto');
    const heliumOpts = getSupportedThinkingLevels('gemini', 'gemini-helium', true);
    assert.equal(clampThinkingLevel('max', heliumOpts), 'xhigh');
  });
});
