/**
 * @fileoverview High-level FinOps coordinator combining pricing lookup, usage ledger record
 * construction, quota circuit breaking, cache efficiency metrics, and Code Survival ROI.
 */

import { randomUUID } from 'node:crypto';
import type {
  AgentRole,
  ApiKeyRecord,
  CodeSurvivalRoiReport,
  NormalizedTokenUsage,
  ProvenanceSpanRecord,
  ProviderId,
  QuotaStatusReport,
  UsageLedgerRecord,
} from '../../shared-types/src/index.ts';
import { calculateTurnCost, getModelPricing } from './pricing-catalog.ts';
import type { ModelPricing } from './pricing-catalog.ts';
import { evaluateKeyQuota } from './quota-evaluator.ts';
import type { UsagePeriodSnapshot } from './quota-evaluator.ts';
import { computeCodeSurvivalRoi } from './survival-roi.ts';

/** Input payload required to construct an atomic `UsageLedgerRecord` from a completed turn. */
export interface BuildUsageLedgerInput {
  /** Optional explicit ledger row ID (defaults to a generated UUID). */
  id?: string;
  /** Optional ISO-8601 UTC timestamp (defaults to current UTC time). */
  timestamp?: string;
  /** Project workspace identifier. */
  projectId: string;
  /** Originating conversation DAG node identifier. */
  conversationNodeId: string;
  /** API key record ID charged for this turn, or `null` for keyless local runtimes. */
  apiKeyId: string | null;
  /** Provider identifier used to execute the turn. */
  provider: ProviderId;
  /** Execution role assigned to the turn. */
  role: AgentRole;
  /** Normalized token and cost telemetry returned by the gateway adapter. */
  usage: NormalizedTokenUsage;
  /** Whether this turn belongs to a reverted dead-end branch (defaults to `false`). */
  wasDeadEnd?: boolean;
}

/** Aggregated prompt-caching utilization and estimated USD savings across ledger rows. */
export interface CacheEfficiencySummary {
  /** Total non-cached input tokens across evaluated rows. */
  totalInputTokens: number;
  /** Total tokens served from prompt cache across evaluated rows. */
  totalCachedReadTokens: number;
  /** Total tokens written into prompt cache across evaluated rows. */
  totalCachedWriteTokens: number;
  /** Ratio (`0.0` to `1.0`) defined as `cachedReadTokens / (inputTokens + cachedReadTokens + cachedWriteTokens)`. */
  cacheHitRatio: number;
  /** Estimated USD saved via prompt cache reads against catalog pricing. */
  estimatedSavingsUsd: number;
}

/** Minimal ledger slice needed to compute aggregate prompt-cache efficiency. */
type CacheMetricsRow = Pick<
  UsageLedgerRecord,
  'provider' | 'modelId' | 'inputTokens' | 'cachedReadTokens' | 'cachedWriteTokens'
> & { inputCostUsd?: number; cacheDiscountUsd?: number };

function inferCacheReadRate(provider: ProviderId, modelId: string): { readRate: number; writeRate: number } {
  const id = modelId.toLowerCase();
  if (id.includes('claude') || provider === 'anthropic') return { readRate: 0.10, writeRate: 1.25 };
  if (id.includes('gemini') || provider === 'gemini') return { readRate: 0.25, writeRate: 1.0 };
  if (id.includes('gpt-4o') || /\bo[134]\b/.test(id)) return { readRate: 0.50, writeRate: 1.0 };
  return { readRate: 0.10, writeRate: 1.0 };
}

/**
 * Coordinates Matrix FinOps metering, quota evaluation, cache efficiency, and Code Survival ROI.
 */
export class MeteringCoordinator {
  private readonly customCatalog: Record<string, ModelPricing>;

  /** Creates a `MeteringCoordinator` with optional custom model pricing overrides. */
  constructor(customCatalog?: Record<string, ModelPricing>) {
    this.customCatalog = customCatalog ?? {};
  }

  /** Resolves effective `ModelPricing` rates for a provider and model (`$0` for local runtimes). */
  getPricing(provider: ProviderId, modelId: string): ModelPricing {
    return getModelPricing(provider, modelId, this.customCatalog);
  }

  /**
   * Builds a normalized `UsageLedgerRecord` from turn telemetry, computing USD cost from
   * catalog pricing whenever `usage.exactCostUsd` is zero or unset for cloud models.
   */
  buildUsageLedgerRecord(input: BuildUsageLedgerInput): UsageLedgerRecord {
    const timestamp = input.timestamp
      ? new Date(input.timestamp).toISOString()
      : new Date().toISOString();
    const { usage } = input;
    const pricing = this.getPricing(input.provider, usage.resolvedModelId);
    const calculated = calculateTurnCost(usage, pricing);
    const costUsd = usage.exactCostUsd > 0 ? usage.exactCostUsd : calculated.costUsd;

    return {
      id: input.id ?? randomUUID(),
      timestamp,
      dateDay: timestamp.slice(0, 10),
      dateMonth: timestamp.slice(0, 7),
      projectId: input.projectId,
      conversationNodeId: input.conversationNodeId,
      apiKeyId: input.apiKeyId,
      provider: input.provider,
      requestedModelId: usage.requestedModelId,
      modelId: usage.resolvedModelId,
      upstreamProvider: usage.upstreamProviderName ?? null,
      providerGenerationId: usage.providerGenerationId ?? null,
      wasModelSwapped: usage.wasProviderSwapped,
      role: input.role,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedReadTokens: usage.cachedReadTokens,
      cachedWriteTokens: usage.cachedWriteTokens,
      reasoningTokens: usage.reasoningTokens,
      totalTokens: usage.totalTokens,
      inputCostUsd: calculated.inputCostUsd,
      outputCostUsd: calculated.outputCostUsd,
      costUsd,
      latencyMs: usage.latencyMs,
      wasDeadEnd: input.wasDeadEnd ?? false,
    };
  }

  /** Evaluates an API key's quota status and circuit-breaker allowance against period usage. */
  evaluateQuota(keyRecord: ApiKeyRecord, period: UsagePeriodSnapshot): QuotaStatusReport {
    return evaluateKeyQuota(keyRecord, period);
  }

  /**
   * Computes aggregate prompt-cache efficiency (`cachedReadTokens / (inputTokens + cachedReadTokens + cachedWriteTokens)`)
   * and estimated USD savings across a set of usage rows.
   */
  summarizeCacheEfficiency(rows: CacheMetricsRow[]): CacheEfficiencySummary {
    let totalInputTokens = 0;
    let totalCachedReadTokens = 0;
    let totalCachedWriteTokens = 0;
    let estimatedSavingsUsd = 0;

    for (const row of rows) {
      const input = Math.max(0, row.inputTokens);
      const cachedRead = Math.max(0, row.cachedReadTokens);
      const cachedWrite = Math.max(0, row.cachedWriteTokens);
      totalInputTokens += input;
      totalCachedReadTokens += cachedRead;
      totalCachedWriteTokens += cachedWrite;

      if (typeof row.cacheDiscountUsd === 'number' && Number.isFinite(row.cacheDiscountUsd) && row.cacheDiscountUsd > 0) {
        estimatedSavingsUsd += row.cacheDiscountUsd;
      } else {
        const pricing = this.getPricing(row.provider, row.modelId);
        const { cacheDiscountUsd } = calculateTurnCost(
          { inputTokens: input, outputTokens: 0, cachedReadTokens: cachedRead, cachedWriteTokens: cachedWrite },
          pricing,
        );
        if (cacheDiscountUsd > 0) {
          estimatedSavingsUsd += cacheDiscountUsd;
        } else if (cachedRead > 0 && typeof row.inputCostUsd === 'number' && row.inputCostUsd > 0) {
          const { readRate, writeRate } = inferCacheReadRate(row.provider, row.modelId);
          const effDenom = input + readRate * cachedRead + writeRate * cachedWrite;
          if (effDenom > 0) {
            const effUnitPrice = row.inputCostUsd / effDenom;
            estimatedSavingsUsd += effUnitPrice * cachedRead * (1 - readRate);
          }
        }
      }
    }

    const totalPromptTokens = totalInputTokens + totalCachedReadTokens + totalCachedWriteTokens;
    return {
      totalInputTokens,
      totalCachedReadTokens,
      totalCachedWriteTokens,
      cacheHitRatio: totalPromptTokens > 0 ? totalCachedReadTokens / totalPromptTokens : 0,
      estimatedSavingsUsd: Math.round(estimatedSavingsUsd * 1e10) / 1e10,
    };
  }

  /** Computes per-model Code Survival ROI reports sorted by descending spend. */
  generateSurvivalRoi(
    usageRows: UsageLedgerRecord[],
    spans: ProvenanceSpanRecord[],
  ): CodeSurvivalRoiReport[] {
    return computeCodeSurvivalRoi(usageRows, spans);
  }
}
