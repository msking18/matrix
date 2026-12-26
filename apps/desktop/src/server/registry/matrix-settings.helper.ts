/**
 * @fileoverview Matrix user preferences schema, defaults, deep-clone, and validated
 * patch-merge helpers shared by global and per-project settings stores.
 */
import type { ModelPricing } from '../../../../../packages/metering/src/index.ts';
import type { ImportedGraphMode, ProviderId, ThinkingLevel } from '../../../../../packages/shared-types/src/index.ts';
import { DEFAULT_CONTAINER_IMAGE, isSafeContainerImageName } from '../../../../../packages/sandbox/src/index.ts';
import { cloneCustomPricingCatalog, mergeCustomPricingPatch } from './pricing-override-settings.helper.ts';
import {
  DEFAULT_BROWSER_SAFETY_SETTINGS,
  normalizeDomainRule,
  type BrowserEnginePreference,
  type BrowserSafetySettings,
} from '../turns/browser/browser-policy.helper.ts';

export type { BrowserEnginePreference, BrowserSafetySettings };

/** Default provider and model routing configured per core agent execution role. */
export type AgentRoleRouting = Record<'planner' | 'coder' | 'reviewer', { provider: ProviderId; modelId: string }>;
/** Model + thinking configuration for orchestrator, sub-agent, or role overrides. */
export interface RoleModelConfig { provider: ProviderId; modelId: string; apiKeyId?: string; thinkingLevel?: ThinkingLevel; }
/** Multi-agent orchestration routing and bounded sub-agent delegation limits. */
export interface OrchestrationSettings {
  orchestrator: RoleModelConfig; subAgent: RoleModelConfig;
  roleOverrides: Partial<Record<'planner' | 'coder' | 'reviewer', RoleModelConfig>>;
  maxSubAgentDepth: number; maxSubAgentSteps: number; defaultSwarmBudgetTokens: number | null;
}
/** Pluggable memory backend mode (`builtin` = `.ag-memory-mcp` SQLite, `mcp` = BYO MCP server, `none` = disabled). */
export type MemoryBackendMode = 'builtin' | 'mcp' | 'none';
/** Local inference endpoint URLs for self-hosted model runtimes. */
export interface LocalRuntimeUrls { ollama: string; 'lm-studio': string; 'llama-cpp': string; vllm: string; }

/** Complete Matrix user preferences spanning Models, Harness, Hardware/FinOps, UI, and Shortcuts. */
export interface MatrixSettings {
  defaultRoles: AgentRoleRouting; defaultTemperature: number; maxOutputTokens: number; thinkingVerbosity: 'concise' | 'verbose'; contextWindowCapMode: 'auto' | 'full' | 'custom'; contextWindowCapTokens: number; autoCompactTriggerPct: number; coldResumeMode: 'compact' | 'ask' | 'full'; compactionModel?: RoleModelConfig | null; anthropicCacheTtl: '5m' | '1h'; openaiCacheRetention: 'in_memory' | '24h'; autoFallbackEnabled: boolean; apiRetryEnabled: boolean; apiMaxRetries: number; nativeWebSearchEnabled: boolean;
  localRuntimeUrls: LocalRuntimeUrls; sandboxMode: 'TIER1_KERNEL' | 'TIER2_CONTAINER'; sandboxContainerImage: string; maxAgentSteps: number;
  approvedShellPrefixes: string[]; preTurnCheckpointsEnabled: boolean; checkpointRetentionCount: number; checkpointCleanupMode: 'auto' | 'manual'; worktreeAutoCleanup: boolean; zeroRetentionMode: boolean;
  threeStrikeEnabled: boolean; planRigidityEnabled: boolean;
  maxVramThresholdPct: number; vramOverflowAction: 'QUEUE' | 'UNLOAD_IDLE' | 'CLOUD_FLASH'; minGpuResidencyPct: number;
  telemetryPollIntervalMs: number; dailyBudgetUsd: number; monthlyBudgetUsd: number; budgetWarningPct: number;
  localProxyPort: number; localProxyEnabled: boolean; daemonProxyEnabled: boolean; defaultStartView: 'launchpad' | 'dag';
  uiTheme: 'graphite' | 'ink' | 'contrast' | 'dusk' | 'mochi' | 'system';
  uiDensity: 'compact' | 'cozy' | 'comfortable'; glassIntensity: 'high' | 'reduced' | 'solid'; fontSizePx: number;
  composerSendKey: 'ctrl-enter' | 'enter'; defaultProjectsDir: string; memoryBackend: MemoryBackendMode; agMemoryAutoHydrate: boolean;
  importedGraphMode: ImportedGraphMode; globalAutomationNoWorkspaceMode: 'quick_chat' | 'require_workspace';
  shortcuts: Record<string, string>; modelThinkingDefaults: Record<string, ThinkingLevel>; modelContextCaps?: Record<string, number>;
  customPricingCatalog?: Record<string, ModelPricing>; orchestration: OrchestrationSettings;
  browserSafety: BrowserSafetySettings;
}

/** Deep-partial sparse override representation used for per-project settings overrides. */
export type MatrixSettingsPatch = Partial<Omit<MatrixSettings, 'defaultRoles' | 'localRuntimeUrls' | 'shortcuts' | 'modelThinkingDefaults' | 'modelContextCaps' | 'customPricingCatalog' | 'orchestration' | 'browserSafety'>> & {
  defaultRoles?: Partial<AgentRoleRouting>; localRuntimeUrls?: Partial<LocalRuntimeUrls>; shortcuts?: Record<string, string>;
  modelThinkingDefaults?: Record<string, ThinkingLevel>; modelContextCaps?: Record<string, number | null>; customPricingCatalog?: Record<string, ModelPricing | null>;
  browserSafety?: Partial<BrowserSafetySettings>;
  orchestration?: Partial<Omit<OrchestrationSettings, 'orchestrator' | 'subAgent' | 'roleOverrides'>> & {
    orchestrator?: Partial<RoleModelConfig>; subAgent?: Partial<RoleModelConfig>;
    roleOverrides?: Partial<Record<'planner' | 'coder' | 'reviewer', Partial<RoleModelConfig>>>;
  };
};

export const DEFAULT_APPROVED_SHELL_PREFIXES: readonly string[] = [
  'git status', 'git diff', 'git log', 'git show', 'git branch', 'git rev-parse', 'git remote -v', 'git tag', 'git ls-files',
  'gh run list', 'gh run view', 'gh pr list', 'gh pr view', 'gh pr diff', 'gh issue list', 'gh issue view',
  'node --version', 'node --test', 'node --check', 'npm --version', 'npm test', 'npm run',
  'pnpm --version', 'pnpm test', 'pnpm run', 'yarn --version', 'yarn test',
  'tsc', 'eslint', 'prettier --check', 'vitest', 'jest',
  'python --version', 'pytest', 'ruff check', 'cargo check', 'cargo test', 'go version', 'go test',
  'ls', 'dir', 'pwd', 'which', 'where', 'echo', 'cat', 'head', 'tail', 'wc', 'find', 'rg', 'grep', 'tree',
];

export const DEFAULT_MATRIX_SETTINGS: MatrixSettings = {
  defaultRoles: { planner: { provider: 'anthropic', modelId: 'claude-sonnet-4-5' }, coder: { provider: 'gemini', modelId: 'gemini-2.5-flash' }, reviewer: { provider: 'openai', modelId: 'gpt-4.1' } },
  defaultTemperature: 0.2, maxOutputTokens: 0, thinkingVerbosity: 'concise', contextWindowCapMode: 'auto', contextWindowCapTokens: 200000, autoCompactTriggerPct: 78, coldResumeMode: 'compact', compactionModel: null, anthropicCacheTtl: '5m', openaiCacheRetention: 'in_memory', autoFallbackEnabled: true, apiRetryEnabled: true, apiMaxRetries: 2, nativeWebSearchEnabled: false,
  localRuntimeUrls: { ollama: 'http://127.0.0.1:11434', 'lm-studio': 'http://127.0.0.1:1234', 'llama-cpp': 'http://127.0.0.1:9931', vllm: 'http://127.0.0.1:8000' },
  sandboxMode: 'TIER1_KERNEL', sandboxContainerImage: DEFAULT_CONTAINER_IMAGE, maxAgentSteps: 50,
  approvedShellPrefixes: [...DEFAULT_APPROVED_SHELL_PREFIXES],
  preTurnCheckpointsEnabled: true, checkpointRetentionCount: 50, checkpointCleanupMode: 'auto', worktreeAutoCleanup: false, zeroRetentionMode: false,
  threeStrikeEnabled: true, planRigidityEnabled: true,
  maxVramThresholdPct: 85, vramOverflowAction: 'CLOUD_FLASH', minGpuResidencyPct: 80,
  telemetryPollIntervalMs: 10000, dailyBudgetUsd: 10, monthlyBudgetUsd: 100, budgetWarningPct: 80,
  localProxyPort: 11435, localProxyEnabled: true, daemonProxyEnabled: false, defaultStartView: 'launchpad',
  uiTheme: 'graphite', uiDensity: 'cozy', glassIntensity: 'high', fontSizePx: 13, composerSendKey: 'ctrl-enter',
  defaultProjectsDir: '', memoryBackend: 'builtin', agMemoryAutoHydrate: true, importedGraphMode: 'forkable', globalAutomationNoWorkspaceMode: 'quick_chat',
  shortcuts: { launchpad: 'Ctrl+0', chats: 'Ctrl+Shift+C', dag: 'Ctrl+1', provenance: 'Ctrl+2', finops: 'Ctrl+3', vault: 'Ctrl+4', swarms: 'Ctrl+5', automations: 'Ctrl+6', keys: 'Ctrl+7', settings: 'Ctrl+,', palette: 'Ctrl+K', sidebar: 'Ctrl+B', terminal: 'Ctrl+`', navBack: 'Alt+Left', navForward: 'Alt+Right' },
  modelThinkingDefaults: {}, modelContextCaps: {}, customPricingCatalog: {},
  orchestration: { orchestrator: { provider: 'anthropic', modelId: 'claude-sonnet-4-5', thinkingLevel: 'auto' }, subAgent: { provider: 'gemini', modelId: 'gemini-2.5-flash', thinkingLevel: 'auto' }, roleOverrides: {}, maxSubAgentDepth: 1, maxSubAgentSteps: 50, defaultSwarmBudgetTokens: null },
  browserSafety: { ...DEFAULT_BROWSER_SAFETY_SETTINGS, networkBlocklist: [], networkAllowlist: [] },
};

const ROLES = ['planner', 'coder', 'reviewer'] as const;
const URL_KEYS = ['ollama', 'lm-studio', 'llama-cpp', 'vllm'] as const;
const THINKING_LEVELS = new Set<ThinkingLevel>(['auto', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);
const BOOL_KEYS = ['autoFallbackEnabled', 'apiRetryEnabled', 'nativeWebSearchEnabled', 'preTurnCheckpointsEnabled', 'worktreeAutoCleanup', 'zeroRetentionMode', 'threeStrikeEnabled', 'planRigidityEnabled', 'localProxyEnabled', 'daemonProxyEnabled', 'agMemoryAutoHydrate'] as const;
const NUM_BOUNDS: ReadonlyArray<[keyof MatrixSettings, number, number]> = [
  ['defaultTemperature', 0, 2], ['contextWindowCapTokens', 16000, 2000000], ['autoCompactTriggerPct', 50, 95], ['apiMaxRetries', 0, 10], ['maxAgentSteps', 0, 500], ['checkpointRetentionCount', 0, 1000],
  ['maxVramThresholdPct', 10, 100], ['minGpuResidencyPct', 20, 100], ['telemetryPollIntervalMs', 1000, 120000], ['dailyBudgetUsd', 0, 100000],
  ['monthlyBudgetUsd', 0, 1000000], ['budgetWarningPct', 10, 100], ['localProxyPort', 1024, 65535], ['fontSizePx', 11, 18],
];
const ENUM_SETS: ReadonlyArray<[keyof MatrixSettings, ReadonlyArray<string>]> = [
  ['sandboxMode', ['TIER1_KERNEL', 'TIER2_CONTAINER']], ['checkpointCleanupMode', ['auto', 'manual']], ['vramOverflowAction', ['QUEUE', 'UNLOAD_IDLE', 'CLOUD_FLASH']],
  ['defaultStartView', ['launchpad', 'dag']], ['uiTheme', ['graphite', 'ink', 'contrast', 'dusk', 'mochi', 'system']], ['uiDensity', ['compact', 'cozy', 'comfortable']],
  ['glassIntensity', ['high', 'reduced', 'solid']], ['composerSendKey', ['ctrl-enter', 'enter']],
  ['importedGraphMode', ['read-only', 'forkable']], ['globalAutomationNoWorkspaceMode', ['quick_chat', 'require_workspace']],
  ['memoryBackend', ['builtin', 'mcp', 'none']], ['thinkingVerbosity', ['concise', 'verbose']], ['contextWindowCapMode', ['auto', 'full', 'custom']], ['coldResumeMode', ['compact', 'ask', 'full']], ['anthropicCacheTtl', ['5m', '1h']], ['openaiCacheRetention', ['in_memory', '24h']],
];

/** Resolves the sweet-spot / global-max / per-model context cap from settings (`null` disables the cap, `undefined` keeps auto). */
export function resolveSweetSpotCapTokens(
  settings?: Pick<MatrixSettings, 'contextWindowCapMode' | 'contextWindowCapTokens' | 'modelContextCaps'> | null,
  modelKey?: string,
): number | null | undefined {
  const mode = settings?.contextWindowCapMode ?? 'auto';
  const rawGlobal = Number(settings?.contextWindowCapTokens ?? 200_000);
  const globalCap = mode === 'full'
    ? null
    : mode === 'custom'
      ? (Number.isFinite(rawGlobal) ? Math.max(16_000, Math.min(2_000_000, Math.round(rawGlobal))) : 200_000)
      : undefined;
  const rawModel = modelKey ? settings?.modelContextCaps?.[modelKey] : undefined;
  if (typeof rawModel === 'number' && Number.isFinite(rawModel) && rawModel > 0) {
    const modelCap = Math.max(16_000, Math.min(2_000_000, Math.round(rawModel)));
    return typeof globalCap === 'number' ? Math.min(globalCap, modelCap) : modelCap;
  }
  return globalCap;
}

/** Resolves effective `maxOutputTokens` (`undefined` when `0`/unset = Auto, or explicit cap with `16384` floor for high/max thinking). */
export function resolveEffectiveMaxOutputTokens(
  maxOutputTokens?: number,
  thinkingLevel?: ThinkingLevel,
): number | undefined {
  if (typeof maxOutputTokens !== 'number' || !Number.isFinite(maxOutputTokens) || maxOutputTokens <= 0) {
    return undefined;
  }
  const rounded = Math.round(maxOutputTokens);
  if (thinkingLevel === 'high' || thinkingLevel === 'max') {
    return Math.min(131072, Math.max(rounded, 16384));
  }
  return rounded;
}

/** Deep-clones a `MatrixSettings` object. */
export function cloneMatrixSettings(s: MatrixSettings): MatrixSettings {
  const roleOverrides: OrchestrationSettings['roleOverrides'] = {};
  for (const r of ROLES) if (s.orchestration.roleOverrides[r]) roleOverrides[r] = { ...s.orchestration.roleOverrides[r]! };
  return {
    ...s, defaultRoles: { planner: { ...s.defaultRoles.planner }, coder: { ...s.defaultRoles.coder }, reviewer: { ...s.defaultRoles.reviewer } },
    localRuntimeUrls: { ...s.localRuntimeUrls }, approvedShellPrefixes: [...s.approvedShellPrefixes],
    shortcuts: { ...s.shortcuts }, modelThinkingDefaults: { ...s.modelThinkingDefaults }, modelContextCaps: { ...(s.modelContextCaps ?? {}) },
    customPricingCatalog: cloneCustomPricingCatalog(s.customPricingCatalog),
    compactionModel: s.compactionModel ? { ...s.compactionModel } : null,
    orchestration: { orchestrator: { ...s.orchestration.orchestrator }, subAgent: { ...s.orchestration.subAgent }, roleOverrides, maxSubAgentDepth: s.orchestration.maxSubAgentDepth, maxSubAgentSteps: s.orchestration.maxSubAgentSteps, defaultSwarmBudgetTokens: s.orchestration.defaultSwarmBudgetTokens ?? null },
    browserSafety: {
      engine: s.browserSafety?.engine ?? 'auto',
      ...(s.browserSafety?.customBinaryPath ? { customBinaryPath: s.browserSafety.customBinaryPath } : {}),
      networkBlocklist: [...(s.browserSafety?.networkBlocklist ?? [])],
      networkAllowlist: [...(s.browserSafety?.networkAllowlist ?? [])],
      ephemeralSessions: s.browserSafety?.ephemeralSessions ?? true,
      showHeadlessPreview: s.browserSafety?.showHeadlessPreview ?? false,
    },
  };
}

function mergeRoleCfg(base: RoleModelConfig, patch: unknown): RoleModelConfig {
  if (!patch || typeof patch !== 'object') return base;
  const p = patch as Partial<RoleModelConfig>, next = { ...base };
  if (typeof p.provider === 'string' && p.provider) next.provider = p.provider as ProviderId;
  if (typeof p.modelId === 'string' && p.modelId.trim()) next.modelId = p.modelId.trim();
  if (typeof p.apiKeyId === 'string' && p.apiKeyId.trim()) next.apiKeyId = p.apiKeyId.trim();
  else if (p.apiKeyId === null || p.apiKeyId === '') delete next.apiKeyId;
  if (typeof p.thinkingLevel === 'string' && THINKING_LEVELS.has(p.thinkingLevel as ThinkingLevel)) next.thinkingLevel = p.thinkingLevel as ThinkingLevel;
  if (patch.browserSafety && typeof patch.browserSafety === 'object') {
    const bp = patch.browserSafety as Partial<BrowserSafetySettings>;
    const allowedEngines: ReadonlyArray<BrowserEnginePreference> = ['auto', 'electron', 'chrome', 'edge', 'brave', 'chromium', 'custom'];
    if (typeof bp.engine === 'string' && allowedEngines.includes(bp.engine as BrowserEnginePreference)) next.browserSafety.engine = bp.engine as BrowserEnginePreference;
    if (typeof bp.customBinaryPath === 'string') next.browserSafety.customBinaryPath = bp.customBinaryPath.trim() || undefined;
    if (Array.isArray(bp.networkBlocklist)) next.browserSafety.networkBlocklist = bp.networkBlocklist.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).map(normalizeDomainRule).filter(Boolean);
    if (Array.isArray(bp.networkAllowlist)) next.browserSafety.networkAllowlist = bp.networkAllowlist.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).map(normalizeDomainRule).filter(Boolean);
    if (typeof bp.ephemeralSessions === 'boolean') next.browserSafety.ephemeralSessions = bp.ephemeralSessions;
    if (typeof bp.showHeadlessPreview === 'boolean') next.browserSafety.showHeadlessPreview = bp.showHeadlessPreview;
  }
  return next;
}

/** Validates and applies a partial settings patch onto `base`, returning a cloned `MatrixSettings`. */
export function applySettingsPatch(base: MatrixSettings, patch: Record<string, unknown>, strict: boolean): MatrixSettings {
  const next = cloneMatrixSettings(base), nextRec = next as unknown as Record<string, unknown>;
  if (patch.defaultRoles && typeof patch.defaultRoles === 'object') {
    const rp = patch.defaultRoles as Partial<AgentRoleRouting>;
    for (const r of ROLES) {
      const e = rp[r];
      if (e && typeof e === 'object') {
        if (typeof e.provider === 'string' && e.provider) next.defaultRoles[r].provider = e.provider as ProviderId;
        if (typeof e.modelId === 'string' && e.modelId.trim()) next.defaultRoles[r].modelId = e.modelId.trim();
      }
    }
  }
  if (patch.localRuntimeUrls && typeof patch.localRuntimeUrls === 'object') {
    const up = patch.localRuntimeUrls as Partial<LocalRuntimeUrls>;
    for (const k of URL_KEYS) if (typeof up[k] === 'string' && up[k]!.trim()) next.localRuntimeUrls[k] = up[k]!.trim().replace(/\/+$/, '');
  }
  for (const [key, min, max] of NUM_BOUNDS) {
    const v = patch[key as string];
    if (v === undefined) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max) nextRec[key as string] = v;
    else if (strict) throw new Error(`${String(key)} must be between ${min} and ${max}`);
  }
  if (patch.maxOutputTokens !== undefined) {
    const rawOut = patch.maxOutputTokens;
    if (typeof rawOut === 'number' && Number.isFinite(rawOut) && (rawOut === 0 || (rawOut >= 256 && rawOut <= 131072))) {
      next.maxOutputTokens = Math.round(rawOut);
    } else if (strict) {
      throw new Error('maxOutputTokens must be 0 (Auto) or between 256 and 131072');
    }
  }
  for (const key of BOOL_KEYS) if (typeof patch[key] === 'boolean') next[key] = patch[key] as boolean;
  for (const [key, allowed] of ENUM_SETS) {
    let val = patch[key as string];
    // DEV_COMPAT(MX-141): normalize legacy 'impromptu' setting value before v1.0.0 release
    if (key === 'globalAutomationNoWorkspaceMode' && val === 'impromptu') val = 'quick_chat';
    if (typeof val === 'string' && allowed.includes(val)) nextRec[key as string] = val;
  }
  if (patch.sandboxContainerImage !== undefined) {
    const rawImg = typeof patch.sandboxContainerImage === 'string' ? patch.sandboxContainerImage.trim() : '';
    if (!rawImg) next.sandboxContainerImage = DEFAULT_CONTAINER_IMAGE;
    else if (isSafeContainerImageName(rawImg)) next.sandboxContainerImage = rawImg;
    else if (strict) throw new Error('Invalid sandboxContainerImage name');
  }
  if (typeof patch.defaultProjectsDir === 'string') next.defaultProjectsDir = patch.defaultProjectsDir.trim();
  if (Array.isArray(patch.approvedShellPrefixes)) next.approvedShellPrefixes = patch.approvedShellPrefixes.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim());
  if (patch.shortcuts && typeof patch.shortcuts === 'object') for (const [k, v] of Object.entries(patch.shortcuts as Record<string, unknown>)) if (typeof v === 'string' && v.trim()) next.shortcuts[k] = v.trim();
  if (patch.modelThinkingDefaults && typeof patch.modelThinkingDefaults === 'object') for (const [k, v] of Object.entries(patch.modelThinkingDefaults as Record<string, unknown>)) if (k.trim() && typeof v === 'string' && THINKING_LEVELS.has(v as ThinkingLevel)) next.modelThinkingDefaults[k.trim()] = v as ThinkingLevel;
  if (patch.modelContextCaps && typeof patch.modelContextCaps === 'object') {
    next.modelContextCaps = next.modelContextCaps ?? {};
    for (const [k, v] of Object.entries(patch.modelContextCaps as Record<string, unknown>)) {
      const key = k.trim();
      if (!key) continue;
      if (v === null) delete next.modelContextCaps[key];
      else if (typeof v === 'number' && Number.isFinite(v) && v >= 16_000 && v <= 2_000_000) next.modelContextCaps[key] = Math.round(v);
      else if (strict) throw new Error(`Invalid modelContextCaps value for "${key}"`);
    }
  }
  if (patch.customPricingCatalog) next.customPricingCatalog = mergeCustomPricingPatch(next.customPricingCatalog ?? {}, patch.customPricingCatalog, strict);
  if (patch.compactionModel === null) next.compactionModel = null;
  else if (patch.compactionModel && typeof patch.compactionModel === 'object') {
    const baseCfg: RoleModelConfig = next.compactionModel ?? { ...next.orchestration.subAgent };
    next.compactionModel = mergeRoleCfg(baseCfg, patch.compactionModel);
  }
  if (patch.orchestration && typeof patch.orchestration === 'object') {
    const op = patch.orchestration as Record<string, unknown>;
    if (op.orchestrator) next.orchestration.orchestrator = mergeRoleCfg(next.orchestration.orchestrator, op.orchestrator);
    if (op.subAgent) next.orchestration.subAgent = mergeRoleCfg(next.orchestration.subAgent, op.subAgent);
    if (op.roleOverrides && typeof op.roleOverrides === 'object') for (const r of ROLES) if ((op.roleOverrides as Record<string, unknown>)[r] && typeof (op.roleOverrides as Record<string, unknown>)[r] === 'object') next.orchestration.roleOverrides[r] = mergeRoleCfg(next.orchestration.roleOverrides[r] ?? { ...next.defaultRoles[r], thinkingLevel: 'auto' }, (op.roleOverrides as Record<string, unknown>)[r]);
    if (typeof op.maxSubAgentDepth === 'number' && Number.isFinite(op.maxSubAgentDepth) && op.maxSubAgentDepth >= 0 && op.maxSubAgentDepth <= 3) next.orchestration.maxSubAgentDepth = Math.round(op.maxSubAgentDepth);
    else if (op.maxSubAgentDepth !== undefined && strict) throw new Error('maxSubAgentDepth must be between 0 and 3');
    if (typeof op.maxSubAgentSteps === 'number' && Number.isFinite(op.maxSubAgentSteps) && op.maxSubAgentSteps >= 1 && op.maxSubAgentSteps <= 250) next.orchestration.maxSubAgentSteps = Math.round(op.maxSubAgentSteps);
    else if (op.maxSubAgentSteps !== undefined && strict) throw new Error('maxSubAgentSteps must be between 1 and 250');
    if (op.defaultSwarmBudgetTokens === null) next.orchestration.defaultSwarmBudgetTokens = null;
    else if (typeof op.defaultSwarmBudgetTokens === 'number' && Number.isFinite(op.defaultSwarmBudgetTokens) && op.defaultSwarmBudgetTokens >= 100 && op.defaultSwarmBudgetTokens <= 10_000_000) next.orchestration.defaultSwarmBudgetTokens = Math.round(op.defaultSwarmBudgetTokens);
    else if (op.defaultSwarmBudgetTokens !== undefined && strict) throw new Error('defaultSwarmBudgetTokens must be null or between 100 and 10000000');
  }
  if (patch.browserSafety && typeof patch.browserSafety === 'object') {
    const bp = patch.browserSafety as Partial<BrowserSafetySettings>;
    const allowedEngines: ReadonlyArray<BrowserEnginePreference> = ['auto', 'electron', 'chrome', 'edge', 'brave', 'chromium', 'custom'];
    if (typeof bp.engine === 'string' && allowedEngines.includes(bp.engine as BrowserEnginePreference)) next.browserSafety.engine = bp.engine as BrowserEnginePreference;
    if (typeof bp.customBinaryPath === 'string') next.browserSafety.customBinaryPath = bp.customBinaryPath.trim() || undefined;
    if (Array.isArray(bp.networkBlocklist)) next.browserSafety.networkBlocklist = bp.networkBlocklist.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).map(normalizeDomainRule).filter(Boolean);
    if (Array.isArray(bp.networkAllowlist)) next.browserSafety.networkAllowlist = bp.networkAllowlist.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).map(normalizeDomainRule).filter(Boolean);
    if (typeof bp.ephemeralSessions === 'boolean') next.browserSafety.ephemeralSessions = bp.ephemeralSessions;
    if (typeof bp.showHeadlessPreview === 'boolean') next.browserSafety.showHeadlessPreview = bp.showHeadlessPreview;
  }
  return next;
}
