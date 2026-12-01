/**
 * @fileoverview Code Survival ROI calculator joining usage ledger spend against VCS provenance spans.
 * Computes per-model survival rate, cost per surviving line, and dead-end branch waste ratio.
 */

import type {
  CodeSurvivalRoiReport,
  ProvenanceSpanRecord,
  UsageLedgerRecord,
} from '../../shared-types/src/index.ts';
import { deduplicateActiveSpanLines } from './span-dedup.ts';

/** Mutable per-model accumulator used during ROI aggregation. */
interface ModelRoiAccumulator {
  totalSpendUsd: number;
  deadEndSpendUsd: number;
  totalTokens: number;
  totalGeneratedLines: number;
  survivingLines: number;
}

/** Returns an existing accumulator for `modelId` or initializes a zeroed entry. */
function getOrCreateBucket(
  buckets: Map<string, ModelRoiAccumulator>,
  modelId: string,
): ModelRoiAccumulator {
  let bucket = buckets.get(modelId);
  if (!bucket) {
    bucket = {
      totalSpendUsd: 0,
      deadEndSpendUsd: 0,
      totalTokens: 0,
      totalGeneratedLines: 0,
      survivingLines: 0,
    };
    buckets.set(modelId, bucket);
  }
  return bucket;
}

/** Rounds a floating-point USD or ratio metric to 10 decimal places to prevent drift. */
function roundMetric(value: number): number {
  return Math.round(value * 1e10) / 1e10;
}

/**
 * Joins atomic usage ledger records with provenance spans to evaluate Code Survival ROI per resolved model.
 *
 * @param usageRows - Usage ledger rows recording token consumption, USD spend, and dead-end status.
 * @param spans - Provenance spans attributing generated lines and lifecycle status (`DIRTY`, `COMMITTED`, `OVERWRITTEN`, `REVERTED`).
 * @returns Per-model `CodeSurvivalRoiReport` entries sorted by descending `totalSpendUsd`.
 */
export function computeCodeSurvivalRoi(
  usageRows: UsageLedgerRecord[],
  spans: ProvenanceSpanRecord[],
): CodeSurvivalRoiReport[] {
  const buckets = new Map<string, ModelRoiAccumulator>();

  for (const row of usageRows) {
    const bucket = getOrCreateBucket(buckets, row.modelId);
    const spend = Math.max(0, row.costUsd);
    bucket.totalSpendUsd += spend;
    bucket.totalTokens += Math.max(0, row.totalTokens);
    if (row.wasDeadEnd) {
      bucket.deadEndSpendUsd += spend;
    }
  }

  const llmSpans = spans.filter((span) => span.authorType === 'LLM' && Boolean(span.modelId));
  for (const span of llmSpans) {
    const lineCount = Math.max(0, span.endLine - span.startLine + 1);
    if (lineCount === 0) {
      continue;
    }
    const bucket = getOrCreateBucket(buckets, span.modelId!);
    bucket.totalGeneratedLines += lineCount;
  }

  for (const { span, ownedLines } of deduplicateActiveSpanLines(llmSpans)) {
    if (ownedLines === 0 || !span.modelId) {
      continue;
    }
    const bucket = getOrCreateBucket(buckets, span.modelId);
    bucket.survivingLines += ownedLines;
  }

  const reports: CodeSurvivalRoiReport[] = [];
  for (const [modelId, bucket] of buckets.entries()) {
    const totalSpendUsd = roundMetric(bucket.totalSpendUsd);
    const survivalRate =
      bucket.totalGeneratedLines > 0
        ? roundMetric(bucket.survivingLines / bucket.totalGeneratedLines)
        : 0;
    const costPerSurvivingLineUsd =
      bucket.survivingLines > 0 ? roundMetric(totalSpendUsd / bucket.survivingLines) : null;
    const deadEndWasteRatio =
      totalSpendUsd > 0 ? Math.min(1, roundMetric(bucket.deadEndSpendUsd / totalSpendUsd)) : 0;

    reports.push({
      modelId,
      totalSpendUsd,
      totalTokens: bucket.totalTokens,
      totalGeneratedLines: bucket.totalGeneratedLines,
      survivingLines: bucket.survivingLines,
      survivalRate,
      costPerSurvivingLineUsd,
      deadEndWasteRatio,
    });
  }

  reports.sort((a, b) => {
    if (b.totalSpendUsd !== a.totalSpendUsd) {
      return b.totalSpendUsd - a.totalSpendUsd;
    }
    return a.modelId.localeCompare(b.modelId);
  });

  return reports;
}
