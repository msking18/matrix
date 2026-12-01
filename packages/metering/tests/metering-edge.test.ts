/**
 * @fileoverview Remediation regression tests for `@matrix/metering` covering IEEE-754 quota
 * boundaries, nested OpenRouter model IDs, NaN token guards, and non-UTC timestamp rollups.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ApiKeyRecord, ProvenanceSpanRecord } from '../../shared-types/src/index.ts';
import {
  MeteringCoordinator,
  calculateTurnCost,
  computeCodeSurvivalRoi,
  deduplicateActiveSpanLines,
  evaluateKeyQuota,
  getModelPricing,
} from '../src/index.ts';

function makeEdgeKey(overrides: Partial<ApiKeyRecord> = {}): ApiKeyRecord {
  return {
    id: 'key_edge', provider: 'openrouter', label: 'Edge Key',
    encryptedKey: new Uint8Array([1]), keyHint: '...0000',
    alertThresholdPct: 0.8, hardStopOnLimit: true, status: 'ACTIVE',
    createdAt: '2026-11-18T00:00:00.000Z', ...overrides,
  };
}

describe('metering remediation edge cases', () => {
  it('triggers softAlertTriggered at 0.24 / 0.3 and hardLimitReached at (0.7 + 0.1 + 0.2) / 1.0', () => {
    const soft = evaluateKeyQuota(makeEdgeKey({ dailyBudgetUsd: 0.3 }), {
      dailySpendUsd: 0.24, monthlySpendUsd: 0.24, dailyTokens: 100, monthlyTokens: 100, rolling7DayDailyAvgUsd: 0.1,
    });
    assert.equal(soft.softAlertTriggered, true);
    assert.equal(soft.hardLimitReached, false);

    const hard = evaluateKeyQuota(makeEdgeKey({ dailyBudgetUsd: 1.0 }), {
      dailySpendUsd: 0.7 + 0.1 + 0.2, monthlySpendUsd: 1.0, dailyTokens: 100, monthlyTokens: 100, rolling7DayDailyAvgUsd: 0.5,
    });
    assert.equal(hard.hardLimitReached, true);
    assert.equal(hard.allowed, false);
  });

  it('resolves nested openrouter/anthropic/claude-sonnet-4 pricing and guards NaN/Infinity tokens', () => {
    const pricing = getModelPricing('openrouter', 'openrouter/anthropic/claude-sonnet-4');
    assert.equal(pricing.inputPer1mUsd, 3.0);
    assert.equal(pricing.outputPer1mUsd, 15.0);

    const safe = calculateTurnCost(
      { inputTokens: Number.NaN, outputTokens: Number.POSITIVE_INFINITY, cachedReadTokens: -50, reasoningTokens: Number.NaN },
      pricing,
    );
    assert.deepEqual(safe, { costUsd: 0, inputCostUsd: 0, outputCostUsd: 0, cacheDiscountUsd: 0 });
  });

  it('normalizes non-UTC timestamps to UTC dateDay/dateMonth and supports keyless local records', () => {
    const coordinator = new MeteringCoordinator();
    const record = coordinator.buildUsageLedgerRecord({
      timestamp: '2026-11-18T22:30:00-05:00',
      projectId: 'proj_1',
      conversationNodeId: 'node_1',
      apiKeyId: null,
      provider: 'ollama',
      role: 'coder',
      usage: {
        requestedModelId: 'qwen2.5-coder:14b', resolvedModelId: 'qwen2.5-coder:14b',
        inputTokens: 100, outputTokens: 50, cachedReadTokens: 0, cachedWriteTokens: 0,
        reasoningTokens: 0, totalTokens: 150, exactCostUsd: 0, latencyMs: 50, timeToFirstTokenMs: 10,
        wasProviderSwapped: false,
      },
    });
    assert.equal(record.timestamp, '2026-11-19T03:30:00.000Z');
    assert.equal(record.dateDay, '2026-11-19');
    assert.equal(record.dateMonth, '2026-11');
    assert.equal(record.apiKeyId, null);
  });

  it('clamps deadEndWasteRatio to at most 1', () => {
    const roi = computeCodeSurvivalRoi([
      {
        id: 'u1', timestamp: '2026-11-18T00:00:00Z', dateDay: '2026-11-18', dateMonth: '2026-11',
        projectId: 'p1', conversationNodeId: 'n1', apiKeyId: 'k1', provider: 'openai',
        requestedModelId: 'gpt-4.1', modelId: 'gpt-4.1', wasModelSwapped: false, role: 'coder',
        inputTokens: 10, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0,
        reasoningTokens: 0, totalTokens: 20, costUsd: 0.1, latencyMs: 10, wasDeadEnd: true,
      },
      {
        id: 'u2', timestamp: '2026-11-18T00:01:00Z', dateDay: '2026-11-18', dateMonth: '2026-11',
        projectId: 'p1', conversationNodeId: 'n1', apiKeyId: 'k1', provider: 'openai',
        requestedModelId: 'gpt-4.1', modelId: 'gpt-4.1', wasModelSwapped: false, role: 'coder',
        inputTokens: 10, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0,
        reasoningTokens: 0, totalTokens: 20, costUsd: 0.2, latencyMs: 10, wasDeadEnd: true,
      },
    ], []);
    assert.equal(roi[0]?.deadEndWasteRatio, 1);
  });

  it('deduplicates overlapping active spans in computeCodeSurvivalRoi and exports deduplicateActiveSpanLines', () => {
    const base: Omit<ProvenanceSpanRecord, 'id' | 'startLine' | 'endLine' | 'modelId' | 'createdAt'> = {
      projectId: 'p1', conversationNodeId: 'n1', turnId: 't1', filePath: 'src/shared.ts',
      lineContentHashes: [], authorType: 'LLM', provider: 'anthropic',
      memoryNodeIds: [], costUsd: 0.5, status: 'DIRTY',
    };
    const spans: ProvenanceSpanRecord[] = [
      { ...base, id: 's1', startLine: 1, endLine: 30, modelId: 'claude-sonnet-4', createdAt: '2026-11-18T10:00:00Z' },
      { ...base, id: 's2', startLine: 21, endLine: 40, modelId: 'gemini-2.5-pro', createdAt: '2026-11-18T11:00:00Z' },
    ];
    const deduped = deduplicateActiveSpanLines(spans);
    const byId = new Map(deduped.map((d) => [d.span.id, d.ownedLines]));
    assert.equal(byId.get('s2'), 20);
    assert.equal(byId.get('s1'), 20);

    const roi = computeCodeSurvivalRoi([
      {
        id: 'u1', timestamp: '2026-11-18T10:00:00Z', dateDay: '2026-11-18', dateMonth: '2026-11',
        projectId: 'p1', conversationNodeId: 'n1', apiKeyId: 'k1', provider: 'anthropic',
        requestedModelId: 'claude-sonnet-4', modelId: 'claude-sonnet-4', wasModelSwapped: false, role: 'coder',
        inputTokens: 100, outputTokens: 100, cachedReadTokens: 0, cachedWriteTokens: 0,
        reasoningTokens: 0, totalTokens: 200, costUsd: 2.0, latencyMs: 100, wasDeadEnd: false,
      },
      {
        id: 'u2', timestamp: '2026-11-18T11:00:00Z', dateDay: '2026-11-18', dateMonth: '2026-11',
        projectId: 'p1', conversationNodeId: 'n1', apiKeyId: 'k1', provider: 'gemini',
        requestedModelId: 'gemini-2.5-pro', modelId: 'gemini-2.5-pro', wasModelSwapped: false, role: 'coder',
        inputTokens: 100, outputTokens: 100, cachedReadTokens: 0, cachedWriteTokens: 0,
        reasoningTokens: 0, totalTokens: 200, costUsd: 1.0, latencyMs: 100, wasDeadEnd: false,
      },
    ], spans);
    const claude = roi.find((r) => r.modelId === 'claude-sonnet-4');
    const gemini = roi.find((r) => r.modelId === 'gemini-2.5-pro');
    assert.equal(claude?.totalGeneratedLines, 30);
    assert.equal(claude?.survivingLines, 20);
    assert.equal(gemini?.totalGeneratedLines, 20);
    assert.equal(gemini?.survivingLines, 20);
  });
});
