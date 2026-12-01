/**
 * @fileoverview Shared FinOps breakdown row contracts for provider, model,
 * project, and impromptu cost/token analytics (`apps/desktop`).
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

/** Model-level FinOps breakdown row. */
export interface FinOpsModelBreakdownRow extends FinOpsUsageMetrics {
  provider: ProviderId;
  modelId: string;
}

/** Project-level FinOps breakdown row. */
export interface FinOpsProjectBreakdownRow extends FinOpsUsageMetrics {
  projectId: string;
  projectName: string;
  workspaceDir: string;
  deadEndUsd: number;
}

/** Impromptu conversation FinOps breakdown row. */
export interface FinOpsImpromptuBreakdownRow extends FinOpsUsageMetrics {
  conversationId: string;
  conversationTitle: string;
  provider: ProviderId;
  modelId: string;
}
