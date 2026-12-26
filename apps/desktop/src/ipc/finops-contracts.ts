/**
 * @fileoverview Shared FinOps breakdown row contracts for provider, model,
 * project, and quick chat cost/token analytics (`apps/desktop`).
 */

import type { ProviderId } from '../../../../packages/shared-types/src/index.ts';

/** Common usage and cost metrics shared across FinOps breakdown tables. */
export interface FinOpsUsageMetrics {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  inputCostUsd: number;
  outputCostUsd: number;
  totalSpendUsd: number;
}

/** Provider-level FinOps breakdown row. */
export interface FinOpsProviderBreakdownRow extends FinOpsUsageMetrics {
  provider: ProviderId;
  dailySpendUsd: number;
  monthlySpendUsd: number;
  dailyTokens: number;
  monthlyTokens: number;
}

/** Model-level FinOps breakdown row with cache efficiency and latency insights (MX-131). */
export interface FinOpsModelBreakdownRow extends FinOpsUsageMetrics {
  provider: ProviderId;
  modelId: string;
  cachedWriteTokens?: number;
  cacheHitRatio?: number;
  estimatedCacheSavingsUsd?: number;
  avgLatencyMs?: number;
  p95LatencyMs?: number;
  costPer1kTokensUsd?: number;
  deadEndSpendUsd?: number;
}

/** Aggregated prompt-cache efficiency metrics across the scoped FinOps window. */
export interface FinOpsCacheSummary {
  totalInputTokens: number;
  totalCachedReadTokens: number;
  totalCachedWriteTokens: number;
  uncachedInputTokens: number;
  cacheHitRatio: number;
  estimatedSavingsUsd: number;
}

/** Time-bucketed stacked token breakdown across input, cache, output, and reasoning tokens. */
export interface FinOpsTokenStackBucket {
  label: string;
  inputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

/** Multi-series per-model trend aligned to the active timeframe buckets. */
export interface FinOpsModelTrendSeries {
  labels: string[];
  models: Array<{
    modelId: string;
    provider: ProviderId;
    spendByBucket: number[];
    tokensByBucket: number[];
    cacheHitByBucket: Array<number | null>;
    totalSpendUsd: number;
  }>;
}

/** Project-level FinOps breakdown row. */
export interface FinOpsProjectBreakdownRow extends FinOpsUsageMetrics {
  projectId: string;
  projectName: string;
  workspaceDir: string;
  deadEndUsd: number;
}

/** Quick Chat conversation FinOps breakdown row. */
export interface FinOpsQuickChatBreakdownRow extends FinOpsUsageMetrics {
  conversationId: string;
  conversationTitle: string;
  provider: ProviderId;
  modelId: string;
}
// DEV_COMPAT(MX-141): remove FinOpsImpromptuBreakdownRow alias before v1.0.0 release
export type FinOpsImpromptuBreakdownRow = FinOpsQuickChatBreakdownRow;
