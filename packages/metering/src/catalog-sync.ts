/**
 * @fileoverview 24h cached live pricing catalog sync from LiteLLM (primary) and OpenRouter (fallback).
 * Never throws on network failure; falls back cleanly to cached or built-in `DEFAULT_PRICING_CATALOG`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ModelPricing } from './pricing-catalog.ts';

export const CATALOG_SYNC_TTL_MS = 24 * 60 * 60 * 1000;
export const LITELLM_CATALOG_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

export interface SyncedCatalogCache {
  syncedAt: string;
  source: 'litellm' | 'openrouter' | 'merged';
  entries: Record<string, ModelPricing>;
}

const toPer1m = (perToken: unknown): number => {
  const n = typeof perToken === 'string' ? Number(perToken) : typeof perToken === 'number' ? perToken : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1_000_000 * 1e6) / 1e6 : 0;
};

/** Parses LiteLLM's `model_prices_and_context_window.json` into Matrix `ModelPricing` entries. */
export function parseLiteLLMCatalog(raw: Record<string, Record<string, unknown>>): Record<string, ModelPricing> {
  const out: Record<string, ModelPricing> = {};
  for (const [key, v] of Object.entries(raw || {})) {
    if (!v || typeof v !== 'object' || key === 'sample_spec') continue;
    if (v.mode && v.mode !== 'chat' && v.mode !== 'responses') continue;
    const inp = toPer1m(v.input_cost_per_token);
    const outp = toPer1m(v.output_cost_per_token);
    if (inp <= 0 && outp <= 0) continue;
    const cRead = toPer1m(v.cache_read_input_token_cost) || inp;
    const cWrite = toPer1m(v.cache_creation_input_token_cost) || inp;
    const entry: ModelPricing = { inputPer1mUsd: inp, outputPer1mUsd: outp, cachedReadPer1mUsd: cRead, cachedWritePer1mUsd: cWrite, reasoningPer1mUsd: outp };
    const overIn = toPer1m(v.input_cost_per_token_above_200k_tokens);
    const overOut = toPer1m(v.output_cost_per_token_above_200k_tokens);
    if (overIn > 0 || overOut > 0) {
      entry.contextThresholdTokens = 200_000;
      if (overIn > 0) entry.inputOverThresholdPer1mUsd = overIn;
      if (overOut > 0) { entry.outputOverThresholdPer1mUsd = overOut; entry.reasoningOverThresholdPer1mUsd = overOut; }
      const overRead = toPer1m(v.cache_read_input_token_cost_above_200k_tokens);
      const overWrite = toPer1m(v.cache_creation_input_token_cost_above_200k_tokens);
      if (overRead > 0) entry.cachedReadOverThresholdPer1mUsd = overRead;
      if (overWrite > 0) entry.cachedWriteOverThresholdPer1mUsd = overWrite;
    }
    const bare = key.includes('/') ? key.slice(key.lastIndexOf('/') + 1) : key;
    if (!out[bare]) out[bare] = entry;
    if (key !== bare) out[key] = entry;
  }
  return out;
}

/** Parses OpenRouter `/api/v1/models` into provider-scoped (`openrouter::id`) and fallback `ModelPricing` entries. */
export function parseOpenRouterCatalog(raw: { data?: Array<{ id?: string; pricing?: Record<string, unknown> }> }): Record<string, ModelPricing> {
  const out: Record<string, ModelPricing> = {};
  for (const m of raw?.data ?? []) {
    if (!m?.id || !m.pricing) continue;
    const inp = toPer1m(m.pricing.prompt);
    const outp = toPer1m(m.pricing.completion);
    if (inp <= 0 && outp <= 0) continue;
    const cRead = toPer1m(m.pricing.input_cache_read) || inp;
    const cWrite = toPer1m(m.pricing.input_cache_write) || inp;
    const entry: ModelPricing = { inputPer1mUsd: inp, outputPer1mUsd: outp, cachedReadPer1mUsd: cRead, cachedWritePer1mUsd: cWrite, reasoningPer1mUsd: outp };
    out[`openrouter::${m.id}`] = entry;
    const bare = m.id.includes('/') ? m.id.slice(m.id.lastIndexOf('/') + 1) : m.id;
    if (!out[bare]) out[bare] = entry;
  }
  return out;
}

/** Reads the cached catalog from disk if present and valid. */
export function loadCachedPricingCatalog(cacheFilePath: string): SyncedCatalogCache | null {
  try {
    const parsed = JSON.parse(readFileSync(cacheFilePath, 'utf8')) as SyncedCatalogCache;
    return parsed && typeof parsed.syncedAt === 'string' && parsed.entries && typeof parsed.entries === 'object' ? parsed : null;
  } catch { return null; }
}

/** Returns true if the cache is missing or older than `ttlMs` (default 24h). */
export function isCatalogCacheStale(cache: SyncedCatalogCache | null, ttlMs = CATALOG_SYNC_TTL_MS, nowMs = Date.now()): boolean {
  if (!cache?.syncedAt) return true;
  const ts = Date.parse(cache.syncedAt);
  return !Number.isFinite(ts) || (nowMs - ts) >= ttlMs;
}

/**
 * Syncs live pricing from LiteLLM (primary) and OpenRouter (gateway supplement/fallback)
 * and persists the merged cache to `cacheFilePath`. Never throws on offline/network errors.
 */
export async function syncPricingCatalog(opts: {
  cacheFilePath?: string;
  force?: boolean;
  ttlMs?: number;
  fetchFn?: typeof fetch;
}): Promise<{ ok: boolean; fromCache: boolean; count: number; entries: Record<string, ModelPricing>; source?: SyncedCatalogCache['source'] }> {
  const existing = opts.cacheFilePath ? loadCachedPricingCatalog(opts.cacheFilePath) : null;
  if (!opts.force && existing && !isCatalogCacheStale(existing, opts.ttlMs)) {
    return { ok: true, fromCache: true, count: Object.keys(existing.entries).length, entries: existing.entries, source: existing.source };
  }
  const fetchImpl = opts.fetchFn ?? fetch;
  const merged: Record<string, ModelPricing> = {};
  let hasLite = false, hasOr = false;

  try {
    const res = await fetchImpl(LITELLM_CATALOG_URL, { signal: AbortSignal.timeout(10_000) });
    if (res.ok) {
      Object.assign(merged, parseLiteLLMCatalog(await res.json() as Record<string, Record<string, unknown>>));
      hasLite = Object.keys(merged).length > 0;
    }
  } catch { /* offline or timeout */ }

  try {
    const res = await fetchImpl(OPENROUTER_MODELS_URL, { signal: AbortSignal.timeout(10_000) });
    if (res.ok) {
      const orEntries = parseOpenRouterCatalog(await res.json() as { data?: Array<{ id?: string; pricing?: Record<string, unknown> }> });
      for (const [k, v] of Object.entries(orEntries)) {
        if (k.startsWith('openrouter::') || !merged[k]) merged[k] = v;
      }
      hasOr = Object.keys(orEntries).length > 0;
    }
  } catch { /* offline or timeout */ }

  if (!hasLite && !hasOr) {
    return { ok: false, fromCache: Boolean(existing), count: Object.keys(existing?.entries ?? {}).length, entries: existing?.entries ?? {}, source: existing?.source };
  }
  const source: SyncedCatalogCache['source'] = hasLite && hasOr ? 'merged' : hasLite ? 'litellm' : 'openrouter';
  if (opts.cacheFilePath) {
    try {
      mkdirSync(dirname(opts.cacheFilePath), { recursive: true });
      writeFileSync(opts.cacheFilePath, JSON.stringify({ syncedAt: new Date().toISOString(), source, entries: merged }), 'utf8');
    } catch { /* ignore disk write errors */ }
  }
  return { ok: true, fromCache: false, count: Object.keys(merged).length, entries: merged, source };
}
