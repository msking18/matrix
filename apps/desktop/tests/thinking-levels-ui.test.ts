import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clampThinkingLevel, getSupportedThinkingLevels } from '../src/ui/components/thinking-levels.helper.js';

const vals = (opts: Array<[string, string]>) => opts.map(([v]) => v);

describe('Model-aware UI thinking level options', () => {
  it('exposes full 6 levels for Anthropic adaptive & budget models', () => {
    assert.deepEqual(vals(getSupportedThinkingLevels('anthropic', 'claude-sonnet-5-5', true)), ['auto', 'off', 'low', 'medium', 'high', 'max']);
    assert.deepEqual(vals(getSupportedThinkingLevels('anthropic', 'claude-sonnet-4-5', true)), ['auto', 'off', 'low', 'medium', 'high', 'max']);
  });

  it('hides Max on OpenAI reasoning models and hides Off on o1/o3', () => {
    assert.deepEqual(vals(getSupportedThinkingLevels('openai', 'o3', true)), ['auto', 'low', 'medium', 'high']);
    assert.deepEqual(vals(getSupportedThinkingLevels('openai', 'gpt-5.1', true)), ['auto', 'off', 'low', 'medium', 'high']);
    assert.deepEqual(vals(getSupportedThinkingLevels('openai', 'gpt-4.1', false)), ['off']);
  });

  it('matches Gemini 3/4 3-tier effort, 2.5-pro no-off, and 2.5-flash full levels', () => {
    assert.deepEqual(vals(getSupportedThinkingLevels('gemini', 'gemini-3-pro', true)), ['auto', 'off', 'low', 'medium', 'high']);
    assert.deepEqual(vals(getSupportedThinkingLevels('gemini', 'gemini-2.5-pro', true)), ['auto', 'low', 'medium', 'high', 'max']);
    assert.deepEqual(vals(getSupportedThinkingLevels('gemini', 'gemini-2.5-flash', true)), ['auto', 'off', 'low', 'medium', 'high', 'max']);
  });

  it('collapses non-gpt-oss Ollama reasoning models to Auto/Off/On', () => {
    const qwen = getSupportedThinkingLevels('ollama', 'qwen3:32b', true);
    assert.deepEqual(qwen, [['auto', 'Auto'], ['off', 'Off'], ['medium', 'On']]);
    assert.equal(clampThinkingLevel('high', qwen), 'medium');

    const gptOss = getSupportedThinkingLevels('ollama', 'gpt-oss:20b', true);
    assert.deepEqual(vals(gptOss), ['auto', 'off', 'low', 'medium', 'high']);
  });

  it('clamps unsupported max down to high when switching to 3-tier models', () => {
    const openaiOpts = getSupportedThinkingLevels('openai', 'gpt-5', true);
    assert.equal(clampThinkingLevel('max', openaiOpts), 'high');
    const o3Opts = getSupportedThinkingLevels('openai', 'o3', true);
    assert.equal(clampThinkingLevel('off', o3Opts), 'auto');
  });
});
