/**
 * @fileoverview Bridges Context Ledger load, cache/swap evaluation, cold-resume projection,
 * status emission, and post-turn shadow persistence cleanly out of `agent-turn-runner.ts`.
 */
import type { ChatMessage, LLMProviderAdapter, ProviderId } from '../../../../../../packages/shared-types/src/index.ts';
import type { PersistedTurnView } from '../../../ipc/harness-contracts.ts';
import type { FailedApproachRecord } from '../guidance/loop-detector.ts';
import { evaluateCacheAndSwapState, type CacheSwapState } from './cache-state.ts';
import { COLD_RESUME_SHORT_CHAT_THRESHOLD_TOKENS, estimateHistoryTokens, projectColdResumeHistory, type ColdResumeProjection } from './cold-resume-projector.ts';
import { classifyResumeIntentSemantic, type ResumeProfile } from './intent-router.ts';
import { createEmptyLedger, type ChatContextLedger, type FrozenCompactionEpoch, type LastExecutedModel } from './ledger-schema.ts';
import { loadChatLedger, saveChatLedger, type LedgerStoreLocation } from './ledger-store.ts';
import { updateShadowLedgerAfterTurn } from './ledger-updater.ts';
import type { ToolApprovalBroker } from '../guards/tool-approval-broker.ts';

export interface PrepareTurnLedgerResult {
  location: LedgerStoreLocation;
  ledger: ChatContextLedger;
  cacheState: CacheSwapState;
  projection: ColdResumeProjection;
  coldResumeMessages?: ChatMessage[];
  modelSwapNotice?: string;
}

/**
 * Loads the persisted ledger, evaluates cache warmth & model/role swaps, projects
 * cold-resume history when applicable, and emits status events for transparency.
 */
export async function prepareTurnLedger(params: {
  mode: 'project' | 'quick_chat';
  workspaceDir?: string;
  globalDbPath?: string;
  scopeKey: string;
  history: readonly PersistedTurnView[];
  prompt: string;
  nextProvider: ProviderId;
  nextModelId: string;
  nextApiKeyId?: string | null;
  nextIsStrictCoordinator: boolean;
  settings?: {
    anthropicCacheTtl?: '5m' | '1h';
    openaiCacheRetention?: 'in_memory' | '24h';
    coldResumeMode?: 'compact' | 'ask' | 'full';
  } | null;
  emitStatus: (payload: Record<string, unknown>) => void;
  resolveClassifier?: () => Promise<{ adapter: LLMProviderAdapter; modelId: string; apiKeyId: string | null } | null>;
  confirmColdResume?: (info: { profile: ResumeProfile; fullTokens: number; projectedTokens: number; savedTokens: number; reason: CacheSwapState['reason'] }) => Promise<'compact' | 'full'>;
  signal?: AbortSignal;
}): Promise<PrepareTurnLedgerResult> {
  const location: LedgerStoreLocation = {
    mode: params.mode,
    workspaceDir: params.workspaceDir,
    globalDbPath: params.globalDbPath,
    scopeKey: params.scopeKey,
  };
  let ledger = loadChatLedger(location);
  if (ledger.lastTurnIndex < 0 && params.history.length > 0) {
    const lastAsst = !ledger.lastExecutedModel ? [...params.history].reverse().find((t) => t.role === 'assistant') : undefined;
    const inferredLastModel: LastExecutedModel | undefined = lastAsst
      ? { provider: lastAsst.provider, modelId: lastAsst.modelId, apiKeyId: null, isStrictCoordinator: false, completedAt: lastAsst.completedAt || lastAsst.createdAt || new Date(0).toISOString() }
      : undefined;
    ledger = updateShadowLedgerAfterTurn({ ledger, transcript: params.history, lastExecutedModel: inferredLastModel });
  }
  const cacheState = evaluateCacheAndSwapState({
    lastExecutedModel: ledger.lastExecutedModel,
    nextProvider: params.nextProvider,
    nextModelId: params.nextModelId,
    nextApiKeyId: params.nextApiKeyId,
    nextIsStrictCoordinator: params.nextIsStrictCoordinator,
    settings: params.settings,
  });

  const coldResumeMode = params.settings?.coldResumeMode ?? 'compact';
  const shouldClassifySemantically = Boolean(
    !cacheState.isWarm
    && cacheState.reason !== 'model_swap'
    && cacheState.reason !== 'role_swap'
    && coldResumeMode !== 'full'
    && params.history.length > 0
    && estimateHistoryTokens(params.history) > COLD_RESUME_SHORT_CHAT_THRESHOLD_TOKENS
    && params.resolveClassifier,
  );

  let profileOverride: ResumeProfile | undefined;
  let classifierSource: 'semantic' | 'heuristic' = 'heuristic';
  if (shouldClassifySemantically && params.resolveClassifier) {
    const resolved = await params.resolveClassifier().catch(() => null);
    if (resolved?.adapter?.chatStream) {
      const sem = await classifyResumeIntentSemantic({
        prompt: params.prompt,
        cacheReason: cacheState.reason,
        currentTask: ledger.currentTask,
        recentSegments: ledger.segments.slice(-6),
        signal: params.signal,
        classifyWithLlm: async (messages, sig) => {
          let text = '';
          for await (const c of resolved.adapter.chatStream({
            modelId: resolved.modelId,
            role: 'planner',
            messages,
            temperature: 0,
            maxOutputTokens: 48,
            thinkingLevel: 'off',
          }, resolved.apiKeyId, sig)) {
            if (c.type === 'text' && c.text) text += c.text;
          }
          return text;
        },
      });
      profileOverride = sem.profile;
      classifierSource = sem.source;
    }
  }

  let projection = projectColdResumeHistory({
    history: params.history,
    ledger,
    cacheState,
    prompt: params.prompt,
    coldResumeMode,
    ...(profileOverride ? { profileOverride } : {}),
    nextModel: {
      provider: params.nextProvider,
      modelId: params.nextModelId,
      isStrictCoordinator: params.nextIsStrictCoordinator,
    },
  });

  if (coldResumeMode === 'ask' && projection.projected && params.confirmColdResume) {
    const choice = await params.confirmColdResume({
      profile: projection.profile,
      fullTokens: projection.fullTokens,
      projectedTokens: projection.projectedTokens,
      savedTokens: projection.savedTokens,
      reason: cacheState.reason,
    });
    if (choice === 'full') {
      projection = {
        projected: false,
        reason: 'mode_full',
        profile: projection.profile,
        fullTokens: projection.fullTokens,
        projectedTokens: projection.fullTokens,
        savedTokens: 0,
        ...(projection.modelSwapNotice ? { modelSwapNotice: projection.modelSwapNotice } : {}),
      };
    }
  }

  if (projection.modelSwapNotice) {
    params.emitStatus({
      state: 'MODEL_SWAP_HANDOFF',
      reason: cacheState.reason,
      swappedFrom: cacheState.swappedFrom,
      toProvider: params.nextProvider,
      toModelId: params.nextModelId,
      isStrictCoordinator: params.nextIsStrictCoordinator,
      message: projection.modelSwapNotice,
    });
  }
  if (projection.projected) {
    params.emitStatus({
      state: 'COLD_RESUME_PROJECTION',
      reason: cacheState.reason,
      profile: projection.profile,
      classifierSource,
      fullTokens: projection.fullTokens,
      projectedTokens: projection.projectedTokens,
      savedTokens: projection.savedTokens,
      message: `Cold-resume compacted ~${projection.fullTokens.toLocaleString()} -> ~${projection.projectedTokens.toLocaleString()} tokens (${projection.profile} profile).`,
    });
  }

  return {
    location,
    ledger,
    cacheState,
    projection,
    ...(projection.projected && projection.messages ? { coldResumeMessages: projection.messages } : {}),
    ...(projection.modelSwapNotice ? { modelSwapNotice: projection.modelSwapNotice } : {}),
  };
}

/**
 * Updates and atomically persists the shadow Context Ledger after a turn finishes.
 * Safe/best-effort: errors are swallowed so ledger I/O never fails a completed turn.
 */
export function persistShadowLedgerAfterTurn(params: {
  prepared: PrepareTurnLedgerResult;
  transcript: readonly PersistedTurnView[];
  provider: ProviderId;
  modelId: string;
  apiKeyId?: string | null;
  stickyUpstreamProvider?: string;
  frozenEpoch?: FrozenCompactionEpoch | null;
  isStrictCoordinator: boolean;
  failedApproaches?: readonly FailedApproachRecord[];
  activeTasks?: ReadonlyArray<{ id: string; title: string; status?: string }>;
}): void {
  try {
    const lastExecutedModel: LastExecutedModel = {
      provider: params.provider,
      modelId: params.modelId,
      apiKeyId: params.apiKeyId ?? null,
      ...(params.stickyUpstreamProvider ? { stickyUpstreamProvider: params.stickyUpstreamProvider } : {}),
      isStrictCoordinator: params.isStrictCoordinator,
      completedAt: new Date().toISOString(),
    };
    const updated = updateShadowLedgerAfterTurn({
      ledger: params.prepared.ledger,
      transcript: params.transcript,
      lastExecutedModel,
      ...(params.frozenEpoch !== undefined ? { frozenEpoch: params.frozenEpoch } : {}),
      failedApproaches: params.failedApproaches,
      activeTasks: params.activeTasks,
    });
    saveChatLedger(params.prepared.location, updated);
  } catch { /* best-effort shadow persistence */ }
}

/** Rebuilds and atomically persists a chat's Context Ledger from the remaining transcript after a revert. */
export function rebuildLedgerFromTranscript(params: {
  mode: 'project' | 'quick_chat';
  workspaceDir?: string;
  globalDbPath?: string;
  scopeKey: string;
  transcript: readonly PersistedTurnView[];
}): ChatContextLedger {
  const location: LedgerStoreLocation = {
    mode: params.mode,
    workspaceDir: params.workspaceDir,
    globalDbPath: params.globalDbPath,
    scopeKey: params.scopeKey,
  };
  const existing = loadChatLedger(location);
  const lastAssistant = [...params.transcript].reverse().find((t) => t.role === 'assistant');
  const lastExecutedModel: LastExecutedModel | undefined = lastAssistant
    ? {
        provider: lastAssistant.provider,
        modelId: lastAssistant.modelId,
        isStrictCoordinator: existing.lastExecutedModel?.provider === lastAssistant.provider && existing.lastExecutedModel?.modelId === lastAssistant.modelId
          ? existing.lastExecutedModel.isStrictCoordinator
          : false,
        completedAt: lastAssistant.completedAt || lastAssistant.createdAt,
      }
    : undefined;
  const rebuilt = updateShadowLedgerAfterTurn({
    ledger: createEmptyLedger(params.scopeKey),
    transcript: params.transcript,
    lastExecutedModel,
  });
  saveChatLedger(location, rebuilt);
  return rebuilt;
}

/** Creates an interactive pre-send confirmation callback wired through `ToolApprovalBroker`. */
export function createColdResumeConfirmer(params: {
  approvalBroker: ToolApprovalBroker;
  runId: string;
  nodeId: string;
  workspaceId?: string;
  mode: 'project' | 'quick_chat';
  conversationId?: string;
  emitStatus: (payload: Record<string, unknown>) => void;
  signal?: AbortSignal;
}) {
  return async (info: { profile: ResumeProfile; fullTokens: number; projectedTokens: number; savedTokens: number; reason: CacheSwapState['reason'] }): Promise<'compact' | 'full'> => {
    const preview = `Cold-resume detected (${info.reason}, profile: ${info.profile}).\nCompact context: ~${info.projectedTokens.toLocaleString()} tokens (saves ~${info.savedTokens.toLocaleString()} tokens vs ~${info.fullTokens.toLocaleString()} full history).`;
    const { approval, decision } = params.approvalBroker.requestApproval({
      workspaceId: params.workspaceId,
      runId: params.runId,
      nodeId: params.nodeId,
      mode: params.mode,
      conversationId: params.conversationId,
      capability: 'codeExec',
      toolName: 'cold_resume',
      conflictKind: 'cold_resume',
      targetPreview: preview,
      interactive: true,
      signal: params.signal,
    });
    params.emitStatus({ state: 'TOOL_APPROVAL_REQUIRED', ...approval });
    const res = await decision;
    params.emitStatus({ state: 'TOOL_APPROVAL_RESOLVED', approvalId: approval.approvalId, approved: res.approved, action: res.action, reason: res.reason });
    return res.action === 'full' || !res.approved ? 'full' : 'compact';
  };
}
