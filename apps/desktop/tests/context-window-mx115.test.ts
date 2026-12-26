import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCompactedHistoryBlock,
  buildEpochManagedHistory,
  computeEffectiveContextBudget,
} from '../src/server/turns/context/context-window.helper.ts';
import { buildAgentMessages } from '../src/server/turns/agent-turn-fallback.ts';
import { resolveSweetSpotCapTokens } from '../src/server/registry/matrix-settings.helper.ts';
import type { PersistedTurnView } from '../src/ipc/harness-contracts.ts';

function makeTurn(i: number, role: 'user' | 'assistant', content: string): PersistedTurnView {
  return {
    id: `turn-${i}`,
    turnIndex: i,
    role,
    status: 'COMPLETED',
    provider: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    content,
    reasoningText: '',
    createdAt: `2026-12-13T00:00:${String(i).padStart(2, '0')}Z`,
  };
}

describe('MX-115: Model-aware context window management', () => {
  it('computes dynamic per-model budgets with pricing-cliff sweet spots and free-tier TPM caps', () => {
    const sonnet200k = computeEffectiveContextBudget({
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      contextWindow: 200_000,
      maxOutputTokens: 8_192,
      thinkingLevel: 'medium',
    });
    assert.equal(sonnet200k.pricingCliffTokens, 200_000);
    assert.equal(sonnet200k.sweetSpotCapTokens, 180_000);
    assert.equal(sonnet200k.effectiveInputTokens, 180_000);
    assert.equal(sonnet200k.compactTriggerTokens, Math.floor(180_000 * 0.78));

    const gemini1m = computeEffectiveContextBudget({
      provider: 'gemini',
      modelId: 'gemini-2.5-pro',
      contextWindow: 1_000_000,
      maxOutputTokens: 8_192,
      thinkingLevel: 'auto',
    });
    assert.equal(gemini1m.pricingCliffTokens, 200_000);
    assert.equal(gemini1m.effectiveInputTokens, 180_000);

    const local32k = computeEffectiveContextBudget({
      provider: 'ollama',
      modelId: 'qwen3:32b',
      contextWindow: 32_768,
      maxOutputTokens: 8_192,
      thinkingLevel: 'high',
    });
    assert.equal(local32k.outputReserveTokens, 8_192);
    assert.equal(local32k.thinkingReserveTokens, 8_192); // capped at 25% of 32k
    assert.equal(local32k.effectiveInputTokens, 16_384);

    const groqFree = computeEffectiveContextBudget({
      provider: 'groq',
      modelId: 'llama-3.3-70b-versatile',
      contextWindow: 131_072,
      isFreeTier: true,
    });
    assert.equal(groqFree.tpmCapTokens, 6_000);
    assert.equal(groqFree.effectiveInputTokens, 6_000);
  });

  it('performs cache-safe Epoch Compaction above trigger and preserves focus terms', () => {
    const history: PersistedTurnView[] = [];
    for (let i = 0; i < 14; i += 1) {
      const role = i % 2 === 0 ? 'user' : 'assistant';
      const topic = i === 2 ? 'auth token refresh rotation bug in session.ts' : `general step ${i}`;
      history.push(makeTurn(i, role, `${topic} — ${'x'.repeat(1_800)}`));
    }

    const smallBudget = computeEffectiveContextBudget({
      provider: 'ollama',
      modelId: 'qwen3:8b',
      contextWindow: 8_192,
      maxOutputTokens: 2_048,
      thinkingLevel: 'off',
    });
    const res = buildEpochManagedHistory({
      history,
      budget: smallBudget,
      systemTokens: 500,
      focus: 'refresh rotation',
    });

    assert.equal(res.compacted, true);
    assert.ok(res.compactedTurnCount > 0);
    assert.equal(res.messages[0]?.role, 'user');
    assert.equal(res.messages[0]?.cacheBreakpoint, true);
    assert.match(res.messages[0]?.content ?? '', /<compacted_history>/);
    assert.match(res.messages[0]?.content ?? '', /\*focus\*/);

    const block = buildCompactedHistoryBlock({
      turns: [{ role: 'user', content: 'Fix auth token refresh rotation' }],
      focus: 'refresh',
    });
    assert.match(block, /focus: refresh/);
    assert.match(block, /\*focus\*/);
  });

  it('re-hydrates verbatim turns non-destructively when switching up to a larger model', () => {
    const history: PersistedTurnView[] = [];
    for (let i = 0; i < 14; i += 1) {
      history.push(makeTurn(i, i % 2 === 0 ? 'user' : 'assistant', `Turn ${i}: ${'payload '.repeat(240)}`));
    }

    const smallBudget = computeEffectiveContextBudget({
      provider: 'ollama',
      modelId: 'llama3:8b',
      contextWindow: 8_192,
      thinkingLevel: 'off',
    });
    const largeBudget = computeEffectiveContextBudget({
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      contextWindow: 200_000,
      thinkingLevel: 'off',
    });

    const downFit = buildEpochManagedHistory({ history, budget: smallBudget, systemTokens: 500 });
    assert.equal(downFit.compacted, true);

    const upFit = buildEpochManagedHistory({ history, budget: largeBudget, systemTokens: 500 });
    assert.equal(upFit.compacted, false);
    assert.equal(upFit.messages.length, history.length);
  });

  it('wires contextBudget into buildAgentMessages while still honoring explicit maxHistoryChars override', () => {
    const history: PersistedTurnView[] = Array.from({ length: 12 }, (_, i) =>
      makeTurn(i, i % 2 === 0 ? 'user' : 'assistant', `Message ${i} ${'a'.repeat(300)}`),
    );
    const largeBudget = computeEffectiveContextBudget({
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      contextWindow: 200_000,
    });

    const msgsDynamic = buildAgentMessages(
      { mode: 'project', nodeId: 'n1', prompt: 'Next step' },
      history,
      { contextBudget: largeBudget },
    );
    // system + 12 verbatim history turns + 1 current user prompt = 14
    assert.equal(msgsDynamic.length, 14);

    const msgsShrunk = buildAgentMessages(
      { mode: 'project', nodeId: 'n1', prompt: 'Next step' },
      history,
      { contextBudget: largeBudget, maxHistoryChars: 900 },
    );
    assert.ok(msgsShrunk.length < 14);
  });

  it('respects user contextWindowCapMode settings (auto, full, custom)', () => {
    const autoBudget = computeEffectiveContextBudget({
      provider: 'anthropic',
      modelId: 'claude-sonnet-5-5',
      contextWindow: 1_000_000,
      thinkingLevel: 'medium',
      sweetSpotCapTokens: resolveSweetSpotCapTokens({ contextWindowCapMode: 'auto', contextWindowCapTokens: 200_000 }),
    });
    assert.equal(autoBudget.effectiveInputTokens, 200_000);

    const fullBudget = computeEffectiveContextBudget({
      provider: 'anthropic',
      modelId: 'claude-sonnet-5-5',
      contextWindow: 1_000_000,
      thinkingLevel: 'medium',
      sweetSpotCapTokens: resolveSweetSpotCapTokens({ contextWindowCapMode: 'full', contextWindowCapTokens: 200_000 }),
    });
    assert.equal(fullBudget.sweetSpotCapTokens, null);
    assert.equal(fullBudget.effectiveInputTokens, 1_000_000 - 16_384 - 8_192);

    const customBudget = computeEffectiveContextBudget({
      provider: 'anthropic',
      modelId: 'claude-sonnet-5-5',
      contextWindow: 1_000_000,
      thinkingLevel: 'medium',
      sweetSpotCapTokens: resolveSweetSpotCapTokens({ contextWindowCapMode: 'custom', contextWindowCapTokens: 400_000 }),
    });
    assert.equal(customBudget.sweetSpotCapTokens, 400_000);
    assert.equal(customBudget.effectiveInputTokens, 400_000);

    const pct60 = computeEffectiveContextBudget({
      provider: 'anthropic',
      modelId: 'claude-sonnet-5-5',
      contextWindow: 1_000_000,
      compactTriggerPct: 60,
    });
    assert.equal(pct60.compactTriggerTokens, Math.floor(pct60.effectiveInputTokens * 0.6));

    const pct90 = computeEffectiveContextBudget({
      provider: 'anthropic',
      modelId: 'claude-sonnet-5-5',
      contextWindow: 1_000_000,
      compactTriggerPct: 90,
    });
    assert.equal(pct90.compactTriggerTokens, Math.floor(pct90.effectiveInputTokens * 0.9));

    const clampedLow = computeEffectiveContextBudget({
      provider: 'anthropic',
      modelId: 'claude-sonnet-5-5',
      contextWindow: 1_000_000,
      compactTriggerPct: 30,
    });
    assert.equal(clampedLow.compactTriggerTokens, Math.floor(clampedLow.effectiveInputTokens * 0.5));

    const clampedHigh = computeEffectiveContextBudget({
      provider: 'anthropic',
      modelId: 'claude-sonnet-5-5',
      contextWindow: 1_000_000,
      compactTriggerPct: 99,
    });
    assert.equal(clampedHigh.compactTriggerTokens, Math.floor(clampedHigh.effectiveInputTokens * 0.95));
  });
});
