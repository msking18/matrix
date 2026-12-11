/**
 * @fileoverview Model pricing catalog and turn cost calculator for Matrix FinOps metering.
 * Supports cloud provider pricing, custom overrides, prompt cache discounts, and zero-cost local runtimes.
 */

import type { ProviderId } from '../../shared-types/src/index.ts';
import { GEMINI_TIERED_CATALOG, resolveEffectiveTierPricing } from './pricing-tiers.ts';

/** Per-million-token USD pricing rates for a single LLM model. */
export interface ModelPricing {
  /** Non-cached input token rate in USD per 1M tokens. */
  inputPer1mUsd: number;
  /** Standard output token rate in USD per 1M tokens. */
  outputPer1mUsd: number;
  /** Prompt cache read token rate in USD per 1M tokens. */
  cachedReadPer1mUsd: number;
  /** Prompt cache write/creation token rate in USD per 1M tokens. */
  cachedWritePer1mUsd: number;
  /** Reasoning/thinking output token rate in USD per 1M tokens. */
  reasoningPer1mUsd: number;
  /** Optional single-request prompt token threshold (e.g. `200000`) for long-context rates. */
  contextThresholdTokens?: number;
  /** Over-threshold input rate in USD per 1M tokens. */
  inputOverThresholdPer1mUsd?: number;
  /** Over-threshold output rate in USD per 1M tokens. */
  outputOverThresholdPer1mUsd?: number;
  /** Over-threshold cached read rate in USD per 1M tokens. */
  cachedReadOverThresholdPer1mUsd?: number;
  /** Over-threshold cached write rate in USD per 1M tokens. */
  cachedWriteOverThresholdPer1mUsd?: number;
  /** Over-threshold reasoning output rate in USD per 1M tokens. */
  reasoningOverThresholdPer1mUsd?: number;
}

/** Local inference providers that always resolve to `$0` token cost. */
const LOCAL_PROVIDERS = new Set<ProviderId>(['ollama', 'lm-studio', 'llama-cpp', 'vllm']);

/** Zero-cost pricing record returned for local runtimes and unknown models. */
const ZERO_PRICING: ModelPricing = {
  inputPer1mUsd: 0,
  outputPer1mUsd: 0,
  cachedReadPer1mUsd: 0,
  cachedWritePer1mUsd: 0,
  reasoningPer1mUsd: 0,
};

/**
 * Default USD per-1M-token pricing catalog for representative Gemini, Anthropic, and OpenAI models.
 */
export const DEFAULT_PRICING_CATALOG: Record<string, ModelPricing> = {
  ...GEMINI_TIERED_CATALOG,
  'claude-fable-5-2': { inputPer1mUsd: 8.0, outputPer1mUsd: 40.0, cachedReadPer1mUsd: 0.2, cachedWritePer1mUsd: 10.0, reasoningPer1mUsd: 40.0 },
  'claude-opus-5-5': { inputPer1mUsd: 4.0, outputPer1mUsd: 20.0, cachedReadPer1mUsd: 0.2, cachedWritePer1mUsd: 5.0, reasoningPer1mUsd: 20.0 },
  'claude-sonnet-5-5': { inputPer1mUsd: 2.0, outputPer1mUsd: 10.0, cachedReadPer1mUsd: 0.1, cachedWritePer1mUsd: 2.5, reasoningPer1mUsd: 10.0 },
  'claude-haiku-5-5': {
    inputPer1mUsd: 0.1, outputPer1mUsd: 0.5, cachedReadPer1mUsd: 0.01, cachedWritePer1mUsd: 0.125, reasoningPer1mUsd: 0.5,
    contextThresholdTokens: 100_000, inputOverThresholdPer1mUsd: 0.5, outputOverThresholdPer1mUsd: 2.5,
    cachedReadOverThresholdPer1mUsd: 0.05, cachedWriteOverThresholdPer1mUsd: 0.625, reasoningOverThresholdPer1mUsd: 2.5,
  },
  'claude-sonnet-4': {
    inputPer1mUsd: 3.0,
    outputPer1mUsd: 15.0,
    cachedReadPer1mUsd: 0.3,
    cachedWritePer1mUsd: 3.75,
    reasoningPer1mUsd: 15.0,
  },
  'claude-opus-4': {
    inputPer1mUsd: 15.0,
    outputPer1mUsd: 75.0,
    cachedReadPer1mUsd: 1.5,
    cachedWritePer1mUsd: 18.75,
    reasoningPer1mUsd: 75.0,
  },
  'gpt-4.1': {
    inputPer1mUsd: 2.0,
    outputPer1mUsd: 8.0,
    cachedReadPer1mUsd: 0.5,
    cachedWritePer1mUsd: 2.0,
    reasoningPer1mUsd: 8.0,
  },
  'o4-mini': {
    inputPer1mUsd: 1.1,
    outputPer1mUsd: 4.4,
    cachedReadPer1mUsd: 0.275,
    cachedWritePer1mUsd: 1.1,
    reasoningPer1mUsd: 4.4,
  },
  'codex-mini': {
    inputPer1mUsd: 1.5,
    outputPer1mUsd: 6.0,
    cachedReadPer1mUsd: 0.375,
    cachedWritePer1mUsd: 1.5,
    reasoningPer1mUsd: 6.0,
  },
  'llama-3.3-70b-versatile': { inputPer1mUsd: 0.59, outputPer1mUsd: 0.79, cachedReadPer1mUsd: 0.295, cachedWritePer1mUsd: 0.59, reasoningPer1mUsd: 0.79 },
  'llama-3.1-8b-instant': { inputPer1mUsd: 0.05, outputPer1mUsd: 0.08, cachedReadPer1mUsd: 0.025, cachedWritePer1mUsd: 0.05, reasoningPer1mUsd: 0.08 },
  'qwen/qwen3-32b': { inputPer1mUsd: 0.29, outputPer1mUsd: 0.59, cachedReadPer1mUsd: 0.145, cachedWritePer1mUsd: 0.29, reasoningPer1mUsd: 0.59 },
  'openai/gpt-oss-120b': { inputPer1mUsd: 0.15, outputPer1mUsd: 0.6, cachedReadPer1mUsd: 0.075, cachedWritePer1mUsd: 0.15, reasoningPer1mUsd: 0.6 },
  'deepseek-chat': { inputPer1mUsd: 0.27, outputPer1mUsd: 1.1, cachedReadPer1mUsd: 0.07, cachedWritePer1mUsd: 0.27, reasoningPer1mUsd: 1.1 },
  'deepseek-reasoner': { inputPer1mUsd: 0.55, outputPer1mUsd: 2.19, cachedReadPer1mUsd: 0.14, cachedWritePer1mUsd: 0.55, reasoningPer1mUsd: 2.19 },
  'grok-3': { inputPer1mUsd: 3.0, outputPer1mUsd: 15.0, cachedReadPer1mUsd: 0.75, cachedWritePer1mUsd: 3.0, reasoningPer1mUsd: 15.0 },
  'grok-3-mini': { inputPer1mUsd: 0.3, outputPer1mUsd: 0.5, cachedReadPer1mUsd: 0.075, cachedWritePer1mUsd: 0.3, reasoningPer1mUsd: 0.5 },
  'codestral-latest': { inputPer1mUsd: 0.3, outputPer1mUsd: 0.9, cachedReadPer1mUsd: 0.3, cachedWritePer1mUsd: 0.3, reasoningPer1mUsd: 0.9 },
  'mistral-large-latest': { inputPer1mUsd: 2.0, outputPer1mUsd: 6.0, cachedReadPer1mUsd: 2.0, cachedWritePer1mUsd: 2.0, reasoningPer1mUsd: 6.0 },
  'llama-3.3-70b': { inputPer1mUsd: 0.85, outputPer1mUsd: 1.2, cachedReadPer1mUsd: 0.85, cachedWritePer1mUsd: 0.85, reasoningPer1mUsd: 1.2 },
  'qwen-3-32b': { inputPer1mUsd: 0.4, outputPer1mUsd: 0.8, cachedReadPer1mUsd: 0.4, cachedWritePer1mUsd: 0.4, reasoningPer1mUsd: 0.8 },
};

/**
 * Resolves pricing for a provider and model ID, returning `$0` rates for local runtimes.
 *
 * @param provider - Canonical provider identifier.
 * @param modelId - Resolved model identifier (optionally vendor-prefixed, e.g. `anthropic/claude-sonnet-4`).
 * @param customCatalog - Optional caller-supplied pricing overrides keyed by model ID.
 * @returns Effective `ModelPricing` rates for the model.
 */
export function getModelPricing(
  provider: ProviderId,
  modelId: string,
  customCatalog?: Record<string, ModelPricing>,
): ModelPricing {
  if (LOCAL_PROVIDERS.has(provider)) {
    return { ...ZERO_PRICING };
  }

  const slashIdx = modelId.lastIndexOf('/');
  const bareModelId = slashIdx >= 0 ? modelId.slice(slashIdx + 1) : modelId;

  const findByPrefix = (cat?: Record<string, ModelPricing>): ModelPricing | undefined => {
    if (!cat) return undefined;
    const key = Object.keys(cat).sort((a, b) => b.length - a.length).find((k) => bareModelId === k || bareModelId.startsWith(`${k}-`));
    return key ? cat[key] : undefined;
  };

  const matched =
    customCatalog?.[modelId] ??
    customCatalog?.[bareModelId] ??
    DEFAULT_PRICING_CATALOG[modelId] ??
    DEFAULT_PRICING_CATALOG[bareModelId] ??
    findByPrefix(customCatalog) ??
    findByPrefix(DEFAULT_PRICING_CATALOG);

  return matched ? { ...matched } : { ...ZERO_PRICING };
}

/** Clamps non-finite or negative token counts to `0`. */
function safeTokens(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

/** Rounds a USD figure to 10 decimal places to prevent floating-point drift. */
function roundUsd(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 1e10) / 1e10 : 0;
}

/**
 * Computes exact USD turn cost across non-cached input, cached read/write, output, and reasoning tokens,
 * along with the USD discount realized from prompt cache hits.
 *
 * @param usage - Token counts for a single turn.
 * @param pricing - Effective per-1M-token USD pricing rates.
 * @returns Total `costUsd` and `cacheDiscountUsd` realized via cached reads.
 */
export function calculateTurnCost(
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
    reasoningTokens?: number;
  },
  pricing: ModelPricing,
  opts?: { singleRequest?: boolean },
): { costUsd: number; inputCostUsd: number; outputCostUsd: number; cacheDiscountUsd: number } {
  const eff = resolveEffectiveTierPricing(usage, pricing, opts?.singleRequest === true);
  const inputTokens = safeTokens(usage.inputTokens);
  const outputTokens = safeTokens(usage.outputTokens);
  const cachedReadTokens = safeTokens(usage.cachedReadTokens);
  const cachedWriteTokens = safeTokens(usage.cachedWriteTokens);
  const reasoningTokens = safeTokens(usage.reasoningTokens);

  const nonCachedInputCost = (inputTokens / 1_000_000) * eff.inputPer1mUsd;
  const cachedReadCost = (cachedReadTokens / 1_000_000) * eff.cachedReadPer1mUsd;
  const cachedWriteCost = (cachedWriteTokens / 1_000_000) * eff.cachedWritePer1mUsd;
  const outputCost = (outputTokens / 1_000_000) * eff.outputPer1mUsd;
  const reasoningCost = (reasoningTokens / 1_000_000) * eff.reasoningPer1mUsd;

  const fullReadPrice = (cachedReadTokens / 1_000_000) * eff.inputPer1mUsd;
  const cacheDiscountUsd = Math.max(0, fullReadPrice - cachedReadCost);
  const inputCostUsd = nonCachedInputCost + cachedReadCost + cachedWriteCost;
  const outputCostUsd = outputCost + reasoningCost;
  const costUsd = inputCostUsd + outputCostUsd;

  return {
    costUsd: roundUsd(costUsd),
    inputCostUsd: roundUsd(inputCostUsd),
    outputCostUsd: roundUsd(outputCostUsd),
    cacheDiscountUsd: roundUsd(cacheDiscountUsd),
  };
}
