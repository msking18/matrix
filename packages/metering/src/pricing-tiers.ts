/**
 * @fileoverview Tiered >200k context pricing resolution and Gemini 2.5/3/4 rate entries
 * for `@matrix/metering`.
 */
import type { ModelPricing } from './pricing-catalog.ts';

/** Standard prompt token threshold where long-context Gemini Pro/4 tiers apply. */
export const GEMINI_LONG_CONTEXT_THRESHOLD = 200_000;

/** Gemini 2.5/3/4 catalog rates including explicit `gemini-4-argon` and >200k context tiers. */
export const GEMINI_TIERED_CATALOG: Record<string, ModelPricing> = {
  'gemini-2.5-pro': {
    inputPer1mUsd: 1.25, outputPer1mUsd: 10.0, cachedReadPer1mUsd: 0.3125, cachedWritePer1mUsd: 1.25, reasoningPer1mUsd: 10.0,
    contextThresholdTokens: 200_000, inputOverThresholdPer1mUsd: 2.5, outputOverThresholdPer1mUsd: 15.0, cachedReadOverThresholdPer1mUsd: 0.625, cachedWriteOverThresholdPer1mUsd: 2.5, reasoningOverThresholdPer1mUsd: 15.0,
  },
  'gemini-2.5-flash': { inputPer1mUsd: 0.15, outputPer1mUsd: 0.6, cachedReadPer1mUsd: 0.0375, cachedWritePer1mUsd: 0.15, reasoningPer1mUsd: 3.5 },
  'gemini-2.5-flash-lite': { inputPer1mUsd: 0.1, outputPer1mUsd: 0.4, cachedReadPer1mUsd: 0.025, cachedWritePer1mUsd: 0.1, reasoningPer1mUsd: 1.5 },
  'gemini-3-pro': {
    inputPer1mUsd: 2.0, outputPer1mUsd: 12.0, cachedReadPer1mUsd: 0.5, cachedWritePer1mUsd: 2.0, reasoningPer1mUsd: 12.0,
    contextThresholdTokens: 200_000, inputOverThresholdPer1mUsd: 4.0, outputOverThresholdPer1mUsd: 18.0, cachedReadOverThresholdPer1mUsd: 1.0, cachedWriteOverThresholdPer1mUsd: 4.0, reasoningOverThresholdPer1mUsd: 18.0,
  },
  'gemini-3-flash': { inputPer1mUsd: 0.25, outputPer1mUsd: 1.0, cachedReadPer1mUsd: 0.0625, cachedWritePer1mUsd: 0.25, reasoningPer1mUsd: 3.5 },
  'gemini-3.1-pro': {
    inputPer1mUsd: 2.0, outputPer1mUsd: 12.0, cachedReadPer1mUsd: 0.5, cachedWritePer1mUsd: 2.0, reasoningPer1mUsd: 12.0,
    contextThresholdTokens: 200_000, inputOverThresholdPer1mUsd: 4.0, outputOverThresholdPer1mUsd: 18.0, cachedReadOverThresholdPer1mUsd: 1.0, cachedWriteOverThresholdPer1mUsd: 4.0, reasoningOverThresholdPer1mUsd: 18.0,
  },
  'gemini-3.1-flash-lite': { inputPer1mUsd: 0.1, outputPer1mUsd: 0.4, cachedReadPer1mUsd: 0.025, cachedWritePer1mUsd: 0.1, reasoningPer1mUsd: 1.5 },
  'gemini-3.8-flash': { inputPer1mUsd: 0.75, outputPer1mUsd: 3.75, cachedReadPer1mUsd: 0.075, cachedWritePer1mUsd: 0.75, reasoningPer1mUsd: 3.75 },
  'gemini-4-argon': {
    inputPer1mUsd: 1.25, outputPer1mUsd: 10.0, cachedReadPer1mUsd: 0.3125, cachedWritePer1mUsd: 1.25, reasoningPer1mUsd: 10.0,
    contextThresholdTokens: 200_000, inputOverThresholdPer1mUsd: 2.5, outputOverThresholdPer1mUsd: 15.0, cachedReadOverThresholdPer1mUsd: 0.625, cachedWriteOverThresholdPer1mUsd: 2.5, reasoningOverThresholdPer1mUsd: 15.0,
  },
  'gemini-4-hydrogen': {
    inputPer1mUsd: 2.5, outputPer1mUsd: 15.0, cachedReadPer1mUsd: 0.625, cachedWritePer1mUsd: 2.5, reasoningPer1mUsd: 15.0,
    contextThresholdTokens: 200_000, inputOverThresholdPer1mUsd: 5.0, outputOverThresholdPer1mUsd: 22.5, cachedReadOverThresholdPer1mUsd: 1.25, cachedWriteOverThresholdPer1mUsd: 5.0, reasoningOverThresholdPer1mUsd: 22.5,
  },
  'gemini-4-carbon': { inputPer1mUsd: 4.0, outputPer1mUsd: 20.0, cachedReadPer1mUsd: 0.2, cachedWritePer1mUsd: 4.0, reasoningPer1mUsd: 20.0 },
  'gemini-helium': { inputPer1mUsd: 1.5, outputPer1mUsd: 7.5, cachedReadPer1mUsd: 0.075, cachedWritePer1mUsd: 1.5, reasoningPer1mUsd: 7.5 },
  'gemini-4': {
    inputPer1mUsd: 2.5, outputPer1mUsd: 15.0, cachedReadPer1mUsd: 0.625, cachedWritePer1mUsd: 2.5, reasoningPer1mUsd: 15.0,
    contextThresholdTokens: 200_000, inputOverThresholdPer1mUsd: 5.0, outputOverThresholdPer1mUsd: 22.5, cachedReadOverThresholdPer1mUsd: 1.25, cachedWriteOverThresholdPer1mUsd: 5.0, reasoningOverThresholdPer1mUsd: 22.5,
  },
  'gemini-4-flash': { inputPer1mUsd: 0.3, outputPer1mUsd: 1.2, cachedReadPer1mUsd: 0.075, cachedWritePer1mUsd: 0.3, reasoningPer1mUsd: 4.0 },
};

/** Resolves base vs >200k long-context pricing for an individual API request. */
export function resolveEffectiveTierPricing(
  usage: { inputTokens: number; cachedReadTokens?: number; cachedWriteTokens?: number },
  pricing: ModelPricing,
  singleRequest = true,
): ModelPricing {
  const threshold = pricing.contextThresholdTokens;
  if (!singleRequest || !threshold || threshold <= 0) return pricing;
  const promptTotal =
    (Number.isFinite(usage.inputTokens) ? Math.max(0, usage.inputTokens) : 0) +
    (Number.isFinite(usage.cachedReadTokens ?? 0) ? Math.max(0, usage.cachedReadTokens ?? 0) : 0) +
    (Number.isFinite(usage.cachedWriteTokens ?? 0) ? Math.max(0, usage.cachedWriteTokens ?? 0) : 0);
  if (promptTotal <= threshold) return pricing;
  return {
    ...pricing,
    inputPer1mUsd: pricing.inputOverThresholdPer1mUsd ?? pricing.inputPer1mUsd * 2,
    outputPer1mUsd: pricing.outputOverThresholdPer1mUsd ?? pricing.outputPer1mUsd * 1.5,
    cachedReadPer1mUsd: pricing.cachedReadOverThresholdPer1mUsd ?? pricing.cachedReadPer1mUsd * 2,
    cachedWritePer1mUsd: pricing.cachedWriteOverThresholdPer1mUsd ?? pricing.cachedWritePer1mUsd * 2,
    reasoningPer1mUsd: pricing.reasoningOverThresholdPer1mUsd ?? pricing.reasoningPer1mUsd * 1.5,
  };
}
