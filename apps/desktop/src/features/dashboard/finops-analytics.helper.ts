/**
 * @fileoverview Advanced FinOps analytics helper computing cache efficiency,
 * time-bucketed stacked token series, per-model trend series, and latency/cost insights (MX-131).
 */
import type { ProviderId, UsageLedgerRecord } from '../../../../../packages/shared-types/src/index.ts';
import { MeteringCoordinator, type ModelPricing } from '../../../../../packages/metering/src/index.ts';
import type {
  FinOpsCacheSummary,
  FinOpsModelBreakdownRow,
  FinOpsModelTrendSeries,
  FinOpsTokenStackBucket,
} from '../../ipc/finops-contracts.ts';
import type { FinOpsTimeframe } from '../../ipc/harness-contracts.ts';

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;
const round4 = (v: number): number => Math.round(v * 1e4) / 1e4;
const MAX_TREND_MODELS = 5;

function bucketKeyForRow(row: UsageLedgerRecord, timeframe?: FinOpsTimeframe, tzOffsetMinutes = 0): string {
  const hourly = timeframe === 'live' || timeframe === 'today';
  const liveCrossDay = timeframe === 'live';
  const shiftMs = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes * 60_000 : 0;
  const parsedMs = row.timestamp ? Date.parse(row.timestamp) : NaN;
  const shiftedIso = Number.isFinite(parsedMs) ? new Date(parsedMs - shiftMs).toISOString() : null;
  const day = shiftedIso ? shiftedIso.slice(0, 10) : (row.dateDay || '1970-01-01');
  const hour = shiftedIso ? shiftedIso.slice(11, 13) : (row.timestamp?.slice(11, 13) || '00');
  return liveCrossDay ? `${day}T${hour}:00` : hourly ? `${hour}:00` : day;
}

function fillContinuousBucketKeys(sortedKeys: string[], timeframe?: FinOpsTimeframe): string[] {
  if (sortedKeys.length < 2) return sortedKeys;
  const first = sortedKeys[0]!;
  const last = sortedKeys[sortedKeys.length - 1]!;
  if (timeframe === 'live') {
    const startMs = Date.parse(`${first}:00Z`);
    const endMs = Date.parse(`${last}:00Z`);
    const hours = Math.round((endMs - startMs) / 3_600_000);
    if (Number.isFinite(hours) && hours >= 1 && hours <= 48) {
      return Array.from({ length: hours + 1 }, (_, i) => `${new Date(startMs + i * 3_600_000).toISOString().slice(0, 13)}:00`);
    }
    return sortedKeys;
  }
  if (timeframe === 'today') {
    const fm = /^(\d{2}):00$/.exec(first);
    const lm = /^(\d{2}):00$/.exec(last);
    if (fm && lm) {
      const sh = Number(fm[1]), eh = Number(lm[1]);
      if (sh >= 0 && eh <= 23 && eh > sh) {
        return Array.from({ length: eh - sh + 1 }, (_, i) => `${String(sh + i).padStart(2, '0')}:00`);
      }
    }
    return sortedKeys;
  }
  const startMs = Date.parse(`${first}T00:00:00Z`);
  const endMs = Date.parse(`${last}T00:00:00Z`);
  const days = Math.round((endMs - startMs) / 86_400_000);
  if (Number.isFinite(days) && days >= 1 && days <= 366) {
    return Array.from({ length: days + 1 }, (_, i) => new Date(startMs + i * 86_400_000).toISOString().slice(0, 10));
  }
  return sortedKeys;
}

function p95(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return Math.round(sorted[idx]!);
}

/** Computes `cacheSummary`, `tokenStackSeries`, `modelTrendSeries`, and enriches `modelBreakdown`. */
export function buildFinOpsAnalytics(params: {
  usageRows: UsageLedgerRecord[];
  modelBreakdown: FinOpsModelBreakdownRow[];
  timeframe?: FinOpsTimeframe;
  tzOffsetMinutes?: number;
  customPricingCatalog?: Record<string, ModelPricing>;
}): {
  cacheSummary: FinOpsCacheSummary;
  tokenStackSeries: FinOpsTokenStackBucket[];
  modelTrendSeries: FinOpsModelTrendSeries;
  modelBreakdown: FinOpsModelBreakdownRow[];
} {
  const { usageRows, timeframe, tzOffsetMinutes = 0, customPricingCatalog } = params;
  const metering = new MeteringCoordinator(customPricingCatalog);
  const eff = metering.summarizeCacheEfficiency(usageRows);
  const cacheSummary: FinOpsCacheSummary = {
    totalInputTokens: eff.totalInputTokens,
    totalCachedReadTokens: eff.totalCachedReadTokens,
    totalCachedWriteTokens: eff.totalCachedWriteTokens,
    uncachedInputTokens: eff.totalInputTokens,
    cacheHitRatio: round4(eff.cacheHitRatio),
    estimatedSavingsUsd: round6(eff.estimatedSavingsUsd),
  };

  // Group rows by model for cache/latency/dead-end enrichment
  const byModel = new Map<string, UsageLedgerRecord[]>();
  const stackBuckets = new Map<string, FinOpsTokenStackBucket>();
  for (const row of usageRows) {
    const mk = `${row.provider}::${row.modelId}`;
    const list = byModel.get(mk) ?? [];
    list.push(row);
    byModel.set(mk, list);

    const key = bucketKeyForRow(row, timeframe, tzOffsetMinutes);
    const b = stackBuckets.get(key) ?? {
      label: key, inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0,
      outputTokens: 0, reasoningTokens: 0, totalTokens: 0,
    };
    b.inputTokens += Math.max(0, row.inputTokens);
    b.cachedReadTokens += Math.max(0, row.cachedReadTokens);
    b.cachedWriteTokens += Math.max(0, row.cachedWriteTokens);
    b.outputTokens += Math.max(0, row.outputTokens);
    b.reasoningTokens += Math.max(0, row.reasoningTokens);
    b.totalTokens += Math.max(0, row.totalTokens);
    stackBuckets.set(key, b);
  }

  const rawSortedKeys = Array.from(stackBuckets.keys()).sort((a, b) => a.localeCompare(b));
  const sortedKeys = fillContinuousBucketKeys(rawSortedKeys, timeframe);
  const emptyBucket = (key: string): FinOpsTokenStackBucket => ({
    label: key, inputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0,
    outputTokens: 0, reasoningTokens: 0, totalTokens: 0,
  });
  const multiDay = timeframe === 'live' && new Set(sortedKeys.map((k) => k.slice(0, 10))).size > 1;
  const formatLbl = (k: string) => (timeframe === 'live' ? (multiDay ? `${k.slice(5, 10)} ${k.slice(11)}` : k.slice(11)) : k);

  const tokenStackSeries: FinOpsTokenStackBucket[] = sortedKeys.map((k) => ({
    ...(stackBuckets.get(k) ?? emptyBucket(k)),
    label: formatLbl(k),
  }));

  // Enrich model breakdown rows
  const enrichedModels: FinOpsModelBreakdownRow[] = params.modelBreakdown.map((m) => {
    const rows = byModel.get(`${m.provider}::${m.modelId}`) ?? [];
    const mEff = metering.summarizeCacheEfficiency(rows);
    const latencies = rows.map((r) => Math.max(0, r.latencyMs || 0)).filter((v) => v > 0);
    const avgLatencyMs = latencies.length ? Math.round(latencies.reduce((s, v) => s + v, 0) / latencies.length) : 0;
    const deadEndSpendUsd = round6(rows.reduce((s, r) => s + (r.wasDeadEnd ? Math.max(0, r.costUsd) : 0), 0));
    const costPer1kTokensUsd = m.totalTokens > 0 ? round6((m.totalSpendUsd / m.totalTokens) * 1000) : 0;
    return {
      ...m,
      cachedWriteTokens: mEff.totalCachedWriteTokens,
      cacheHitRatio: round4(mEff.cacheHitRatio),
      estimatedCacheSavingsUsd: round6(mEff.estimatedSavingsUsd),
      avgLatencyMs,
      p95LatencyMs: p95(latencies),
      costPer1kTokensUsd,
      deadEndSpendUsd,
    };
  });

  // Top-5 models + Other trend series
  const sortedModels = [...enrichedModels].sort((a, b) => b.totalSpendUsd - a.totalSpendUsd);
  const topIds = new Set(sortedModels.slice(0, MAX_TREND_MODELS).map((m) => `${m.provider}::${m.modelId}`));
  const hasOther = sortedModels.length > MAX_TREND_MODELS;
  const keyIndex = new Map(sortedKeys.map((k, i) => [k, i]));
  const bucketCount = sortedKeys.length;

  const seriesMap = new Map<string, {
    modelId: string; provider: ProviderId;
    spendByBucket: number[]; tokensByBucket: number[];
    inByBucket: number[]; cReadByBucket: number[]; totalSpendUsd: number;
  }>();
  const ensureSeries = (id: string, modelId: string, provider: ProviderId) => {
    let s = seriesMap.get(id);
    if (!s) {
      s = {
        modelId, provider,
        spendByBucket: new Array(bucketCount).fill(0),
        tokensByBucket: new Array(bucketCount).fill(0),
        inByBucket: new Array(bucketCount).fill(0),
        cReadByBucket: new Array(bucketCount).fill(0),
        totalSpendUsd: 0,
      };
      seriesMap.set(id, s);
    }
    return s;
  };

  for (const row of usageRows) {
    const idx = keyIndex.get(bucketKeyForRow(row, timeframe, tzOffsetMinutes));
    if (idx === undefined) continue;
    const mk = `${row.provider}::${row.modelId}`;
    const s = topIds.has(mk) ? ensureSeries(mk, row.modelId, row.provider) : ensureSeries('other', 'Other', 'openrouter');
    s.spendByBucket[idx]! += Math.max(0, row.costUsd);
    s.tokensByBucket[idx]! += Math.max(0, row.totalTokens);
    s.inByBucket[idx]! += Math.max(0, row.inputTokens) + Math.max(0, row.cachedReadTokens) + Math.max(0, row.cachedWriteTokens);
    s.cReadByBucket[idx]! += Math.max(0, row.cachedReadTokens);
    s.totalSpendUsd += Math.max(0, row.costUsd);
  }

  const models = Array.from(seriesMap.values())
    .sort((a, b) => (a.modelId === 'Other' ? 1 : b.modelId === 'Other' ? -1 : b.totalSpendUsd - a.totalSpendUsd))
    .filter((s) => s.modelId !== 'Other' || hasOther)
    .map((s) => ({
      modelId: s.modelId,
      provider: s.provider,
      spendByBucket: s.spendByBucket.map(round6),
      tokensByBucket: s.tokensByBucket,
      cacheHitByBucket: s.inByBucket.map((inp, i) => (inp > 0 ? round4((s.cReadByBucket[i] ?? 0) / inp) : null)),
      totalSpendUsd: round6(s.totalSpendUsd),
    }));

  return {
    cacheSummary,
    tokenStackSeries,
    modelTrendSeries: { labels: sortedKeys.map(formatLbl), models },
    modelBreakdown: enrichedModels,
  };
}
