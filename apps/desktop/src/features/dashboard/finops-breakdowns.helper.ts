/**
 * @fileoverview FinOps breakdown aggregators for providers, models, registered
 * projects, and quick chat conversations (`apps/desktop`).
 */

import type { ProviderId, UsageLedgerRecord } from '../../../../../packages/shared-types/src/index.ts';
import type {
  FinOpsModelBreakdownRow,
  FinOpsProjectBreakdownRow,
  FinOpsProviderBreakdownRow,
  FinOpsQuickChatBreakdownRow,
  FinOpsUsageMetrics,
} from '../../ipc/finops-contracts.ts';
import type { FinOpsTimeframe } from '../../ipc/harness-contracts.ts';
import type { QuickChatUsageRecord } from '../../server/registry/quick-chat-usage-ledger.ts';
import { filterUsageAndSpansByTimeframe } from './finops-timeframe.ts';

/** Quick Chat usage record input for FinOps breakdown aggregation. */
export type QuickChatUsageInput = QuickChatUsageRecord;

/** Project usage group input for cross-project FinOps breakdown aggregation. */
export interface ProjectUsageGroupInput {
  projectId: string;
  projectName: string;
  workspaceDir: string;
  usageRows: UsageLedgerRecord[];
}

function roundMetric(value: number): number {
  return Math.round(value * 1e10) / 1e10;
}

function emptyMetrics(): FinOpsUsageMetrics {
  return {
    turns: 0, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0,
    reasoningTokens: 0, totalTokens: 0, inputCostUsd: 0, outputCostUsd: 0, totalSpendUsd: 0,
  };
}

function addRowToMetrics(target: FinOpsUsageMetrics, row: {
  inputTokens: number; outputTokens: number; cachedReadTokens: number; reasoningTokens: number;
  totalTokens: number; inputCostUsd?: number; outputCostUsd?: number; costUsd: number;
}): void {
  target.turns += 1;
  target.inputTokens += Math.max(0, row.inputTokens);
  target.outputTokens += Math.max(0, row.outputTokens);
  target.cachedReadTokens += Math.max(0, row.cachedReadTokens);
  target.reasoningTokens += Math.max(0, row.reasoningTokens);
  target.totalTokens += Math.max(0, row.totalTokens);
  target.inputCostUsd += Math.max(0, row.inputCostUsd ?? 0);
  target.outputCostUsd += Math.max(0, row.outputCostUsd ?? 0);
  target.totalSpendUsd += Math.max(0, row.costUsd);
}

function finalizeMetrics<T extends FinOpsUsageMetrics>(m: T): T {
  return {
    ...m,
    inputCostUsd: roundMetric(m.inputCostUsd),
    outputCostUsd: roundMetric(m.outputCostUsd),
    totalSpendUsd: roundMetric(m.totalSpendUsd),
  };
}

/** Projects a {@link QuickChatUsageRecord} into a synthetic {@link UsageLedgerRecord}. */
export function toSyntheticUsageRow(r: QuickChatUsageInput): UsageLedgerRecord {
  return {
    id: r.id, projectId: 'quick_chat', conversationNodeId: r.conversationId, apiKeyId: r.apiKeyId,
    provider: r.provider, requestedModelId: r.requestedModelId, modelId: r.modelId,
    wasModelSwapped: r.requestedModelId !== r.modelId, role: 'planner',
    inputTokens: r.inputTokens, outputTokens: r.outputTokens,
    cachedReadTokens: r.cachedReadTokens, cachedWriteTokens: r.cachedWriteTokens,
    reasoningTokens: r.reasoningTokens, totalTokens: r.totalTokens,
    inputCostUsd: r.inputCostUsd, outputCostUsd: r.outputCostUsd, costUsd: r.costUsd,
    latencyMs: r.latencyMs, wasDeadEnd: r.wasDeadEnd,
    timestamp: r.timestamp, dateDay: r.dateDay, dateMonth: r.dateMonth,
  };
}

/** Aggregates scoped usage by provider with daily/monthly totals from `allRows`. */
export function buildProviderBreakdown(
  allRows: UsageLedgerRecord[],
  scopedRows: UsageLedgerRecord[],
  dateDay: string,
  dateMonth: string,
): FinOpsProviderBreakdownRow[] {
  const periods = new Map<ProviderId, { dailySpendUsd: number; monthlySpendUsd: number; dailyTokens: number; monthlyTokens: number }>();
  for (const row of allRows) {
    const cost = Math.max(0, row.costUsd), tokens = Math.max(0, row.totalTokens);
    const p = periods.get(row.provider) ?? { dailySpendUsd: 0, monthlySpendUsd: 0, dailyTokens: 0, monthlyTokens: 0 };
    if (row.dateDay === dateDay) { p.dailySpendUsd += cost; p.dailyTokens += tokens; }
    if (row.dateMonth === dateMonth) { p.monthlySpendUsd += cost; p.monthlyTokens += tokens; }
    periods.set(row.provider, p);
  }
  const byProvider = new Map<ProviderId, FinOpsUsageMetrics>();
  for (const row of scopedRows) {
    const cur = byProvider.get(row.provider) ?? emptyMetrics();
    addRowToMetrics(cur, row);
    byProvider.set(row.provider, cur);
  }
  return Array.from(byProvider.entries())
    .map(([provider, metrics]) => {
      const p = periods.get(provider) ?? { dailySpendUsd: 0, monthlySpendUsd: 0, dailyTokens: 0, monthlyTokens: 0 };
      return finalizeMetrics({
        provider, ...metrics,
        dailySpendUsd: roundMetric(p.dailySpendUsd), monthlySpendUsd: roundMetric(p.monthlySpendUsd),
        dailyTokens: p.dailyTokens, monthlyTokens: p.monthlyTokens,
      });
    })
    .sort((a, b) => (b.totalTokens !== a.totalTokens ? b.totalTokens - a.totalTokens : b.totalSpendUsd !== a.totalSpendUsd ? b.totalSpendUsd - a.totalSpendUsd : a.provider.localeCompare(b.provider)));
}

/** Aggregates scoped usage rows by `provider::modelId`. */
export function buildModelBreakdown(scopedRows: UsageLedgerRecord[]): FinOpsModelBreakdownRow[] {
  const byModel = new Map<string, FinOpsModelBreakdownRow>();
  for (const row of scopedRows) {
    const key = `${row.provider}::${row.modelId}`;
    const cur = byModel.get(key) ?? { provider: row.provider, modelId: row.modelId, ...emptyMetrics() };
    addRowToMetrics(cur, row);
    byModel.set(key, cur);
  }
  return Array.from(byModel.values())
    .map(finalizeMetrics)
    .sort((a, b) => (b.totalTokens !== a.totalTokens ? b.totalTokens - a.totalTokens : b.totalSpendUsd !== a.totalSpendUsd ? b.totalSpendUsd - a.totalSpendUsd : a.modelId.localeCompare(b.modelId)));
}

/** Aggregates timeframe-scoped usage across registered projects (`turns > 0`). */
export function buildProjectBreakdown(
  groups: ProjectUsageGroupInput[],
  dateDay: string,
  dateMonth: string,
  timeframe?: FinOpsTimeframe,
  nowIso?: string,
): FinOpsProjectBreakdownRow[] {
  const rows: FinOpsProjectBreakdownRow[] = [];
  for (const g of groups) {
    const scoped = filterUsageAndSpansByTimeframe(g.usageRows, [], dateDay, dateMonth, timeframe, nowIso).usageRows;
    if (scoped.length === 0) continue;
    const metrics = emptyMetrics();
    let deadEndUsd = 0;
    for (const r of scoped) {
      addRowToMetrics(metrics, r);
      if (r.wasDeadEnd) deadEndUsd += Math.max(0, r.costUsd);
    }
    rows.push(finalizeMetrics({ projectId: g.projectId, projectName: g.projectName, workspaceDir: g.workspaceDir, ...metrics, deadEndUsd: roundMetric(deadEndUsd) }));
  }
  return rows.sort((a, b) => (b.totalSpendUsd !== a.totalSpendUsd ? b.totalSpendUsd - a.totalSpendUsd : b.totalTokens !== a.totalTokens ? b.totalTokens - a.totalTokens : a.projectName.localeCompare(b.projectName)));
}

/** Aggregates scoped quick chat usage rows by `conversationId::provider::modelId`. */
export function buildQuickChatBreakdown(scopedQuickChat: QuickChatUsageInput[]): FinOpsQuickChatBreakdownRow[] {
  const byConv = new Map<string, FinOpsQuickChatBreakdownRow>();
  for (const r of scopedQuickChat) {
    const key = `${r.conversationId}::${r.provider}::${r.modelId}`;
    const cur = byConv.get(key) ?? { conversationId: r.conversationId, conversationTitle: r.conversationTitle, provider: r.provider, modelId: r.modelId, ...emptyMetrics() };
    if (!cur.conversationTitle && r.conversationTitle) cur.conversationTitle = r.conversationTitle;
    addRowToMetrics(cur, r);
    byConv.set(key, cur);
  }
  return Array.from(byConv.values())
    .map(finalizeMetrics)
    .sort((a, b) => (b.totalTokens !== a.totalTokens ? b.totalTokens - a.totalTokens : b.totalSpendUsd !== a.totalSpendUsd ? b.totalSpendUsd - a.totalSpendUsd : a.conversationTitle.localeCompare(b.conversationTitle)));
}
