/**
 * @fileoverview Bounded sub-agent delegation runner with isolated checkpoints,
 * thinking-step capture, live user-input injection, and auto-cleanup of temp DAG nodes.
 */
import { randomUUID } from 'node:crypto';
import { narrowSandboxPolicy, type SandboxPolicy } from '../../../../../packages/sandbox/src/index.ts';
import type { AgentRole, ChatMessage, ConversationNodeRecord, ConversationNodeStatus, LLMProviderAdapter, NormalizedToolCall, ProviderId, ThinkingLevel, UsageLedgerRecord } from '../../../../../packages/shared-types/src/index.ts';
import type { ModelPricing } from '../../../../../packages/metering/src/index.ts';
import type { TurnsRepository } from '../../../../../packages/storage/src/index.ts';
import type { TurnStreamEventType } from '../../ipc/harness-contracts.ts';
import type { SubAgentStepLog } from '../../ipc/rules-subagent-contracts.ts';
import type { ToolExecContext } from '../turns/tools/agent-tools-executor.ts';
import { addUsageSample, computeTurnUsageSummary, createUsageAccumulator } from '../turns/context/turn-usage-recorder.ts';
import { buildStepWireMessages } from '../turns/context/context-compactor.helper.ts';
import { registerSubCheckpoint } from '../turns/turn-revert-service.ts';
import { resolveEffectiveMaxOutputTokens } from '../registry/matrix-settings.helper.ts';
import { buildSubAgentContext, executeSubAgentToolCalls, finalizeSubAgentFailure, finalizeSubAgentSuccess, isModel404, setupSubAgentDagAndStore } from './subagent-context.helper.ts';
import { ToolLoopDetector } from '../turns/guidance/loop-detector.ts';
import { appendReminderToLastToolMessage, formatSystemReminder } from '../turns/runtime/step-reminders.helper.ts';

type RoleCfg = { provider: ProviderId; modelId: string; apiKeyId?: string | null; thinkingLevel?: ThinkingLevel };
/** Orchestration & role model routing settings shape (compatible with MatrixSettings). */
export interface OrchestrationSettingsView {
  defaultRoles?: Record<string, RoleCfg>;
  defaultTemperature?: number; maxOutputTokens?: number; modelThinkingDefaults?: Record<string, ThinkingLevel>; customPricingCatalog?: Record<string, ModelPricing>;
  orchestration?: { orchestrator?: RoleCfg; subAgent?: RoleCfg; roleOverrides?: Record<string, RoleCfg>; maxSubAgentDepth?: number; maxSubAgentSteps?: number };
}

/** Resolved model and thinking level for a delegated sub-agent. */
export interface ResolvedSubAgentModel { provider: ProviderId; modelId: string; apiKeyId?: string | null; thinkingLevel?: ThinkingLevel; }

/** Parameters accepted by {@link runSubAgentDelegation}. */
export interface SubAgentDelegationParams {
  subagentId?: string; fastPath?: boolean; task: string; role?: string; targetFiles?: string[]; thinkingLevel?: ThinkingLevel;
  priorMessages?: ChatMessage[]; consumeUserInputs?: () => string[]; onStep?: (step: SubAgentStepLog) => void; onCleanupNode?: (childNodeId: string) => void;
  workspaceSettings?: ToolExecContext['workspaceSettings']; authorizeTool?: ToolExecContext['authorizeTool']; depth: number; isolation?: 'shared' | 'worktree';
  parentTarget: { mode: 'project' | 'quick_chat'; workspaceId?: string; projectId?: string; nodeId?: string; turnId?: string; checkpointId?: string; provider: ProviderId; modelId: string; apiKeyId?: string | null; isTemporary?: boolean };
  parentTurnId?: string; parentCheckpointId?: string;
  budgetUsd?: number | null; budgetTokens?: number | null; maxSteps?: number;
  getLiveBudget?: () => { budgetUsd?: number | null; budgetTokens?: number | null; maxSteps?: number };
  onLiveUsage?: (usage: { totalTokens: number; costUsd: number }) => void;
  parentSandboxPolicy?: SandboxPolicy; childSandboxOverrides?: Partial<SandboxPolicy>;
  rt: { workspaceDir?: string; memoryWorkspaceDir?: string; dagRepo?: { createNode(n: ConversationNodeRecord): void; createEdge(e: { id: string; projectId: string; sourceNodeId: string; targetNodeId: string; edgeType: 'SEQUENTIAL'; createdAt: string }): void; updateNodeStatus(id: string, status: ConversationNodeStatus): void }; dagLifecycle?: { deleteNode(id: string, cascade?: boolean): unknown }; turnsRepo?: TurnsRepository; usageRepo?: { recordUsage(r: UsageLedgerRecord): void }; provRepo?: ToolExecContext['provRepo']; turnService?: ToolExecContext['turnService']; backgroundTaskManager?: ToolExecContext['backgroundTaskManager']; scanner?: ToolExecContext['scanner']; skillsManager?: ToolExecContext['skillsManager']; mcpRegistry?: ToolExecContext['mcpRegistry']; dlpFirewall?: ToolExecContext['dlpFirewall']; tasksRepo?: ToolExecContext['tasksRepo']; fileLeaseGuard?: ToolExecContext['fileLeaseGuard']; isSharedTree?: boolean; mailbox?: unknown; artifactStore?: unknown; worktreeCoordinator?: unknown } | null;
  settings?: OrchestrationSettingsView; projectOverrides?: OrchestrationSettingsView; signal: AbortSignal; checkpointId?: string;
  emitProgress: (message: string, meta?: Record<string, unknown>) => void;
  resolveAdapter: (provider: ProviderId, activeApiKeyId?: string | null) => Promise<{ adapter?: LLMProviderAdapter; apiKeyId: string | null; isFreeTier?: boolean; fallbackReason?: string }>;
  executeTool: (ctx: ToolExecContext, call: NormalizedToolCall) => Promise<{ output: string; diffText?: string; editedFile?: string }>;
}

/** Resolves sub-agent provider/model/thinkingLevel, giving explicit project `orchestration.subAgent` precedence over global `roleOverrides`. */
export function resolveSubAgentModel(settings: OrchestrationSettingsView | undefined, requestedRole: string | undefined, fallback: ResolvedSubAgentModel, projectOverrides?: OrchestrationSettingsView): ResolvedSubAgentModel {
  const roleKey = requestedRole?.trim() || 'subagent', pOrch = projectOverrides?.orchestration, sOrch = settings?.orchestration;
  const pick = (c?: { provider?: ProviderId; modelId?: string; apiKeyId?: string | null; thinkingLevel?: ThinkingLevel }) => (c?.provider && c?.modelId ? c : undefined);
  const candidate = pick(pOrch?.roleOverrides?.[roleKey]) ?? pick(pOrch?.subAgent) ?? pick(sOrch?.roleOverrides?.[roleKey]) ?? pick(sOrch?.subAgent) ?? pick(settings?.defaultRoles?.[roleKey]);
  if (candidate) {
    const apiKeyId = candidate.apiKeyId ?? (candidate.provider === fallback.provider ? fallback.apiKeyId : undefined);
    return { provider: candidate.provider!, modelId: candidate.modelId!, ...(apiKeyId !== undefined ? { apiKeyId } : {}), thinkingLevel: fallback.thinkingLevel ?? candidate.thinkingLevel ?? pOrch?.subAgent?.thinkingLevel ?? sOrch?.subAgent?.thinkingLevel };
  }
  return { ...fallback, thinkingLevel: fallback.thinkingLevel ?? pOrch?.subAgent?.thinkingLevel ?? sOrch?.subAgent?.thinkingLevel };
}

/** Runs a bounded child agent turn with isolated checkpointing, step logs, and temporary DAG cleanup. */
export async function runSubAgentDelegation(params: SubAgentDelegationParams): Promise<Record<string, unknown>> {
  const { task, role, targetFiles, thinkingLevel, depth, parentTarget, rt, settings, signal, checkpointId, emitProgress, resolveAdapter, executeTool } = params;
  if (depth >= Math.max(1, Number(settings?.orchestration?.maxSubAgentDepth ?? 1))) return { ok: false, error: 'Maximum sub-agent delegation depth reached.' };
  if (!task?.trim()) return { ok: false, error: 'Sub-agent task must be non-empty.' };

  const childRole = (role?.trim() || 'subagent') as AgentRole;
  const resolved = resolveSubAgentModel(settings, childRole, { provider: parentTarget.provider, modelId: parentTarget.modelId, apiKeyId: parentTarget.apiKeyId, thinkingLevel }, params.projectOverrides);
  const childThinking: ThinkingLevel = thinkingLevel ?? resolved.thinkingLevel ?? params.projectOverrides?.orchestration?.subAgent?.thinkingLevel ?? settings?.orchestration?.subAgent?.thinkingLevel ?? settings?.modelThinkingDefaults?.[`${resolved.provider}::${resolved.modelId}`] ?? 'auto';
  const subId = params.subagentId?.trim() || `sub-${randomUUID().slice(0, 12)}`, subCkptId = checkpointId || `ckpt-${subId}`;
  const scrub = (s: string) => rt?.dlpFirewall?.scrub(s).sanitizedText ?? s;

  let seq = 0, stepSeq = 0;
  const { childNodeId, turnStore, assistantTurnId } = setupSubAgentDagAndStore({ fastPath: params.fastPath, parentTarget, rt, subId, subCkptId, childRole, task, provider: resolved.provider, modelId: resolved.modelId });
  const provTurnId = params.parentTurnId ?? parentTarget.turnId ?? assistantTurnId ?? subId;
  const parentCkptId = params.parentCheckpointId ?? parentTarget.checkpointId;
  if (parentCkptId && rt?.workspaceDir && subCkptId && subCkptId !== parentCkptId) {
    registerSubCheckpoint(rt.workspaceDir, parentCkptId, subCkptId);
  }
  const pushStep = (s: Omit<SubAgentStepLog, 'seq' | 'createdAt'>) => params.onStep?.({ ...s, seq: ++stepSeq, createdAt: new Date().toISOString() });
  const emitTurn = (eventType: TurnStreamEventType, payload: Record<string, unknown>, toolName?: string) => {
    if (turnStore && assistantTurnId) turnStore.appendEvent({ turnId: assistantTurnId, seq: ++seq, eventType, ...(toolName ? { toolName } : {}), payload });
  };

  emitProgress(`Delegating to ${childRole} (${resolved.provider}/${resolved.modelId})`, { subagentId: subId, childNodeId, role: childRole, checkpointId: subCkptId });
  const t0 = Date.now(), editedFiles = new Set<string>(), usageAcc = createUsageAccumulator(resolved.modelId);
  let summary = '', reasoningText = '', stepsExecuted = 0, resolvedApiKeyId: string | null = null, resolvedIsFreeTier = false;
  let activeProvider = resolved.provider, activeModelId = resolved.modelId;

  try {
    const { adapter, apiKeyId, isFreeTier, fallbackReason } = await resolveAdapter(resolved.provider, resolved.apiKeyId);
    resolvedApiKeyId = apiKeyId; resolvedIsFreeTier = Boolean(isFreeTier);
    if (!adapter?.chatStream || fallbackReason) {
      const error = fallbackReason ?? `No adapter for ${resolved.provider}`;
      if (turnStore && assistantTurnId) turnStore.updateTurnOutcome(assistantTurnId, { status: 'FAILED', content: error, completedAt: new Date().toISOString() });
      if (childNodeId) rt?.dagRepo?.updateNodeStatus(childNodeId, 'FAILED' as ConversationNodeStatus);
      emitProgress(`Sub-agent (${childRole}) failed`, { status: 'FAILED', subagentId: subId, childNodeId, role: childRole, provider: resolved.provider, modelId: resolved.modelId, checkpointId: subCkptId, editedFiles: [], error, removedFromGraph: Boolean(childNodeId) });
      return { ok: false, status: 'FAILED', subagentId: subId, childNodeId, checkpointId: subCkptId, error, provider: resolved.provider, modelId: resolved.modelId, role: childRole, editedFiles: [] };
    }
    const includeBuiltinMemory = (params.settings?.memoryBackend ?? 'builtin') === 'builtin';
    const effectiveChildSandboxPolicy = params.parentSandboxPolicy
      ? narrowSandboxPolicy(params.parentSandboxPolicy, params.childSandboxOverrides)
      : undefined;
    if (effectiveChildSandboxPolicy && params.emitProgress) {
      emitProgress(`Sandbox policy inherited (${effectiveChildSandboxPolicy.requestedTier}, net=${effectiveChildSandboxPolicy.networkMode})`, { subagentId: subId });
    }
    const { tools, messages, toolCtx } = buildSubAgentContext({ childRole, task, targetFiles, priorMessages: params.priorMessages, parentTarget, rt, subId, childNodeId, turnId: provTurnId, subCkptId, provider: resolved.provider, modelId: resolved.modelId, apiKeyId, includeBuiltinMemory, thinkingVerbosity: settings?.thinkingVerbosity, workspaceSettings: params.workspaceSettings, authorizeTool: params.authorizeTool, signal, isolation: params.isolation });
    let activeAdapter = adapter, activeKeyId = apiKeyId, retried404 = false, hitMaxSteps = false;
    const drainInputs = () => { for (const msg of params.consumeUserInputs?.() ?? []) { messages.push({ role: 'user', content: msg }); pushStep({ kind: 'user', text: msg }); } };
    const settingsMaxSteps = Math.max(1, Math.min(250, Number(settings?.orchestration?.maxSubAgentSteps ?? 50)));
    const initialMaxSteps = params.maxSteps !== undefined ? Math.max(1, Math.min(settingsMaxSteps, Math.floor(params.maxSteps))) : settingsMaxSteps;
    const effectiveMaxOutputTokens = resolveEffectiveMaxOutputTokens(settings?.maxOutputTokens, childThinking);
    const loopDetector = new ToolLoopDetector();
    for (let step = 0; step < Math.min(params.getLiveBudget?.().maxSteps ?? initialMaxSteps, settingsMaxSteps); step++) {
      if (signal.aborted) throw signal.reason ?? Object.assign(new Error('Sub-agent aborted'), { name: 'AbortError' });
      drainInputs();
      if (step > 0 && summary && !summary.endsWith('\n\n')) { const sep = summary.endsWith('\n') ? '\n' : '\n\n'; summary += sep; emitTurn('assistant_delta', { text: sep }); }
      if (step > 0 && reasoningText && !reasoningText.endsWith('\n\n')) { reasoningText += '\n\n'; emitTurn('thought_delta', { text: '\n\n' }); }
      stepsExecuted++;
      let stepText = '', stepThought = '', pendingThinking = '';
      const calls: NormalizedToolCall[] = [];
      const thinkingBlocks: Array<{ type: 'thinking'; thinking: string; signature: string } | { type: 'redacted_thinking'; data: string }> = [];
      const streamStep = async () => {
        for await (const c of activeAdapter.chatStream({ modelId: activeModelId, role: childRole, messages: buildStepWireMessages(messages), tools, temperature: settings?.defaultTemperature, maxOutputTokens: effectiveMaxOutputTokens, thinkingLevel: childThinking, cacheKey: subId }, activeKeyId, signal)) {
          if (c.type === 'thought') {
            const rawThought = c.text ?? c.reasoningContent;
            if (rawThought) { const t = scrub(rawThought); if (c.text) pendingThinking += c.text; stepThought += t; reasoningText += t; emitTurn('thought_delta', { text: t }); }
            if (c.redactedData) thinkingBlocks.push({ type: 'redacted_thinking', data: c.redactedData });
            else if (c.signature) {
              const prev = thinkingBlocks.at(-1);
              if (!c.text && !pendingThinking && prev?.type === 'thinking') prev.signature += c.signature;
              else { thinkingBlocks.push({ type: 'thinking', thinking: pendingThinking, signature: c.signature }); pendingThinking = ''; }
            }
          } else if (c.type === 'text' && c.text) { const t = scrub(c.text); stepText += t; summary += t; emitTurn('assistant_delta', { text: t }); }
          else if (c.type === 'tool_call' && c.toolCall) calls.push(c.toolCall);
          else if (c.type === 'usage' && c.usage) {
            addUsageSample(usageAcc, c.usage);
            const live = computeTurnUsageSummary(usageAcc, { provider: activeProvider, apiKeyId: resolvedApiKeyId, isFreeTier: resolvedIsFreeTier, customCatalog: settings?.customPricingCatalog });
            params.onLiveUsage?.({ totalTokens: live.totalTokens, costUsd: live.costUsd });
            const b = params.getLiveBudget?.() ?? { budgetUsd: params.budgetUsd, budgetTokens: params.budgetTokens };
            if (b.budgetTokens != null && b.budgetTokens > 0 && live.totalTokens >= b.budgetTokens) {
              throw new Error(`Sub-agent budget exceeded (${live.totalTokens} >= ${b.budgetTokens} tokens).`);
            }
            if (b.budgetUsd != null && b.budgetUsd > 0 && live.costUsd >= b.budgetUsd) {
              throw new Error(`Sub-agent budget exceeded ($${live.costUsd.toFixed(4)} >= $${b.budgetUsd.toFixed(4)}).`);
            }
          }
        }
      };
      try { await streamStep(); } catch (err) {
        if (retried404 || signal.aborted || !isModel404(err) || (activeProvider === parentTarget.provider && activeModelId === parentTarget.modelId)) throw err;
        const fb = await resolveAdapter(parentTarget.provider, parentTarget.apiKeyId);
        if (!fb.adapter?.chatStream || fb.fallbackReason) throw err;
        retried404 = true; activeAdapter = fb.adapter; activeKeyId = fb.apiKeyId; resolvedApiKeyId = fb.apiKeyId; resolvedIsFreeTier = Boolean(fb.isFreeTier);
        activeProvider = parentTarget.provider; activeModelId = parentTarget.modelId;
        toolCtx.provider = activeProvider; toolCtx.modelId = activeModelId; toolCtx.apiKeyId = activeKeyId; usageAcc.resolvedModel = activeModelId;
        stepText = ''; stepThought = ''; pendingThinking = ''; calls.length = 0; thinkingBlocks.length = 0;
        emitProgress(`Sub-agent model 404; retrying with parent ${activeProvider}/${activeModelId}`, { subagentId: subId, childNodeId, provider: activeProvider, modelId: activeModelId });
        await streamStep();
      }
      if (stepThought.trim()) pushStep({ kind: 'thought', text: stepThought.trim().slice(0, 800) });
      if (calls.length === 0) break;
      messages.push({ role: 'assistant', content: stepText || '', toolCalls: calls, ...(thinkingBlocks.length ? { thinkingBlocks } : {}), ...(stepThought ? { reasoningContent: stepThought } : {}) });
      await executeSubAgentToolCalls({ calls, toolCtx, executeTool, messages, editedFiles, signal, subId, childNodeId, scrub, loopDetector, emitProgress, emitTurn, pushStep });
      const esc = loopDetector.consumePendingEscalation();
      if (esc?.level === 'block_report' && esc.blockReport) { summary += (summary ? '\n\n' : '') + esc.blockReport; break; }
      if ((esc?.level === 'nudge' || esc?.level === 'reflect') && esc.message) appendReminderToLastToolMessage(messages, formatSystemReminder([esc.message]));
      drainInputs();
      if (step + 1 >= Math.min(params.getLiveBudget?.().maxSteps ?? initialMaxSteps, settingsMaxSteps)) hitMaxSteps = true;
    }
    if (hitMaxSteps && !signal.aborted && !summary.trim()) {
      try {
        messages.push({ role: 'user', content: 'Step limit reached. Provide a concise final report of what you completed, files edited, verification results, and anything unfinished. Do not call tools.' });
        for await (const c of activeAdapter.chatStream({ modelId: activeModelId, role: childRole, messages: buildStepWireMessages(messages), tools: [], temperature: settings?.defaultTemperature, maxOutputTokens: Math.min(effectiveMaxOutputTokens || 2048, 2048), thinkingLevel: 'low', cacheKey: subId }, activeKeyId, signal)) {
          if (c.type === 'text' && c.text) { const t = scrub(c.text); summary += t; emitTurn('assistant_delta', { text: t }); }
          else if (c.type === 'usage' && c.usage) {
            addUsageSample(usageAcc, c.usage);
            const live = computeTurnUsageSummary(usageAcc, { provider: activeProvider, apiKeyId: resolvedApiKeyId, isFreeTier: resolvedIsFreeTier, customCatalog: settings?.customPricingCatalog });
            params.onLiveUsage?.({ totalTokens: live.totalTokens, costUsd: live.costUsd });
          }
        }
      } catch { /* non-fatal; finalizeSubAgentSuccess provides deterministic fallback */ }
    }
    return finalizeSubAgentSuccess({ parentTarget, rt, turnStore, assistantTurnId, provTurnId: params.fastPath ? undefined : provTurnId, childNodeId, subId, subCkptId, childRole, activeProvider, requestedModelId: resolved.modelId, resolvedApiKeyId, resolvedIsFreeTier, customCatalog: settings?.customPricingCatalog, usageAcc, summary, reasoningText, editedFiles, stepsExecuted, t0, emitProgress });
  } catch (err) {
    return finalizeSubAgentFailure({ err, signal, parentTarget, rt, turnStore, assistantTurnId, provTurnId: params.fastPath ? undefined : provTurnId, childNodeId, subId, subCkptId, childRole, activeProvider, activeModelId, requestedModelId: resolved.modelId, resolvedApiKeyId, resolvedIsFreeTier, customCatalog: settings?.customPricingCatalog, usageAcc, summary, reasoningText, editedFiles, t0, emitProgress });
  } finally {
    if (childNodeId) { try { if (params.onCleanupNode) params.onCleanupNode(childNodeId); else rt?.dagLifecycle?.deleteNode(childNodeId, false); } catch { /* best-effort */ } }
  }
}
