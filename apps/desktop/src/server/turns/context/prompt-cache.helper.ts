/**
 * @fileoverview Prompt cache helpers for sticky OpenRouter upstream pinning,
 * extended cache TTL resolution, and prefix-stable step wire options (MX-140).
 */
import type { ProviderId } from '../../../../../../packages/shared-types/src/index.ts';

export interface StepCacheSettingsLike {
  autoFallbackEnabled?: boolean;
  anthropicCacheTtl?: '5m' | '1h';
  openaiCacheRetention?: 'in_memory' | '24h';
  zeroRetentionMode?: boolean;
}

/** Returns the persisted sticky OpenRouter upstream provider when cache is still warm. */
export function resolveInitialStickyUpstream(
  provider: ProviderId,
  ledgerPrep: {
    cacheState: { isWarm: boolean };
    ledger: { lastExecutedModel?: { stickyUpstreamProvider?: string } };
  },
): string | undefined {
  if (provider !== 'openrouter' || !ledgerPrep.cacheState.isWarm) return undefined;
  const host = ledgerPrep.ledger.lastExecutedModel?.stickyUpstreamProvider?.trim();
  return host && host !== 'OpenRouter' ? host : undefined;
}

/** Computes per-step cache TTL and sticky upstream provider preferences for LLM adapters. */
export function resolveStepCacheOptions(params: {
  provider: ProviderId;
  settings?: StepCacheSettingsLike | null;
  stickyUpstreamProvider?: string;
}): {
  cacheTtl?: 'extended';
  openRouterProviderPrefs?: { order?: string[]; allowFallbacks?: boolean; zdr?: boolean };
} {
  const { provider, settings, stickyUpstreamProvider } = params;
  const cacheTtl: 'extended' | undefined =
    ((provider === 'anthropic' || provider === 'openrouter') && settings?.anthropicCacheTtl === '1h') ||
    (provider === 'openai' && settings?.openaiCacheRetention === '24h')
      ? 'extended'
      : undefined;
  const openRouterProviderPrefs = provider === 'openrouter'
    ? {
        ...(stickyUpstreamProvider ? { order: [stickyUpstreamProvider] } : {}),
        allowFallbacks: settings?.autoFallbackEnabled ?? true,
        ...(settings?.zeroRetentionMode ? { zdr: true } : {}),
      }
    : undefined;
  return {
    ...(cacheTtl ? { cacheTtl } : {}),
    ...(openRouterProviderPrefs ? { openRouterProviderPrefs } : {}),
  };
}

/** Returns prefix-cache-safe observation masking and breakpoint options for `buildStepWireMessages`. */
export function resolveStepWireOptions(contextWindow?: number) {
  return {
    keepRecentToolSteps: 5,
    minMaskChars: 2400,
    maskThresholdChars: Math.min(200_000, Math.max(48_000, Math.floor((contextWindow ?? 128_000) * 2))),
    maskBatchStride: 8,
  };
}
