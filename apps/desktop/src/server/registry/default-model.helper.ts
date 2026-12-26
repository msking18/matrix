/**
 * @fileoverview Resolves the user's configured default active Matrix model across
 * global/workspace orchestration settings and active Vault API keys.
 */
import type { ProviderId } from '../../../../../packages/shared-types/src/index.ts';
import type { ApiKeysRepository } from '../../../../../packages/storage/src/index.ts';

export interface ResolvedDefaultModel {
  provider: ProviderId;
  modelId: string;
  apiKeyId?: string | null;
}

export interface DefaultModelDeps {
  settings?: {
    orchestration?: {
      orchestrator?: {
        provider?: ProviderId;
        modelId?: string;
        apiKeyId?: string | null;
      };
    };
  } | null;
  keysRepo?: Pick<ApiKeysRepository, 'listKeys' | 'listDiscoveredModels'>;
  preferred?: {
    provider?: ProviderId;
    modelId?: string | null;
  };
}

const LOCAL_PROVIDERS = new Set<ProviderId>(['ollama', 'lm-studio', 'llama-cpp', 'vllm']);

const PROVIDER_FALLBACK_MODELS: Partial<Record<ProviderId, string>> = {
  gemini: 'gemini-2.5-pro',
  anthropic: 'claude-sonnet-4-5',
  openai: 'gpt-4.1',
  openrouter: 'anthropic/claude-sonnet-4',
  groq: 'llama-3.3-70b-versatile',
  deepseek: 'deepseek-chat',
  xai: 'grok-3',
  mistral: 'mistral-large-latest',
  together: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
  cerebras: 'llama-3.3-70b',
  ollama: 'qwen2.5-coder:14b',
};

/**
 * Picks the best usable Matrix model respecting `preferred`, configured orchestrator
 * settings, and active Vault API keys (ignoring `'external-imported'` placeholders).
 */
export function resolveConfiguredDefaultModel(deps: DefaultModelDeps): ResolvedDefaultModel {
  const activeKeys = (deps.keysRepo?.listKeys?.() ?? []).filter((k) => k.status === 'ACTIVE');
  const activeProviders = new Set<ProviderId>(activeKeys.map((k) => k.provider));

  const hasModel = (provider: ProviderId, modelId: string): boolean => {
    const discovered = deps.keysRepo?.listDiscoveredModels?.({ provider }) ?? [];
    if (discovered.length === 0) return true;
    return discovered.some((m) => m.modelId === modelId);
  };

  const isUsable = (provider: ProviderId | undefined, modelId: string | null | undefined): boolean => {
    const trimmed = modelId?.trim() ?? '';
    if (!provider || !trimmed || trimmed === 'external-imported') return false;
    if (!(activeKeys.length === 0 || activeProviders.has(provider) || LOCAL_PROVIDERS.has(provider))) return false;
    return hasModel(provider, trimmed);
  };

  const prefProv = deps.preferred?.provider;
  const prefModel = deps.preferred?.modelId?.trim();
  if (prefProv && prefModel && isUsable(prefProv, prefModel)) {
    return {
      provider: prefProv,
      modelId: prefModel,
      apiKeyId: activeKeys.find((k) => k.provider === prefProv)?.id ?? null,
    };
  }

  const orch = deps.settings?.orchestration?.orchestrator;
  if (orch?.provider && orch.modelId?.trim() && isUsable(orch.provider, orch.modelId)) {
    return {
      provider: orch.provider,
      modelId: orch.modelId.trim(),
      apiKeyId: orch.apiKeyId ?? activeKeys.find((k) => k.provider === orch.provider)?.id ?? null,
    };
  }

  if (activeKeys.length > 0) {
    const firstKey = activeKeys[0]!;
    const discovered = deps.keysRepo?.listDiscoveredModels?.({ provider: firstKey.provider }) ?? [];
    const pick = discovered.find((m) => m.isVisible !== false) ?? discovered[0];
    const modelId = pick?.modelId?.trim() || PROVIDER_FALLBACK_MODELS[firstKey.provider] || 'gemini-2.5-pro';
    return {
      provider: firstKey.provider,
      modelId,
      apiKeyId: firstKey.id,
    };
  }

  if (orch?.provider && orch.modelId?.trim() && orch.modelId.trim() !== 'external-imported') {
    return {
      provider: orch.provider,
      modelId: orch.modelId.trim(),
      apiKeyId: orch.apiKeyId ?? null,
    };
  }

  return { provider: 'gemini', modelId: 'gemini-2.5-pro' };
}
