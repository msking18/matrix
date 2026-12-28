/**
 * @fileoverview Shared turn token/cost accumulator and ledger recorder for Project DAG,
 * Quick Chat, and Sub-Agent runs (authoritative `totalTokens`, free-tier 0-cost, input/output split).
 */
import type { AgentRole, NormalizedTokenUsage, ProviderId, UsageLedgerRecord } from '../../../../../../packages/shared-types/src/index.ts';
import type { ApiKeysRepository, UsageLedgerRepository } from '../../../../../../packages/storage/src/index.ts';
import { calculateTurnCost, evaluateKeyQuota, getModelPricing, type ModelPricing } from '../../../../../../packages/metering/src/index.ts';
import type { GlobalRegistryService } from '../../registry/global-registry-service.ts';

const LOCAL_PROVIDERS = new Set<ProviderId>(['ollama', 'lm-studio', 'llama-cpp', 'vllm']);
const roundUsd = (v: number | undefined): number => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1e10) / 1e10 : 0);

export interface TurnUsageSample {
  inputTokens: number; outputTokens: number; cachedReadTokens: number; cachedWriteTokens: number; reasoningTokens: number;
}
export interface TurnUsageAccumulator {
  inTok: number; outTok: number; cRead: number; cWrite: number; rTok: number;
  totalTok: number; exactCost: number; cacheDiscountUsd: number; lastGenerationId?: string | null; upstreamProvider?: string | null;
  llmLatencySumMs: number; llmRequestCount: number; resolvedModel: string; samples?: TurnUsageSample[];
}

export interface TurnUsageSummary {
  totalTokens: number; promptTokens: number; completionTokens: number; lastStepPromptTokens: number;
  costUsd: number; inputCostUsd: number; outputCostUsd: number; cacheDiscountUsd: number; resolvedModel: string;
}

export function createUsageAccumulator(requestedModel: string): TurnUsageAccumulator {
  return { inTok: 0, outTok: 0, cRead: 0, cWrite: 0, rTok: 0, totalTok: 0, exactCost: 0, cacheDiscountUsd: 0, lastGenerationId: null, upstreamProvider: null, llmLatencySumMs: 0, llmRequestCount: 0, resolvedModel: requestedModel, samples: [] };
}

export function addUsageSample(acc: TurnUsageAccumulator, usage: Partial<NormalizedTokenUsage>): void {
  const s = {
    inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0,
    cachedReadTokens: usage.cachedReadTokens ?? 0, cachedWriteTokens: usage.cachedWriteTokens ?? 0, reasoningTokens: usage.reasoningTokens ?? 0,
  };
  acc.inTok += s.inputTokens; acc.outTok += s.outputTokens;
  acc.cRead += s.cachedReadTokens; acc.cWrite += s.cachedWriteTokens;
  acc.rTok += s.reasoningTokens; acc.totalTok += usage.totalTokens ?? 0;
  acc.exactCost += usage.exactCostUsd ?? 0;
  acc.cacheDiscountUsd += usage.cacheDiscountUsd ?? 0;
  if (typeof usage.latencyMs === 'number' && Number.isFinite(usage.latencyMs) && usage.latencyMs > 0) {
    acc.llmLatencySumMs += usage.latencyMs;
    acc.llmRequestCount += 1;
  }
  if (usage.providerGenerationId) acc.lastGenerationId = usage.providerGenerationId;
  if (usage.upstreamProviderName && usage.upstreamProviderName !== 'OpenRouter') acc.upstreamProvider = usage.upstreamProviderName;
  (acc.samples ??= []).push(s);
  if (usage.resolvedModelId) acc.resolvedModel = usage.resolvedModelId;
}

/** Returns average per-request LLM latency in ms, falling back to wall-clock duration when unavailable. */
export function resolveAvgLlmLatencyMs(acc: TurnUsageAccumulator, fallbackWallMs: number): number {
  return acc.llmRequestCount > 0
    ? Math.max(1, Math.round(acc.llmLatencySumMs / acc.llmRequestCount))
    : Math.max(1, Math.round(fallbackWallMs));
}

export function hasRecordedUsage(acc: TurnUsageAccumulator): boolean {
  return acc.totalTok > 0 || acc.inTok > 0 || acc.outTok > 0 || acc.cRead > 0 || acc.cWrite > 0 || acc.rTok > 0;
}

export function computeTurnUsageSummary(
  acc: TurnUsageAccumulator,
  opts: { provider: ProviderId; apiKeyId: string | null; keysRepo?: ApiKeysRepository; isFreeTier?: boolean; warningCode?: string; customCatalog?: Record<string, ModelPricing> },
): TurnUsageSummary {
  const totalTokens = acc.totalTok > 0 ? acc.totalTok : (acc.inTok + acc.outTok + acc.cRead + acc.cWrite + acc.rTok);
  const promptTokens = acc.inTok + acc.cRead + acc.cWrite, completionTokens = acc.outTok + acc.rTok;
  const isLocal = LOCAL_PROVIDERS.has(opts.provider);
  const isFreeTier = opts.isFreeTier ?? Boolean(opts.apiKeyId && opts.keysRepo?.getKeyById(opts.apiKeyId)?.isFreeTier);
  const pricing = getModelPricing(opts.provider, acc.resolvedModel, opts.customCatalog);

  let costUsd = 0, inputCostUsd = 0, outputCostUsd = 0, calcDiscount = 0;
  if (!opts.warningCode && !isLocal) {
    const samples = acc.samples && acc.samples.length > 0 ? acc.samples : [{ inputTokens: acc.inTok, outputTokens: acc.outTok, cachedReadTokens: acc.cRead, cachedWriteTokens: acc.cWrite, reasoningTokens: acc.rTok }];
    let calcIn = 0, calcOut = 0, calcTot = 0;
    if (pricing.inputPer1mUsd > 0 || pricing.outputPer1mUsd > 0) {
      for (const sm of samples) {
        const c = calculateTurnCost(sm, pricing, { singleRequest: true });
        calcIn += c.inputCostUsd; calcOut += c.outputCostUsd; calcTot += c.costUsd; calcDiscount += c.cacheDiscountUsd;
      }
    }
    if (acc.exactCost > 0) {
      costUsd = roundUsd(acc.exactCost);
      const ratio = calcTot > 0 ? (calcIn / calcTot) : (totalTokens > 0 ? promptTokens / totalTokens : 0);
      inputCostUsd = roundUsd(acc.exactCost * ratio);
      outputCostUsd = roundUsd(acc.exactCost - inputCostUsd);
    } else if (!isFreeTier && calcTot > 0) {
      costUsd = roundUsd(calcTot); inputCostUsd = roundUsd(calcIn); outputCostUsd = roundUsd(calcOut);
    }
  }
  const cacheDiscountUsd = (acc.cacheDiscountUsd ?? 0) > 0
    ? roundUsd(acc.cacheDiscountUsd)
    : (!opts.warningCode && !isLocal && !isFreeTier && calcDiscount > 0 ? roundUsd(calcDiscount) : 0);
  const lastSample = acc.samples && acc.samples.length > 0 ? acc.samples[acc.samples.length - 1] : null;
  const lastStepPromptTokens = lastSample
    ? (lastSample.inputTokens + lastSample.cachedReadTokens + lastSample.cachedWriteTokens)
    : promptTokens;
  return { totalTokens, promptTokens, completionTokens, lastStepPromptTokens, costUsd, inputCostUsd, outputCostUsd, cacheDiscountUsd, resolvedModel: acc.resolvedModel };
}

export function recordTurnUsageLedger(params: {
  mode: 'project' | 'quick_chat';
  target: { ws: { projectId: string; usageRepo: UsageLedgerRepository } | null; node?: { id: string }; conversationId?: string; title: string; provider: ProviderId; modelId: string };
  turnId: string; apiKeyId: string | null; role: AgentRole; acc: TurnUsageAccumulator;
  summary: TurnUsageSummary; status: string; wasDeadEnd: boolean; latencyMs: number;
  completedAt: string; globalRegistry: GlobalRegistryService;
  eventBus?: { publish(evt: { topic: string; source: string; workspaceId?: string; payload: Record<string, unknown> }): unknown };
}): void {
  const { mode, target, turnId, apiKeyId, role, acc, summary, status, wasDeadEnd, latencyMs, completedAt, globalRegistry, eventBus } = params;
  if (summary.totalTokens <= 0) return;
  const base = {
    timestamp: completedAt, dateDay: completedAt.slice(0, 10), dateMonth: completedAt.slice(0, 7),
    apiKeyId, provider: target.provider, requestedModelId: target.modelId, modelId: summary.resolvedModel,
    providerGenerationId: acc.lastGenerationId ?? null,
    inputTokens: acc.inTok, outputTokens: acc.outTok, cachedReadTokens: acc.cRead, cachedWriteTokens: acc.cWrite,
    reasoningTokens: acc.rTok, totalTokens: summary.totalTokens, inputCostUsd: summary.inputCostUsd,
    outputCostUsd: summary.outputCostUsd, cacheDiscountUsd: summary.cacheDiscountUsd, costUsd: summary.costUsd, latencyMs: resolveAvgLlmLatencyMs(acc, latencyMs), wasDeadEnd,
  };
  if (mode === 'project' && target.ws && target.node) {
    target.ws.usageRepo.recordUsage({
      ...base, id: `use-${turnId}`, projectId: target.ws.projectId,
      conversationNodeId: target.node.id, wasModelSwapped: summary.resolvedModel !== target.modelId, role,
    } satisfies UsageLedgerRecord);
  } else if (mode === 'quick_chat' && target.conversationId) {
    globalRegistry.quickChats.recordUsage({
      ...base, id: `imp-use-${turnId}`, turnId, conversationId: target.conversationId,
      conversationTitle: target.title, status,
    });
  }
  if (apiKeyId && eventBus) {
    try {
      const key = globalRegistry.vault.keysRepo.getKeyById(apiKeyId);
      if (key && target.ws) {
        const totals = target.ws.usageRepo.getKeyPeriodTotals(apiKeyId, base.dateDay, base.dateMonth);
        const quota = evaluateKeyQuota(key, totals);
        if (quota.softAlertTriggered || quota.hardLimitReached) {
          eventBus.publish({
            topic: 'finops.quota_alert',
            source: 'turn-usage-recorder',
            payload: {
              apiKeyId, keyLabel: key.label, provider: key.provider,
              softAlertTriggered: quota.softAlertTriggered, hardLimitReached: quota.hardLimitReached,
              message: quota.reason || `${key.label} spend crossed quota threshold.`,
            },
          });
        }
      }
    } catch { /* non-fatal quota check */ }
  }
}
