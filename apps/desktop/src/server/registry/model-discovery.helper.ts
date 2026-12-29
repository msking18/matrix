/**
 * @fileoverview Unfiltered live/catalog model discovery, visibility preference seeding,
 * per-key model listing, and default thinking level resolution (`apps/desktop`).
 */

import {
  AnthropicAdapter, GeminiAdapter, isOpenAICompatProvider, OpenAIAdapter, OpenAICompatAdapter, OpenRouterAdapter, UnifiedLocalAdapter,
} from '../../../../../packages/llm-gateway/src/index.ts';
import { getModelPricing } from '../../../../../packages/metering/src/index.ts';
import type { VaultEnclave } from '../../../../../packages/security-vault/src/index.ts';
import type { ApiKeysRepository, DiscoveredModelWithPrefs } from '../../../../../packages/storage/src/index.ts';
import type { ProviderId, ThinkingLevel } from '../../../../../packages/shared-types/src/index.ts';
import type { AvailableModelOption } from '../../ipc/harness-contracts.ts';
import type { DiscoveredModelView, KeyModelEntryView } from '../../ipc/workbench-contracts.ts';
import type { MatrixSettings } from './global-settings-store.ts';

const LOCAL_PROVIDERS = new Set<ProviderId>(['ollama', 'lm-studio', 'llama-cpp', 'vllm']);
const DISCOVERY_TIMEOUT_MS = 10000;
const STARTER_VISIBLE_LIMIT = 8;

const CATALOG_MODELS: Record<ProviderId, Array<{ modelId: string; displayName: string; ctx: number; tools: boolean; thinking: boolean; caching: boolean }>> = {
  gemini: [
    { modelId: 'gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', ctx: 1048576, tools: true, thinking: true, caching: true },
    { modelId: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', ctx: 1048576, tools: true, thinking: true, caching: true },
  ],
  anthropic: [
    { modelId: 'claude-sonnet-5-6', displayName: 'Claude Sonnet 5.6', ctx: 1000000, tools: true, thinking: true, caching: true },
    { modelId: 'claude-opus-5-6', displayName: 'Claude Opus 5.6', ctx: 1000000, tools: true, thinking: true, caching: true },
    { modelId: 'claude-haiku-5-5', displayName: 'Claude Haiku 5.5', ctx: 1000000, tools: true, thinking: true, caching: true },
    { modelId: 'claude-fable-5-2', displayName: 'Claude Fable 5.2', ctx: 1000000, tools: true, thinking: true, caching: true },
  ],
  openai: [
    { modelId: 'gpt-4.1', displayName: 'OpenAI GPT-4.1', ctx: 1047576, tools: true, thinking: false, caching: true },
    { modelId: 'o4-mini', displayName: 'OpenAI o4-mini', ctx: 200000, tools: true, thinking: true, caching: true },
  ],
  openrouter: [
    { modelId: 'anthropic/claude-sonnet-4', displayName: 'Claude Sonnet 4 (OR)', ctx: 200000, tools: true, thinking: true, caching: true },
    { modelId: 'google/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro (OR)', ctx: 1048576, tools: true, thinking: true, caching: true },
  ],
  ollama: [{ modelId: 'qwen2.5-coder:14b', displayName: 'Qwen 2.5 Coder 14B', ctx: 32768, tools: true, thinking: false, caching: true }],
  'lm-studio': [{ modelId: 'qwen2.5-coder-14b-instruct', displayName: 'LM Studio Qwen 14B', ctx: 32768, tools: true, thinking: false, caching: true }],
  'llama-cpp': [{ modelId: 'local-gguf', displayName: 'llama.cpp Server', ctx: 16384, tools: false, thinking: false, caching: true }],
  vllm: [{ modelId: 'vllm-served-model', displayName: 'vLLM Model', ctx: 32768, tools: true, thinking: false, caching: true }],
  groq: [{ modelId: 'llama-3.3-70b-versatile', displayName: 'Llama 3.3 70B', ctx: 131072, tools: true, thinking: false, caching: true }, { modelId: 'qwen/qwen3-32b', displayName: 'Qwen 3 32B (Groq)', ctx: 131072, tools: true, thinking: true, caching: true }],
  deepseek: [{ modelId: 'deepseek-chat', displayName: 'DeepSeek Chat', ctx: 128000, tools: true, thinking: false, caching: true }, { modelId: 'deepseek-reasoner', displayName: 'DeepSeek Reasoner', ctx: 128000, tools: true, thinking: true, caching: true }],
  xai: [{ modelId: 'grok-3', displayName: 'Grok 3', ctx: 131072, tools: true, thinking: false, caching: true }, { modelId: 'grok-3-mini', displayName: 'Grok 3 Mini', ctx: 131072, tools: true, thinking: true, caching: true }],
  mistral: [{ modelId: 'codestral-latest', displayName: 'Codestral Latest', ctx: 256000, tools: true, thinking: false, caching: false }, { modelId: 'mistral-large-latest', displayName: 'Mistral Large', ctx: 128000, tools: true, thinking: false, caching: false }],
  together: [{ modelId: 'Qwen/Qwen2.5-Coder-32B-Instruct', displayName: 'Qwen 2.5 Coder 32B', ctx: 32768, tools: true, thinking: false, caching: false }, { modelId: 'deepseek-ai/DeepSeek-R1', displayName: 'DeepSeek R1 (Together)', ctx: 128000, tools: true, thinking: true, caching: false }],
  cerebras: [{ modelId: 'llama-3.3-70b', displayName: 'Llama 3.3 70B (Cerebras)', ctx: 131072, tools: true, thinking: false, caching: false }, { modelId: 'qwen-3-32b', displayName: 'Qwen 3 32B (Cerebras)', ctx: 131072, tools: true, thinking: true, caching: false }],
};

const NON_CHAT_MODEL_RE = /lyria|whisper|tts|audio|image|gpt-image|-image(?:-preview|-generation)?\b|nano-banana|:batch\b|flux|dall-e|imagen|veo|sora|kling|realtime|transcribe|embedding|moderation|playai-tts|orpheus|guard|voxtral|ocr|rerank/i;

export function isFreeModel(m: Pick<DiscoveredModelWithPrefs, 'provider' | 'modelId' | 'inputCostPer1mUsd' | 'outputCostPer1mUsd'>): boolean {
  if (NON_CHAT_MODEL_RE.test(m.modelId)) return false;
  if (LOCAL_PROVIDERS.has(m.provider) || m.modelId.endsWith(':free') || m.modelId === 'openrouter/free') return true;
  return m.provider === 'openrouter' && m.inputCostPer1mUsd === 0 && m.outputCostPer1mUsd === 0;
}

function hydrateModelCost<T extends Pick<DiscoveredModelWithPrefs, 'provider' | 'modelId' | 'inputCostPer1mUsd' | 'outputCostPer1mUsd' | 'cachedReadCostPer1mUsd'>>(m: T): T {
  if (m.inputCostPer1mUsd > 0 || m.outputCostPer1mUsd > 0) return m;
  const p = getModelPricing(m.provider, m.modelId);
  return { ...m, inputCostPer1mUsd: p.inputPer1mUsd, outputCostPer1mUsd: p.outputPer1mUsd, cachedReadCostPer1mUsd: m.cachedReadCostPer1mUsd || p.cachedReadPer1mUsd };
}

function selectStarterVisibleIds(models: DiscoveredModelWithPrefs[]): Set<string> {
  const picked: string[] = [];
  const addFrom = (list: DiscoveredModelWithPrefs[]): void => {
    for (const m of list) {
      if (picked.length >= STARTER_VISIBLE_LIMIT) break;
      if (!picked.includes(m.id)) picked.push(m.id);
    }
  };
  addFrom(models.filter((m) => isFreeModel(m) && m.supportsTools));
  addFrom(models.filter((m) => !NON_CHAT_MODEL_RE.test(m.modelId) && m.supportsTools && /coder|claude|gemini|gpt-4|o4|deepseek|qwen|llama-3\.3|llama-4|grok|mistral|codestral|devstral|gpt-oss/i.test(m.modelId)));
  addFrom(models.filter((m) => isFreeModel(m)));
  addFrom(models.filter((m) => !NON_CHAT_MODEL_RE.test(m.modelId)));
  return new Set(picked);
}

function toView(m: DiscoveredModelWithPrefs): DiscoveredModelView {
  return { id: m.id, provider: m.provider, modelId: m.modelId, displayName: m.displayName, contextWindow: m.contextWindow, supportsTools: m.supportsTools, supportsThinking: m.supportsThinking, supportsCaching: m.supportsCaching, isLoadedInVram: m.isLoadedInVram };
}

/** Discovers all models for a sealed API key using live provider probes or catalog fallback. */
export async function discoverModelsForStoredKey(
  keyId: string, enclave: VaultEnclave, keysRepo: ApiKeysRepository,
): Promise<{ apiKeyId: string; provider: ProviderId; models: DiscoveredModelView[]; source: 'live' | 'catalog'; error?: string }> {
  const key = keysRepo.getKeyById(keyId);
  if (!key) throw new Error(`API key "${keyId}" not found`);
  const isLocal = LOCAL_PROVIDERS.has(key.provider);
  let discoveryError: string | undefined;
  try {
    const live = await enclave.withEphemeralSecret(key.encryptedKey, async (secretBuf) => {
      const rawKey = secretBuf.toString('utf8');
      if (!isLocal && rawKey.startsWith('matrix-demo-')) return [];
      const resolveSecret = async (): Promise<string> => rawKey;
      const adapter = key.provider === 'gemini' ? new GeminiAdapter({ resolveSecret })
        : key.provider === 'anthropic' ? new AnthropicAdapter({ resolveSecret })
          : key.provider === 'openai' ? new OpenAIAdapter({ resolveSecret })
            : key.provider === 'openrouter' ? new OpenRouterAdapter({ resolveSecret })
              : isOpenAICompatProvider(key.provider) ? new OpenAICompatAdapter({ provider: key.provider, resolveSecret })
                : new UnifiedLocalAdapter({ runtime: key.provider });
      return Promise.race([
        adapter.discoverModels(key.id),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('Discovery timeout')), DISCOVERY_TIMEOUT_MS)),
      ]);
    });
    if (live.length > 0) {
      const existing = keysRepo.listDiscoveredModelsByKey(key.id);
      const hasVisible = existing.some((m) => m.isVisible !== false);
      const starterIds = live.length > 25 && !hasVisible ? selectStarterVisibleIds(live) : null;
      for (const m of live) {
        keysRepo.upsertDiscoveredModel({ ...hydrateModelCost(m), isVisible: starterIds ? starterIds.has(m.id) : true });
      }
      keysRepo.pruneDiscoveredModelsForKey(key.id, live.map((m) => m.id));
      return { apiKeyId: key.id, provider: key.provider, source: 'live', models: live.map(toView) };
    }
  } catch (err) {
    discoveryError = err instanceof Error ? err.message : String(err);
  }

  const fallback = (CATALOG_MODELS[key.provider] ?? []).map((m) => ({
    id: `${key.id}::${m.modelId}`, provider: key.provider, modelId: m.modelId, displayName: m.displayName,
    contextWindow: m.ctx, supportsTools: m.tools, supportsThinking: m.thinking, supportsCaching: m.caching, isLoadedInVram: false,
  }));
  return {
    apiKeyId: key.id, provider: key.provider, models: fallback, source: 'catalog',
    ...(discoveryError ? { error: discoveryError } : {}),
  };
}

/** Lists all discovered models (visible and hidden) for a specific stored API key. */
export function listKeyModels(
  keysRepo: ApiKeysRepository, keyId: string,
): { apiKeyId: string; provider: ProviderId; models: KeyModelEntryView[] } {
  const key = keysRepo.getKeyById(keyId);
  if (!key) throw new Error(`API key "${keyId}" not found`);
  const models: KeyModelEntryView[] = keysRepo.listDiscoveredModelsByKey(keyId).map((raw) => {
    const m = hydrateModelCost(raw);
    return { id: m.id, apiKeyId: m.apiKeyId ?? key.id, provider: m.provider, modelId: m.modelId, displayName: m.displayName, contextWindow: m.contextWindow, supportsTools: m.supportsTools, supportsThinking: m.supportsThinking, supportsCaching: m.supportsCaching, isLoadedInVram: m.isLoadedInVram, isVisible: m.isVisible !== false, defaultThinkingLevel: (m.defaultThinkingLevel ?? 'auto') as ThinkingLevel, inputCostPer1mUsd: m.inputCostPer1mUsd, outputCostPer1mUsd: m.outputCostPer1mUsd, isFree: isFreeModel(m) };
  });
  return { apiKeyId: key.id, provider: key.provider, models };
}

/** Merges visible Vault-discovered models, live Ollama tags, and built-in catalog defaults. */
export async function listAvailableModels(
  keysRepo: ApiKeysRepository,
  ollamaBaseUrl = 'http://127.0.0.1:11434',
  settings?: Pick<MatrixSettings, 'modelThinkingDefaults'>,
): Promise<AvailableModelOption[]> {
  const byKey = new Map<string, AvailableModelOption>();
  const put = (opt: AvailableModelOption): void => {
    const k = opt.apiKeyId ? `${opt.provider}::${opt.apiKeyId}::${opt.modelId}` : `${opt.provider}::${opt.modelId}`;
    if (!byKey.has(k)) byKey.set(k, opt);
  };
  const thinkingMap = settings?.modelThinkingDefaults ?? {};
  const activeKeyById = new Map(keysRepo.listKeys().filter((k) => k.status === 'ACTIVE').map((k) => [k.id, k]));
  const activeCloudProviders = new Set(Array.from(activeKeyById.values()).map((k) => k.provider));
  const providersWithKeyModels = new Set<ProviderId>();
  for (const m of keysRepo.listDiscoveredModels()) {
    if (!m.apiKeyId) continue;
    const keyRec = activeKeyById.get(m.apiKeyId);
    if (!keyRec) continue;
    providersWithKeyModels.add(m.provider);
    if (m.isVisible === false) continue;
    put({
      id: m.id, provider: m.provider, modelId: m.modelId, displayName: m.displayName,
      tier: LOCAL_PROVIDERS.has(m.provider) ? 'local' : 'cloud', source: 'vault',
      contextWindow: m.contextWindow, supportsTools: m.supportsTools, supportsThinking: m.supportsThinking,
      supportsCaching: m.supportsCaching, isLoadedInVram: m.isLoadedInVram,
      defaultThinkingLevel: (m.defaultThinkingLevel ?? thinkingMap[`${m.provider}::${m.modelId}`] ?? 'auto') as ThinkingLevel,
      apiKeyId: m.apiKeyId, keyLabel: keyRec.label, keyHint: keyRec.keyHint, isFreeTier: keyRec.isFreeTier,
    });
  }
  try {
    const res = await fetch(`${ollamaBaseUrl.replace(/\/$/, '')}/api/tags`, { signal: AbortSignal.timeout(900) });
    if (res.ok) {
      const data = (await res.json()) as { models?: Array<{ name?: string; model?: string }> };
      for (const entry of data.models ?? []) {
        const modelId = (entry.name ?? entry.model ?? '').trim();
        if (!modelId) continue;
        put({
          id: `ollama::${modelId}`, provider: 'ollama', modelId, displayName: modelId,
          tier: 'local', source: 'ollama', contextWindow: 32768, supportsTools: true,
          supportsThinking: /r1|qwq|qwen3|gpt-oss|thinking|reasoning|magistral|cogito/i.test(modelId), supportsCaching: true, isLoadedInVram: false,
          defaultThinkingLevel: thinkingMap[`ollama::${modelId}`] ?? 'auto',
        });
      }
    }
  } catch { /* Offline or Ollama unavailable — non-fatal fallback to vault/catalog. */ }
  for (const [provider, entries] of Object.entries(CATALOG_MODELS) as Array<[ProviderId, typeof CATALOG_MODELS[ProviderId]]>) {
    if (providersWithKeyModels.has(provider) || !activeCloudProviders.has(provider)) continue;
    const tier = LOCAL_PROVIDERS.has(provider) ? 'local' : 'cloud';
    for (const m of entries) {
      put({
        id: `catalog::${provider}::${m.modelId}`, provider, modelId: m.modelId, displayName: m.displayName,
        tier, source: 'catalog', contextWindow: m.ctx, supportsTools: m.tools, supportsThinking: m.thinking,
        supportsCaching: m.caching, isLoadedInVram: false,
        defaultThinkingLevel: thinkingMap[`${provider}::${m.modelId}`] ?? 'auto',
      });
    }
  }
  if (byKey.size === 0) {
    const [m] = CATALOG_MODELS.ollama;
    put({
      id: `catalog::ollama::${m.modelId}`, provider: 'ollama', modelId: m.modelId, displayName: m.displayName,
      tier: 'local', source: 'catalog', contextWindow: m.ctx, supportsTools: m.tools, supportsThinking: m.thinking,
      supportsCaching: m.caching, isLoadedInVram: false,
      defaultThinkingLevel: thinkingMap[`ollama::${m.modelId}`] ?? 'auto',
    });
  }
  return Array.from(byKey.values());
}
