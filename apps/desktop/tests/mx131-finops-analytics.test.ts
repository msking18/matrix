/**
 * @fileoverview Tests for MX-131 advanced FinOps analytics: cache efficiency,
 * stacked token series, per-model trend series, and latency/cost insights.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UsageLedgerRecord } from '../../../../packages/shared-types/src/index.ts';
import { buildFinOpsAnalytics } from '../src/features/dashboard/finops-analytics.helper.ts';
import type { FinOpsModelBreakdownRow } from '../src/ipc/finops-contracts.ts';

function row(overrides: Partial<UsageLedgerRecord>): UsageLedgerRecord {
  return {
    id: overrides.id ?? 'u1',
    timestamp: overrides.timestamp ?? '2026-12-22T10:00:00.000Z',
    dateDay: overrides.dateDay ?? '2026-12-22',
    dateMonth: overrides.dateMonth ?? '2026-12',
    projectId: overrides.projectId ?? 'p1',
    conversationNodeId: overrides.conversationNodeId ?? 'n1',
    apiKeyId: overrides.apiKeyId ?? 'k1',
    provider: overrides.provider ?? 'anthropic',
    requestedModelId: overrides.requestedModelId ?? 'claude-3-5-sonnet-20241022',
    modelId: overrides.modelId ?? 'claude-3-5-sonnet-20241022',
    wasModelSwapped: false,
    role: 'coder',
    inputTokens: overrides.inputTokens ?? 1000,
    outputTokens: overrides.outputTokens ?? 200,
    cachedReadTokens: overrides.cachedReadTokens ?? 0,
    cachedWriteTokens: overrides.cachedWriteTokens ?? 0,
    reasoningTokens: overrides.reasoningTokens ?? 0,
    totalTokens: overrides.totalTokens ?? 1200,
    inputCostUsd: overrides.inputCostUsd ?? 0.01,
    outputCostUsd: overrides.outputCostUsd ?? 0.005,
    costUsd: overrides.costUsd ?? 0.015,
    latencyMs: overrides.latencyMs ?? 500,
    wasDeadEnd: overrides.wasDeadEnd ?? false,
  };
}

describe('MX-131 FinOps analytics', () => {
  it('handles empty datasets gracefully', () => {
    const res = buildFinOpsAnalytics({ usageRows: [], modelBreakdown: [], timeframe: '7d' });
    assert.equal(res.cacheSummary.cacheHitRatio, 0);
    assert.equal(res.cacheSummary.estimatedSavingsUsd, 0);
    assert.deepEqual(res.tokenStackSeries, []);
    assert.deepEqual(res.modelTrendSeries.labels, []);
    assert.deepEqual(res.modelTrendSeries.models, []);
  });

  it('computes cache hit ratio, savings, stacked buckets, and enriched model latency', () => {
    const rows: UsageLedgerRecord[] = [
      row({
        id: 'u1', timestamp: '2026-12-21T09:00:00Z', dateDay: '2026-12-21',
        inputTokens: 1000, cachedReadTokens: 600, cachedWriteTokens: 100, outputTokens: 200, reasoningTokens: 50,
        totalTokens: 1350, costUsd: 0.02, latencyMs: 400, wasDeadEnd: false,
      }),
      row({
        id: 'u2', timestamp: '2026-12-22T10:00:00Z', dateDay: '2026-12-22',
        inputTokens: 1000, cachedReadTokens: 400, cachedWriteTokens: 0, outputTokens: 300, reasoningTokens: 0,
        totalTokens: 1300, costUsd: 0.03, latencyMs: 1000, wasDeadEnd: true,
      }),
    ];
    const baseModels: FinOpsModelBreakdownRow[] = [{
      provider: 'anthropic', modelId: 'claude-3-5-sonnet-20241022',
      turns: 2, inputTokens: 2000, outputTokens: 500, cachedReadTokens: 1000, reasoningTokens: 50,
      totalTokens: 2650, inputCostUsd: 0.03, outputCostUsd: 0.02, totalSpendUsd: 0.05,
    }];
    const res = buildFinOpsAnalytics({ usageRows: rows, modelBreakdown: baseModels, timeframe: '7d' });

    assert.equal(res.cacheSummary.totalInputTokens, 2000);
    assert.equal(res.cacheSummary.uncachedInputTokens, 2000);
    assert.equal(res.cacheSummary.totalCachedReadTokens, 1000);
    assert.equal(res.cacheSummary.totalCachedWriteTokens, 100);
    assert.equal(res.cacheSummary.cacheHitRatio, 0.3226);
    assert.ok(res.cacheSummary.estimatedSavingsUsd >= 0);

    // Custom pricing catalog must apply to estimatedSavingsUsd
    const customRes = buildFinOpsAnalytics({
      usageRows: rows,
      modelBreakdown: baseModels,
      timeframe: '7d',
      customPricingCatalog: {
        'claude-3-5-sonnet-20241022': {
          inputPer1mUsd: 10,
          outputPer1mUsd: 20,
          cachedReadPer1mUsd: 1,
          cachedWritePer1mUsd: 12,
        },
      },
    });
    assert.ok(customRes.cacheSummary.estimatedSavingsUsd > res.cacheSummary.estimatedSavingsUsd);

    assert.equal(res.tokenStackSeries.length, 2);
    assert.equal(res.tokenStackSeries[0]?.label, '2026-12-21');
    assert.equal(res.tokenStackSeries[0]?.cachedReadTokens, 600);
    assert.equal(res.tokenStackSeries[1]?.totalTokens, 1300);

    const m = res.modelBreakdown[0]!;
    assert.equal(m.avgLatencyMs, 700);
    assert.equal(m.deadEndSpendUsd, 0.03);
    assert.equal(m.cacheHitRatio, 0.3226);
    assert.equal(m.cachedWriteTokens, 100);
  });

  it('includes cachedWriteTokens in denominator so Claude cache writes do not falsely report 100%', () => {
    const claudeRows: UsageLedgerRecord[] = [
      row({
        id: 'c1',
        provider: 'anthropic',
        modelId: 'claude-fable-5-2',
        inputTokens: 10,
        cachedReadTokens: 100_000,
        cachedWriteTokens: 40_000,
        outputTokens: 500,
        totalTokens: 140_510,
        costUsd: 0.25,
      }),
    ];
    const baseModels: FinOpsModelBreakdownRow[] = [{
      provider: 'anthropic', modelId: 'claude-fable-5-2',
      turns: 1, inputTokens: 10, outputTokens: 500, cachedReadTokens: 100_000, reasoningTokens: 0,
      totalTokens: 140_510, inputCostUsd: 0.24, outputCostUsd: 0.01, totalSpendUsd: 0.25,
    }];
    const res = buildFinOpsAnalytics({ usageRows: claudeRows, modelBreakdown: baseModels, timeframe: '7d' });
    // 100,000 / (10 + 100,000 + 40,000) = 0.71423... (NOT 0.9999 / 100%!)
    assert.equal(res.cacheSummary.cacheHitRatio, 0.7142);
    assert.equal(res.modelBreakdown[0]?.cacheHitRatio, 0.7142);
    assert.equal(res.modelTrendSeries.models[0]?.cacheHitByBucket[0], 0.7142);
  });

  it('groups models beyond top 5 into an Other series', () => {
    const rows: UsageLedgerRecord[] = Array.from({ length: 7 }, (_, i) => row({
      id: `u${i}`, modelId: `model-${i}`, costUsd: (i + 1) * 0.1, totalTokens: 1000,
    }));
    const models: FinOpsModelBreakdownRow[] = rows.map((r) => ({
      provider: r.provider, modelId: r.modelId,
      turns: 1, inputTokens: 1000, outputTokens: 0, cachedReadTokens: 0, reasoningTokens: 0,
      totalTokens: 1000, inputCostUsd: r.costUsd, outputCostUsd: 0, totalSpendUsd: r.costUsd,
    }));
    const res = buildFinOpsAnalytics({ usageRows: rows, modelBreakdown: models, timeframe: '7d' });
    assert.equal(res.modelTrendSeries.models.length, 6); // top 5 + Other
    assert.equal(res.modelTrendSeries.models[5]?.modelId, 'Other');
  });

  it('fills missing intermediate dates with 0 spend/tokens and null cacheHitByBucket', () => {
    const sparseRows: UsageLedgerRecord[] = [
      row({ id: 'd1', timestamp: '2026-12-18T10:00:00Z', dateDay: '2026-12-18', costUsd: 0.2, totalTokens: 1000, inputTokens: 800, cachedReadTokens: 200 }),
      row({ id: 'd2', timestamp: '2026-12-20T10:00:00Z', dateDay: '2026-12-20', costUsd: 0.4, totalTokens: 2000, inputTokens: 1000, cachedReadTokens: 1000 }),
    ];
    const baseModels: FinOpsModelBreakdownRow[] = [{
      provider: 'anthropic', modelId: 'claude-3-5-sonnet-20241022',
      turns: 2, inputTokens: 1800, outputTokens: 0, cachedReadTokens: 1200, reasoningTokens: 0,
      totalTokens: 3000, inputCostUsd: 0.6, outputCostUsd: 0, totalSpendUsd: 0.6,
    }];
    const res = buildFinOpsAnalytics({ usageRows: sparseRows, modelBreakdown: baseModels, timeframe: '7d' });
    assert.deepEqual(res.modelTrendSeries.labels, ['2026-12-18', '2026-12-19', '2026-12-20']);
    assert.equal(res.tokenStackSeries[1]?.label, '2026-12-19');
    assert.equal(res.tokenStackSeries[1]?.totalTokens, 0);
    const m = res.modelTrendSeries.models[0]!;
    assert.deepEqual(m.spendByBucket, [0.2, 0, 0.4]);
    assert.deepEqual(m.tokensByBucket, [1000, 0, 2000]);
    assert.deepEqual(m.cacheHitByBucket, [0.2, null, 0.5]);
  });

  it('computes nearest-rank p95LatencyMs so small samples report the upper tail', () => {
    const rows: UsageLedgerRecord[] = [
      row({ id: 'p1', latencyMs: 12 }),
      row({ id: 'p2', latencyMs: 1420 }),
    ];
    const baseModels: FinOpsModelBreakdownRow[] = [{
      provider: 'anthropic', modelId: 'claude-3-5-sonnet-20241022',
      turns: 2, inputTokens: 200, outputTokens: 200, cachedReadTokens: 0, reasoningTokens: 0,
      totalTokens: 400, inputCostUsd: 0.01, outputCostUsd: 0.01, totalSpendUsd: 0.02,
    }];
    const res = buildFinOpsAnalytics({ usageRows: rows, modelBreakdown: baseModels, timeframe: '7d' });
    assert.equal(res.modelBreakdown[0]?.avgLatencyMs, 716);
    assert.equal(res.modelBreakdown[0]?.p95LatencyMs, 1420);
  });
});
