/**
 * @fileoverview FinOps Metering, API Key Quota Command Center, Token Breakdown,
 * and Code Survival ROI dashboard view-model builder (`apps/desktop`).
 */

import type { ApiKeyRecord, ProvenanceSpanRecord, UsageLedgerRecord } from '../../../../../packages/shared-types/src/index.ts';
import { computeCodeSurvivalRoi, evaluateKeyQuota, getModelPricing, type ModelPricing } from '../../../../../packages/metering/src/index.ts';
import type { FinOpsTimeframe } from '../../ipc/harness-contracts.ts';
import type { FinOpsDashboardPayload, FinOpsKeyCardView, MaskedApiKeyView } from '../../ipc/ipc-contracts.ts';
import { buildFinOpsSpendSeries, filterUsageAndSpansByTimeframe } from './finops-timeframe.ts';
import { buildFinOpsAnalytics } from './finops-analytics.helper.ts';
import {
  buildModelBreakdown,
  buildProjectBreakdown,
  buildProviderBreakdown,
  buildQuickChatBreakdown,
  toSyntheticUsageRow,
  type ProjectUsageGroupInput,
  type QuickChatUsageInput,
} from './finops-breakdowns.helper.ts';

/** Input snapshot required to build the FinOps and Metering dashboard payload. */
export interface BuildFinOpsDashboardInput {
  keys: ApiKeyRecord[];
  usageRows: UsageLedgerRecord[];
  provenanceSpans: ProvenanceSpanRecord[];
  dateDay: string;
  dateMonth: string;
  rolling7DayDailyAvgByKey?: Record<string, number>;
  timeframe?: FinOpsTimeframe;
  nowIso?: string;
  quickChatSummary?: { spendUsd: number; tokens: number };
  quickChatUsageRows?: QuickChatUsageInput[];
  // DEV_COMPAT(MX-141): remove legacy impromptuSummary / impromptuUsageRows before v1.0.0 release
  impromptuSummary?: { spendUsd: number; tokens: number };
  impromptuUsageRows?: QuickChatUsageInput[];
  projectUsageGroups?: ProjectUsageGroupInput[];
  nodeTitlesById?: Record<string, string>;
  customPricingCatalog?: Record<string, ModelPricing>;
}

interface KeyUsageAccumulator {
  dailySpendUsd: number; monthlySpendUsd: number; dailyTokens: number; monthlyTokens: number;
  dailyInputTokens: number; dailyOutputTokens: number; monthlyInputTokens: number; monthlyOutputTokens: number;
  dailyInputCostUsd: number; dailyOutputCostUsd: number; monthlyInputCostUsd: number; monthlyOutputCostUsd: number;
}

interface ConversationSpendAccumulator {
  title: string; spendUsd: number; totalTokens: number; deadEndUsd: number;
  inputTokens: number; outputTokens: number; inputCostUsd: number; outputCostUsd: number;
}

function roundMetric(value: number): number {
  return Math.round(value * 1e10) / 1e10;
}

function emptyKeyAcc(): KeyUsageAccumulator {
  return {
    dailySpendUsd: 0, monthlySpendUsd: 0, dailyTokens: 0, monthlyTokens: 0,
    dailyInputTokens: 0, dailyOutputTokens: 0, monthlyInputTokens: 0, monthlyOutputTokens: 0,
    dailyInputCostUsd: 0, dailyOutputCostUsd: 0, monthlyInputCostUsd: 0, monthlyOutputCostUsd: 0,
  };
}

function toMaskedApiKeyView(record: ApiKeyRecord): MaskedApiKeyView {
  return {
    id: record.id, provider: record.provider, label: record.label, keyHint: record.keyHint, status: record.status,
    ...(record.dailyBudgetUsd !== undefined ? { dailyBudgetUsd: record.dailyBudgetUsd } : {}),
    ...(record.monthlyBudgetUsd !== undefined ? { monthlyBudgetUsd: record.monthlyBudgetUsd } : {}),
    ...(record.remoteCreditLimitUsd !== undefined ? { remoteCreditLimitUsd: record.remoteCreditLimitUsd } : {}),
    ...(record.remoteCreditRemainingUsd !== undefined ? { remoteCreditRemainingUsd: record.remoteCreditRemainingUsd } : {}),
    ...(record.remoteUsageUsd !== undefined ? { remoteUsageUsd: record.remoteUsageUsd } : {}),
    alertThresholdPct: record.alertThresholdPct, hardStopOnLimit: record.hardStopOnLimit, isFreeTier: Boolean(record.isFreeTier), createdAt: record.createdAt,
  };
}

/** Builds the aggregated FinOps dashboard view-model payload for the Electron Renderer. */
export function buildFinOpsDashboardViewModel(input: BuildFinOpsDashboardInput): FinOpsDashboardPayload {
  const qcRowsInput = input.quickChatUsageRows ?? input.impromptuUsageRows;
  const qcSummaryInput = input.quickChatSummary ?? input.impromptuSummary;
  const qcAsUsage = (qcRowsInput ?? []).map(toSyntheticUsageRow);
  const allUsage = [...input.usageRows, ...qcAsUsage];
  const keyBuckets = new Map<string, KeyUsageAccumulator>();
  const keyProviderById = new Map<string, UsageLedgerRecord['provider']>();
  const keyFirstSeenAt = new Map<string, string>();
  for (const row of allUsage) {
    const cost = Math.max(0, row.costUsd), tokens = Math.max(0, row.totalTokens);
    const inTok = Math.max(0, row.inputTokens) + Math.max(0, row.cachedReadTokens) + Math.max(0, row.cachedWriteTokens);
    const outTok = Math.max(0, row.outputTokens) + Math.max(0, row.reasoningTokens);
    const inCost = Math.max(0, row.inputCostUsd ?? 0), outCost = Math.max(0, row.outputCostUsd ?? 0);
    const keyId = row.apiKeyId ?? '';
    if (keyId) {
      if (!keyProviderById.has(keyId) && row.provider) keyProviderById.set(keyId, row.provider);
      if (!keyFirstSeenAt.has(keyId) && row.timestamp) keyFirstSeenAt.set(keyId, row.timestamp);
    }
    const b = keyBuckets.get(keyId) ?? emptyKeyAcc();
    keyBuckets.set(keyId, b);
    if (row.dateDay === input.dateDay) {
      b.dailySpendUsd += cost; b.dailyTokens += tokens;
      b.dailyInputTokens += inTok; b.dailyOutputTokens += outTok;
      b.dailyInputCostUsd += inCost; b.dailyOutputCostUsd += outCost;
    }
    if (row.dateMonth === input.dateMonth) {
      b.monthlySpendUsd += cost; b.monthlyTokens += tokens;
      b.monthlyInputTokens += inTok; b.monthlyOutputTokens += outTok;
      b.monthlyInputCostUsd += inCost; b.monthlyOutputCostUsd += outCost;
    }
  }

  const keyCards: FinOpsKeyCardView[] = input.keys.map((record) => {
    const u = keyBuckets.get(record.id) ?? emptyKeyAcc();
    const keyDaily = roundMetric(u.dailySpendUsd), keyMonthly = roundMetric(u.monthlySpendUsd);
    const quota = evaluateKeyQuota(record, {
      dailySpendUsd: keyDaily, monthlySpendUsd: keyMonthly, dailyTokens: u.dailyTokens, monthlyTokens: u.monthlyTokens,
      rolling7DayDailyAvgUsd: input.rolling7DayDailyAvgByKey?.[record.id] ?? 0,
    });
    return {
      key: toMaskedApiKeyView(record), quota, dailySpendUsd: keyDaily, monthlySpendUsd: keyMonthly,
      dailyTokens: u.dailyTokens, monthlyTokens: u.monthlyTokens,
      dailyInputTokens: u.dailyInputTokens, dailyOutputTokens: u.dailyOutputTokens,
      monthlyInputTokens: u.monthlyInputTokens, monthlyOutputTokens: u.monthlyOutputTokens,
      dailyInputCostUsd: roundMetric(u.dailyInputCostUsd), dailyOutputCostUsd: roundMetric(u.dailyOutputCostUsd),
      monthlyInputCostUsd: roundMetric(u.monthlyInputCostUsd), monthlyOutputCostUsd: roundMetric(u.monthlyOutputCostUsd),
    };
  });

  const knownKeyIds = new Set(input.keys.map((k) => k.id));
  for (const [keyId, u] of keyBuckets) {
    if (!keyId || knownKeyIds.has(keyId)) continue;
    if (u.dailyTokens <= 0 && u.monthlyTokens <= 0 && u.dailySpendUsd <= 0 && u.monthlySpendUsd <= 0) continue;
    const keyDaily = roundMetric(u.dailySpendUsd), keyMonthly = roundMetric(u.monthlySpendUsd);
    const syntheticRecord: ApiKeyRecord = {
      id: keyId,
      provider: keyProviderById.get(keyId) ?? 'openrouter',
      label: 'Removed / Revoked Key',
      keyHint: keyId.length > 8 ? `...${keyId.slice(-8)}` : keyId,
      encryptedKey: '',
      status: 'REVOKED',
      alertThresholdPct: 0.8,
      hardStopOnLimit: false,
      isFreeTier: false,
      createdAt: keyFirstSeenAt.get(keyId) ?? '',
    };
    const quota = evaluateKeyQuota(syntheticRecord, {
      dailySpendUsd: keyDaily, monthlySpendUsd: keyMonthly, dailyTokens: u.dailyTokens, monthlyTokens: u.monthlyTokens,
      rolling7DayDailyAvgUsd: input.rolling7DayDailyAvgByKey?.[keyId] ?? 0,
    });
    keyCards.push({
      key: toMaskedApiKeyView(syntheticRecord), quota, dailySpendUsd: keyDaily, monthlySpendUsd: keyMonthly,
      dailyTokens: u.dailyTokens, monthlyTokens: u.monthlyTokens,
      dailyInputTokens: u.dailyInputTokens, dailyOutputTokens: u.dailyOutputTokens,
      monthlyInputTokens: u.monthlyInputTokens, monthlyOutputTokens: u.monthlyOutputTokens,
      dailyInputCostUsd: roundMetric(u.dailyInputCostUsd), dailyOutputCostUsd: roundMetric(u.dailyOutputCostUsd),
      monthlyInputCostUsd: roundMetric(u.monthlyInputCostUsd), monthlyOutputCostUsd: roundMetric(u.monthlyOutputCostUsd),
      isHistoricalOnly: true,
    });
  }

  const { usageRows: scopedUsage, provenanceSpans: scopedSpans } = input.timeframe
    ? filterUsageAndSpansByTimeframe(input.usageRows, input.provenanceSpans, input.dateDay, input.dateMonth, input.timeframe, input.nowIso, input.tzOffsetMinutes)
    : { usageRows: input.usageRows, provenanceSpans: input.provenanceSpans };
  const scopedQcAsUsage = input.timeframe
    ? filterUsageAndSpansByTimeframe(qcAsUsage, [], input.dateDay, input.dateMonth, input.timeframe, input.nowIso, input.tzOffsetMinutes).usageRows
    : qcAsUsage;
  const scopedQcIds = new Set(scopedQcAsUsage.map((r) => r.id));
  const scopedQc = (qcRowsInput ?? []).filter((r) => scopedQcIds.has(r.id));
  const scopedAllUsage = [...scopedUsage, ...scopedQcAsUsage];

  let dailySpendUsd = 0, monthlySpendUsd = 0, dailyTokens = 0, monthlyTokens = 0;
  let deadEndWasteUsd = 0, inputTokens = 0, outputTokens = 0, cachedReadTokens = 0, cachedWriteTokens = 0, reasoningTokens = 0;
  let inputCostUsd = 0, outputCostUsd = 0, keyedWindowSpendUsd = 0;
  const includeAllScopedMonths = Boolean(input.timeframe);

  for (const row of scopedAllUsage) {
    const cost = Math.max(0, row.costUsd), tokens = Math.max(0, row.totalTokens);
    if (row.dateDay === input.dateDay) { dailySpendUsd += cost; dailyTokens += tokens; }
    if (includeAllScopedMonths || row.dateMonth === input.dateMonth) {
      monthlySpendUsd += cost; monthlyTokens += tokens;
      if (row.apiKeyId) keyedWindowSpendUsd += cost;
      if (row.wasDeadEnd) deadEndWasteUsd += cost;
      inputTokens += Math.max(0, row.inputTokens);
      outputTokens += Math.max(0, row.outputTokens);
      cachedReadTokens += Math.max(0, row.cachedReadTokens);
      cachedWriteTokens += Math.max(0, row.cachedWriteTokens);
      reasoningTokens += Math.max(0, row.reasoningTokens);
      inputCostUsd += Math.max(0, row.inputCostUsd ?? 0);
      outputCostUsd += Math.max(0, row.outputCostUsd ?? 0);
    }
  }

  const convBuckets = new Map<string, ConversationSpendAccumulator>();
  for (const row of scopedUsage) {
    if (!includeAllScopedMonths && row.dateMonth !== input.dateMonth) continue;
    const rawCid = row.conversationNodeId?.trim() || 'unassigned';
    const knownTitle = input.nodeTitlesById?.[rawCid];
    const cid = knownTitle ? rawCid : 'deleted-ephemeral';
    const title = knownTitle ?? 'Deleted / Ephemeral';
    const cb = convBuckets.get(cid) ?? { title, spendUsd: 0, totalTokens: 0, deadEndUsd: 0, inputTokens: 0, outputTokens: 0, inputCostUsd: 0, outputCostUsd: 0 };
    convBuckets.set(cid, cb);
    cb.spendUsd += Math.max(0, row.costUsd); cb.totalTokens += Math.max(0, row.totalTokens);
    if (row.wasDeadEnd) cb.deadEndUsd += Math.max(0, row.costUsd);
    cb.inputTokens += Math.max(0, row.inputTokens) + Math.max(0, row.cachedReadTokens) + Math.max(0, row.cachedWriteTokens);
    cb.outputTokens += Math.max(0, row.outputTokens) + Math.max(0, row.reasoningTokens);
    cb.inputCostUsd += Math.max(0, row.inputCostUsd ?? 0);
    cb.outputCostUsd += Math.max(0, row.outputCostUsd ?? 0);
  }

  const promptTokens = inputTokens + cachedReadTokens + cachedWriteTokens;
  const cacheHitEfficiency = promptTokens > 0 ? roundMetric(cachedReadTokens / promptTokens) : 0;
  const spendByConversation = Array.from(convBuckets.entries())
    .map(([conversationNodeId, s]) => ({
      conversationNodeId, title: s.title, spendUsd: roundMetric(s.spendUsd), totalTokens: s.totalTokens, deadEndUsd: roundMetric(s.deadEndUsd),
      inputTokens: s.inputTokens, outputTokens: s.outputTokens, inputCostUsd: roundMetric(s.inputCostUsd), outputCostUsd: roundMetric(s.outputCostUsd),
    }))
    .sort((a, b) => (b.spendUsd !== a.spendUsd ? b.spendUsd - a.spendUsd : a.title.localeCompare(b.title)));

  const qcTotals = qcRowsInput !== undefined
    ? { spend: roundMetric(scopedQc.reduce((s, r) => s + Math.max(0, r.costUsd), 0)), tokens: scopedQc.reduce((s, r) => s + Math.max(0, r.totalTokens), 0) }
    : qcSummaryInput
      ? { spend: roundMetric(Math.max(0, qcSummaryInput.spendUsd)), tokens: Math.max(0, qcSummaryInput.tokens) }
      : null;
  // DEV_COMPAT(MX-141): drop impromptuSpendUsd/impromptuTokens mirrors before v1.0.0 release
  const quickChatTotals = qcTotals
    ? { quickChatSpendUsd: qcTotals.spend, quickChatTokens: qcTotals.tokens, impromptuSpendUsd: qcTotals.spend, impromptuTokens: qcTotals.tokens }
    : {};
  const quickChatBreakdown = buildQuickChatBreakdown(scopedQc);

  const rawModelBreakdown = buildModelBreakdown(scopedAllUsage);
  const analytics = buildFinOpsAnalytics({
    usageRows: scopedAllUsage,
    modelBreakdown: rawModelBreakdown,
    timeframe: input.timeframe,
    tzOffsetMinutes: input.tzOffsetMinutes,
    customPricingCatalog: input.customPricingCatalog,
  });
  const modelBreakdown = analytics.modelBreakdown;
  return {
    dateDay: input.dateDay, dateMonth: input.dateMonth, ...(input.timeframe !== undefined ? { timeframe: input.timeframe } : {}),
    keyCards,
    totals: {
      dailySpendUsd: roundMetric(dailySpendUsd), monthlySpendUsd: roundMetric(monthlySpendUsd),
      dailyTokens, monthlyTokens, deadEndWasteUsd: roundMetric(deadEndWasteUsd), cacheHitEfficiency,
      keyedWindowSpendUsd: roundMetric(keyedWindowSpendUsd), inputCostUsd: roundMetric(inputCostUsd), outputCostUsd: roundMetric(outputCostUsd), ...quickChatTotals,
    },
    tokenBreakdown: { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, reasoningTokens },
    cacheSummary: analytics.cacheSummary,
    tokenStackSeries: analytics.tokenStackSeries,
    modelTrendSeries: analytics.modelTrendSeries,
    spendByConversation, spendSeries: buildFinOpsSpendSeries(scopedAllUsage, input.timeframe, input.tzOffsetMinutes),
    efficiencyScatter: computeCodeSurvivalRoi(scopedUsage, scopedSpans), providerBreakdown: buildProviderBreakdown(allUsage, scopedAllUsage, input.dateDay, input.dateMonth),
    modelBreakdown, modelPricingByKey: Object.fromEntries(modelBreakdown.map((m) => [`${m.provider}::${m.modelId}`, getModelPricing(m.provider, m.modelId, input.customPricingCatalog)])),
    ...(input.projectUsageGroups ? { projectBreakdown: buildProjectBreakdown(input.projectUsageGroups, input.dateDay, input.dateMonth, input.timeframe, input.nowIso) } : {}),
    quickChatBreakdown,
    // DEV_COMPAT(MX-141): drop legacy impromptuBreakdown mirror before v1.0.0 release
    impromptuBreakdown: quickChatBreakdown,
  };
}
