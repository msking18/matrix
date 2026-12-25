/**
 * @fileoverview Unit tests for `@matrix/metering` pricing catalog, quota evaluator,
 * Code Survival ROI calculator, and `MeteringCoordinator`.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ApiKeyRecord, ProvenanceSpanRecord, UsageLedgerRecord } from '../../shared-types/src/index.ts';
import { MeteringCoordinator, calculateTurnCost, computeCodeSurvivalRoi, evaluateKeyQuota, getModelPricing } from '../src/index.ts';
import './metering-edge.test.ts';

function makeApiKey(overrides: Partial<ApiKeyRecord> = {}): ApiKeyRecord {
  return {
    id: 'key_01',
    provider: 'openai',
    label: 'Primary Key',
    encryptedKey: new Uint8Array([1, 2, 3]),
    keyHint: '...9f2a',
    alertThresholdPct: 0.8,
    hardStopOnLimit: true,
    status: 'ACTIVE',
    createdAt: '2026-11-18T00:00:00.000Z',
    ...overrides,
  };
}

function makeUsageRow(overrides: Partial<UsageLedgerRecord> = {}): UsageLedgerRecord {
  return {
    id: 'row_01',
    timestamp: '2026-11-18T12:00:00.000Z',
    dateDay: '2026-11-18',
    dateMonth: '2026-11',
    projectId: 'proj_1',
    conversationNodeId: 'node_1',
    apiKeyId: 'key_01',
    provider: 'anthropic',
    requestedModelId: 'claude-sonnet-4',
    modelId: 'claude-sonnet-4',
    wasModelSwapped: false,
    role: 'coder',
    inputTokens: 1000,
    outputTokens: 500,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 1500,
    costUsd: 1.0,
    latencyMs: 320,
    wasDeadEnd: false,
    ...overrides,
  };
}

function makeSpan(overrides: Partial<ProvenanceSpanRecord> = {}): ProvenanceSpanRecord {
  return {
    id: 'span_01',
    projectId: 'proj_1',
    conversationNodeId: 'node_1',
    turnId: 'turn_1',
    filePath: 'src/app.ts',
    startLine: 1,
    endLine: 10,
    lineContentHashes: [],
    authorType: 'LLM',
    provider: 'anthropic',
    modelId: 'claude-sonnet-4',
    memoryNodeIds: [],
    costUsd: 0.5,
    status: 'COMMITTED',
    createdAt: '2026-11-18T12:00:00.000Z',
    ...overrides,
  };
}

describe('pricing-catalog', () => {
  it('computes turn cost with prompt caching discount and reasoning tokens', () => {
    const pricing = getModelPricing('anthropic', 'claude-sonnet-4');
    const result = calculateTurnCost(
      { inputTokens: 1_000_000, outputTokens: 500_000, cachedReadTokens: 2_000_000, cachedWriteTokens: 100_000, reasoningTokens: 200_000 },
      pricing,
    );
    assert.equal(result.costUsd, 14.475);
    assert.equal(result.cacheDiscountUsd, 5.4);
    assert.ok(result.cacheDiscountUsd > 0);
  });

  it('returns $0 rates and $0 turn cost for local Ollama models', () => {
    const pricing = getModelPricing('ollama', 'qwen2.5-coder:32b');
    assert.deepEqual(pricing, { inputPer1mUsd: 0, outputPer1mUsd: 0, cachedReadPer1mUsd: 0, cachedWritePer1mUsd: 0, reasoningPer1mUsd: 0 });
    const result = calculateTurnCost({ inputTokens: 50_000, outputTokens: 12_000 }, pricing);
    assert.equal(result.costUsd, 0);
    assert.equal(result.cacheDiscountUsd, 0);
  });
});

describe('quota-evaluator', () => {
  const basePeriod = { dailySpendUsd: 8.0, monthlySpendUsd: 40.0, dailyTokens: 100_000, monthlyTokens: 500_000, rolling7DayDailyAvgUsd: 10.0 };

  it('triggers soft alert at 80% and calculates exact projectedRunwayDays', () => {
    const report = evaluateKeyQuota(makeApiKey({ dailyBudgetUsd: 10.0, monthlyBudgetUsd: 100.0 }), basePeriod);
    assert.equal(report.allowed, true);
    assert.equal(report.softAlertTriggered, true);
    assert.equal(report.hardLimitReached, false);
    assert.equal(report.maxUtilizationPct, 0.8);
    assert.equal(report.projectedRunwayDays, 6);
  });

  it('blocks at 100% when hardStopOnLimit is true and allows with warning when false', () => {
    const blocked = evaluateKeyQuota(makeApiKey({ dailyBudgetUsd: 10.0, hardStopOnLimit: true }), { ...basePeriod, dailySpendUsd: 10.0 });
    assert.equal(blocked.hardLimitReached, true);
    assert.equal(blocked.allowed, false);

    const allowed = evaluateKeyQuota(makeApiKey({ dailyBudgetUsd: 10.0, hardStopOnLimit: false }), { ...basePeriod, dailySpendUsd: 10.5 });
    assert.equal(allowed.hardLimitReached, true);
    assert.equal(allowed.allowed, true);
    assert.match(allowed.reason ?? '', /warning/i);
  });

  it('blocks when OpenRouter remoteCreditRemainingUsd <= 0 or key is non-ACTIVE', () => {
    const orReport = evaluateKeyQuota(
      makeApiKey({ provider: 'openrouter', remoteCreditLimitUsd: 50, remoteCreditRemainingUsd: 0 }),
      { ...basePeriod, dailySpendUsd: 0 },
    );
    assert.equal(orReport.hardLimitReached, true);
    assert.equal(orReport.allowed, false);

    const pausedReport = evaluateKeyQuota(makeApiKey({ status: 'COOLDOWN' }), { ...basePeriod, dailySpendUsd: 0 });
    assert.equal(pausedReport.allowed, false);
  });
});

describe('survival-roi & MeteringCoordinator', () => {
  it('separates surviving vs. overwritten/reverted lines and computes waste ratio', () => {
    const usageRows: UsageLedgerRecord[] = [
      makeUsageRow({ id: 'u1', modelId: 'claude-sonnet-4', costUsd: 6.0, totalTokens: 1000 }),
      makeUsageRow({ id: 'u2', modelId: 'claude-sonnet-4', costUsd: 4.0, totalTokens: 500, wasDeadEnd: true }),
      makeUsageRow({ id: 'u3', modelId: 'gemini-2.5-flash', costUsd: 2.0, totalTokens: 2000 }),
    ];
    const spans: ProvenanceSpanRecord[] = [
      makeSpan({ id: 's1', modelId: 'claude-sonnet-4', startLine: 1, endLine: 30, status: 'COMMITTED' }),
      makeSpan({ id: 's2', modelId: 'claude-sonnet-4', startLine: 31, endLine: 50, status: 'DIRTY' }),
      makeSpan({ id: 's3', modelId: 'claude-sonnet-4', startLine: 51, endLine: 80, status: 'OVERWRITTEN' }),
      makeSpan({ id: 's4', modelId: 'claude-sonnet-4', startLine: 81, endLine: 100, status: 'REVERTED' }),
      makeSpan({ id: 's5', modelId: 'claude-sonnet-4', startLine: 1, endLine: 50, authorType: 'HUMAN' }),
      makeSpan({ id: 's6', modelId: 'gemini-2.5-flash', startLine: 1, endLine: 20, status: 'REVERTED' }),
    ];

    const roi = computeCodeSurvivalRoi(usageRows, spans);
    assert.equal(roi.length, 2);
    assert.equal(roi[0].modelId, 'claude-sonnet-4');
    assert.equal(roi[0].totalSpendUsd, 10);
    assert.equal(roi[0].totalGeneratedLines, 100);
    assert.equal(roi[0].survivingLines, 50);
    assert.equal(roi[0].survivalRate, 0.5);
    assert.equal(roi[0].costPerSurvivingLineUsd, 0.2);
    assert.equal(roi[0].deadEndWasteRatio, 0.4);
    assert.equal(roi[1].modelId, 'gemini-2.5-flash');
    assert.equal(roi[1].survivingLines, 0);
    assert.equal(roi[1].costPerSurvivingLineUsd, null);
  });

  it('builds ledger records and summarizes cache efficiency in MeteringCoordinator', () => {
    const coordinator = new MeteringCoordinator();
    const record = coordinator.buildUsageLedgerRecord({
      id: 'led_1',
      timestamp: '2026-11-18T14:00:00.000Z',
      projectId: 'proj_1',
      conversationNodeId: 'node_1',
      apiKeyId: 'key_01',
      provider: 'gemini',
      role: 'coder',
      usage: {
        requestedModelId: 'gemini-2.5-pro',
        resolvedModelId: 'gemini-2.5-pro',
        inputTokens: 200_000,
        outputTokens: 50_000,
        cachedReadTokens: 800_000,
        cachedWriteTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1_050_000,
        exactCostUsd: 0,
        latencyMs: 410,
        timeToFirstTokenMs: 90,
        wasProviderSwapped: false,
      },
    });
    assert.equal(record.dateDay, '2026-11-18');
    assert.equal(record.dateMonth, '2026-11');
    assert.equal(record.costUsd, 1);

    const summary = coordinator.summarizeCacheEfficiency([record]);
    assert.equal(summary.cacheHitRatio, 0.8);
    assert.equal(summary.estimatedSavingsUsd, 0.75);
  });

  it('prefers recorded cacheDiscountUsd and falls back to inputCostUsd inference for uncataloged models', () => {
    const coordinator = new MeteringCoordinator();
    const exact = coordinator.summarizeCacheEfficiency([{
      provider: 'openrouter',
      modelId: 'anthropic/claude-opus-5.6',
      inputTokens: 100_000,
      cachedReadTokens: 500_000,
      cachedWriteTokens: 0,
      inputCostUsd: 2.0,
      cacheDiscountUsd: 0.42,
    }]);
    assert.equal(exact.estimatedSavingsUsd, 0.42);

    const inferred = coordinator.summarizeCacheEfficiency([{
      provider: 'openrouter',
      modelId: 'anthropic/claude-opus-5.6',
      inputTokens: 599_199,
      cachedReadTokens: 2_921_236,
      cachedWriteTokens: 0,
      inputCostUsd: 5.796413,
    }]);
    assert.ok(inferred.estimatedSavingsUsd > 15, `Expected > $15 savings, got ${inferred.estimatedSavingsUsd}`);
  });
});
