/**
 * @fileoverview Provider cache-TTL resolver and cache/model-swap state evaluator.
 * Distinguishes warm cache hits, TTL expiry, model/provider/key swaps, and
 * Orchestrate ON<->OFF role swaps (sub-agent-only edits keep cache warm).
 */
import type { ProviderId } from '../../../../../../packages/shared-types/src/index.ts';
import type { LastExecutedModel } from './ledger-schema.ts';

export type CacheReason = 'warm' | 'new_chat' | 'ttl_expired' | 'model_swap' | 'role_swap';

export interface CacheSwapState {
  isWarm: boolean;
  remainingMs: number;
  ttlMs: number;
  reason: CacheReason;
  swappedFrom?: {
    provider: ProviderId;
    modelId: string;
    isStrictCoordinator: boolean;
  };
}

const FIVE_MIN_MS = 5 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

/** Resolves prompt-cache TTL in milliseconds for the active provider and user settings. */
export function resolveProviderCacheTtlMs(
  provider: ProviderId,
  settings?: { anthropicCacheTtl?: '5m' | '1h'; openaiCacheRetention?: 'in_memory' | '24h' } | null,
): number {
  if (provider === 'anthropic' || provider === 'openrouter') {
    return settings?.anthropicCacheTtl === '1h' ? ONE_HOUR_MS : FIVE_MIN_MS;
  }
  if (provider === 'openai') {
    return settings?.openaiCacheRetention === '24h' ? TWENTY_FOUR_HOURS_MS : FIVE_MIN_MS;
  }
  return FIVE_MIN_MS;
}

/**
 * Evaluates whether the provider prompt cache is warm for the upcoming turn.
 * Note: Changing only the Sub-Agent model while `isStrictCoordinator` stays `true`
 * does NOT change `activeModel` and therefore preserves cache warmth.
 */
export function evaluateCacheAndSwapState(params: {
  lastExecutedModel?: LastExecutedModel;
  nextProvider: ProviderId;
  nextModelId: string;
  nextApiKeyId?: string | null;
  nextIsStrictCoordinator: boolean;
  settings?: { anthropicCacheTtl?: '5m' | '1h'; openaiCacheRetention?: 'in_memory' | '24h' } | null;
  nowMs?: number;
}): CacheSwapState {
  const nowMs = params.nowMs ?? Date.now();
  const ttlMs = resolveProviderCacheTtlMs(params.nextProvider, params.settings);
  const prev = params.lastExecutedModel;
  if (!prev) {
    return { isWarm: false, remainingMs: 0, ttlMs, reason: 'new_chat' };
  }

  const swappedFrom = {
    provider: prev.provider,
    modelId: prev.modelId,
    isStrictCoordinator: prev.isStrictCoordinator,
  };

  if (prev.isStrictCoordinator !== params.nextIsStrictCoordinator) {
    return { isWarm: false, remainingMs: 0, ttlMs, reason: 'role_swap', swappedFrom };
  }

  const prevKey = prev.apiKeyId ?? null;
  const nextKey = params.nextApiKeyId ?? null;
  if (prev.provider !== params.nextProvider || prev.modelId !== params.nextModelId || prevKey !== nextKey) {
    return { isWarm: false, remainingMs: 0, ttlMs, reason: 'model_swap', swappedFrom };
  }

  const completedMs = Date.parse(prev.completedAt);
  if (!Number.isFinite(completedMs)) {
    return { isWarm: false, remainingMs: 0, ttlMs, reason: 'ttl_expired' };
  }
  const elapsedMs = Math.max(0, nowMs - completedMs);
  const remainingMs = Math.max(0, ttlMs - elapsedMs);
  if (remainingMs <= 0) {
    return { isWarm: false, remainingMs: 0, ttlMs, reason: 'ttl_expired' };
  }
  return { isWarm: true, remainingMs, ttlMs, reason: 'warm' };
}
