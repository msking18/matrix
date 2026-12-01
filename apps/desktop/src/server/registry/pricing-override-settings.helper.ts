/**
 * @fileoverview Validation and merge helpers for custom per-model pricing overrides
 * stored in `MatrixSettings.customPricingCatalog`.
 */
import type { ModelPricing } from '../../../../../packages/metering/src/index.ts';

const REQ_NUM_KEYS = [
  'inputPer1mUsd', 'outputPer1mUsd', 'cachedReadPer1mUsd', 'cachedWritePer1mUsd', 'reasoningPer1mUsd',
] as const;
const OPT_NUM_KEYS = [
  'contextThresholdTokens', 'inputOverThresholdPer1mUsd', 'outputOverThresholdPer1mUsd',
  'cachedReadOverThresholdPer1mUsd', 'cachedWriteOverThresholdPer1mUsd', 'reasoningOverThresholdPer1mUsd',
] as const;

/** Deep-clones a `customPricingCatalog` map. */
export function cloneCustomPricingCatalog(cat?: Record<string, ModelPricing>): Record<string, ModelPricing> {
  const out: Record<string, ModelPricing> = {};
  if (!cat) return out;
  for (const [k, v] of Object.entries(cat)) {
    if (v && typeof v === 'object') out[k] = { ...v };
  }
  return out;
}

/** Validates and merges a sparse `customPricingCatalog` patch (`null` removes an entry). */
export function mergeCustomPricingPatch(
  base: Record<string, ModelPricing>,
  patch: unknown,
  strict: boolean,
): Record<string, ModelPricing> {
  const next = cloneCustomPricingCatalog(base);
  if (!patch || typeof patch !== 'object') return next;
  for (const [rawKey, rawVal] of Object.entries(patch as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (rawVal === null) { delete next[key]; continue; }
    if (!rawVal || typeof rawVal !== 'object') continue;
    const v = rawVal as Record<string, unknown>;
    const existing = next[key] ?? { inputPer1mUsd: 0, outputPer1mUsd: 0, cachedReadPer1mUsd: 0, cachedWritePer1mUsd: 0, reasoningPer1mUsd: 0 };
    const entry: ModelPricing = { ...existing };
    for (const nk of REQ_NUM_KEYS) {
      const n = v[nk];
      if (n === undefined) continue;
      if (typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1000) entry[nk] = n;
      else if (strict) throw new Error(`${key}.${nk} must be between 0 and 1000`);
    }
    for (const ok of OPT_NUM_KEYS) {
      const n = v[ok];
      if (n === undefined) continue;
      if (n === null) { delete entry[ok]; continue; }
      const max = ok === 'contextThresholdTokens' ? 10_000_000 : 2000;
      if (typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= max) entry[ok] = n;
      else if (strict) throw new Error(`${key}.${ok} must be between 0 and ${max}`);
    }
    next[key] = entry;
  }
  return next;
}
