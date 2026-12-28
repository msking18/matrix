/**
 * @fileoverview Public barrel exports for `@matrix/metering` FinOps cost calculation,
 * API key quota circuit breaking, and Code Survival ROI analytics.
 */

export {
  DEFAULT_PRICING_CATALOG,
  calculateTurnCost,
  getModelPricing,
  getSyncedPricingCatalog,
  setSyncedPricingCatalog,
} from './pricing-catalog.ts';
export { GEMINI_LONG_CONTEXT_THRESHOLD, resolveEffectiveTierPricing } from './pricing-tiers.ts';
export type { ModelPricing } from './pricing-catalog.ts';
export {
  CATALOG_SYNC_TTL_MS,
  LITELLM_CATALOG_URL,
  OPENROUTER_MODELS_URL,
  isCatalogCacheStale,
  loadCachedPricingCatalog,
  parseLiteLLMCatalog,
  parseOpenRouterCatalog,
  syncPricingCatalog,
} from './catalog-sync.ts';
export type { SyncedCatalogCache } from './catalog-sync.ts';

export { evaluateKeyQuota } from './quota-evaluator.ts';
export type { UsagePeriodSnapshot } from './quota-evaluator.ts';

export { computeCodeSurvivalRoi } from './survival-roi.ts';
export { deduplicateActiveSpanLines } from './span-dedup.ts';
export type { DedupedFileOwnership, DeduplicatedSpanLines } from './span-dedup.ts';

export { MeteringCoordinator } from './metering-coordinator.ts';
export type {
  BuildUsageLedgerInput,
  CacheEfficiencySummary,
} from './metering-coordinator.ts';
