/** @fileoverview Async SSE agent turn orchestrator for Project DAG & Quick Chats. */
import { randomUUID } from 'node:crypto';
import type { NormalizedToolCall, NormalizedToolDefinition, ProviderId, ThinkingLevel } from '../../../../../packages/shared-types/src/index.ts';
import type { ApiKeysRepository, DagRepository, ProvenanceRepository, TurnsRepository, UsageLedgerRepository, WorkspaceTasksRepository } from '../../../../../packages/storage/src/index.ts';
import { DlpSecretFirewall, VaultEnclave } from '../../../../../packages/security-vault/src/index.ts';
import type { FetchLike } from '../../../../../packages/llm-gateway/src/index.ts';
import { normalizeChatMode } from '../../ipc/harness-contracts.ts';
import type { DeletePendingMessageInput, PersistedTurnView, StartTurnInput, StartTurnResult, TurnStreamEvent, UpdatePendingMessageInput } from '../../ipc/harness-contracts.ts';
import type { CustomizationsScanner } from '../customizations/customizations-scanner.ts';
import type { GlobalRegistryService } from '../registry/global-registry-service.ts';
import { resolveEffectiveMaxOutputTokens } from '../registry/matrix-settings.helper.ts';
import type { McpRegistryService } from '../customizations/mcp-registry-service.ts';
import type { SkillsManagerService } from '../customizations/skills-manager-service.ts';
import type { TurnExecutionService } from './turn-execution-service.ts';
import { createProjectTurnStore } from './turn-store.ts';
import { executeAgentTool, getModeToolDefinitions, type ToolExecContext } from './tools/agent-tools-executor.ts';
import { buildAgentMessages, runFallbackTurnStream } from './agent-turn-fallback.ts'; import { buildTurnBudgetHooks } from './context/budget-context-wiring.helper.ts';
import type { OrchestrationSettingsView } from '../subagents/subagent-runner.ts';
import type { SubAgentCompletionEvent, SubAgentManager } from '../subagents/subagent-manager.ts';
import { buildSubAgentToolHooks } from '../subagents/turn-subagent-wiring.helper.ts';
import { ToolApprovalBroker } from './guards/tool-approval-broker.ts'; import type { BackgroundTaskManager } from './runtime/background-task-manager.ts'; import { createAskUserHook } from './tools/ask-user-tool.helper.ts';
import type { SwarmArtifactStore } from '../swarm/swarm-artifact-store.ts'; import type { SwarmIpcMailbox } from '../swarm/swarm-ipc-mailbox.ts'; import type { SwarmOrchestrator } from '../swarm/swarm-orchestrator.ts'; import type { SwarmWorktreeCoordinator } from '../swarm/swarm-worktree-coordinator.ts';
import type { WorkspaceSettings } from '../workspace/workspace-settings-store.ts';
import type { SubAgentCompletionReceipt } from '../subagents/subagent-completion.helper.ts';
import { createToolAuthorizer, enqueueSubAgentContinuations, ensureStepSeparator, NodeContinuationQueue, resolveRunnerAdapter } from './turn-runner-helpers.ts';
import { createQuickChatToolAuthorizer } from './guards/quick-chat-workspace.helper.ts';
import { createTurnStreamEmitter } from './stream-event-emitter.ts';
import { resolveProactiveHistoryCharLimit } from './context/prompt-budget.ts';
import { applySmallWindowCompaction, buildStepWireMessages } from './context/context-compactor.helper.ts';
import { computeEffectiveContextBudget } from './context/context-window.helper.ts';
import { resolveSweetSpotCapTokens } from '../registry/matrix-settings.helper.ts';
import { addUsageSample, computeTurnUsageSummary, createUsageAccumulator } from './context/turn-usage-recorder.ts';
import { buildTurnAttachmentMeta, persistTurnAttachments, validateHarnessAttachments } from './context/attachment-storage.helper.ts';
import { executeTurnToolCalls, finalizeTurnFailure, finalizeTurnSuccess, resolveTurnTarget, runTurnPostLoopWrapUp, scrubObj, tryRecoverStreamError, type RunChannel, type TargetBinding } from './turn-finalizer.helper.ts';
import type { DaemonEventBus } from '../daemon/daemon-event-bus.ts';
import { ChatWorktreeService } from '../workspace/chat-worktree-service.ts';
import { FileLeaseGuard } from './guards/file-lease-guard.ts';
import { drainSteersIntoMessages, handleBusyScopeStart, maybeInjectMidTurnSteers, resolveActiveScopeKey, RunQueueManager } from './runtime/run-queue.helper.ts';
import { buildSessionEagerMcpTools, type SessionEagerMcpTools } from './guards/mcp-eager-tools.helper.ts';
import { buildPreExitTaskUpdateNudge, injectMidTurnTaskEdits, loadScopeTasks, reconcileTurnTasksOnEnd, TaskMutationTracker } from './runtime/turn-tasks-sync.helper.ts';
import { createCoordinatorEditGuard, filterStrictCoordinatorTools, resolveCoordinatorTurnConfig } from './guards/strict-coordinator.helper.ts'; import { subscribeSwarmContinuations } from './runtime/swarm-continuation.helper.ts';
import { resolveProjectScratchDir } from '../workspace/workspace-scratch.helper.ts';
import { FileFreshnessGuard } from './guards/file-freshness-guard.helper.ts'; import { appendReminderToLastToolMessage, formatSystemReminder, isBookkeepingOnlyStep, StepReminderTracker } from './runtime/step-reminders.helper.ts';
import { ToolLoopDetector, type FailedApproachRecord } from './guidance/loop-detector.ts'; import { evaluatePrematureFailure } from './guidance/failure-gate.ts';
import { createColdResumeConfirmer, persistShadowLedgerAfterTurn, prepareTurnLedger } from './ledger/turn-ledger-bridge.helper.ts'; import type { FrozenCompactionEpoch } from './ledger/ledger-schema.ts'; import { resolveInitialStickyUpstream, resolveStepCacheOptions, resolveStepWireOptions } from './context/prompt-cache.helper.ts';
import { createTurnStreamTagFilter } from './context/phase-marker-parser.helper.ts';

export interface ActiveWorkspaceRunnerView {
  workspaceId?: string; workspaceDir: string; projectId: string; dagRepo: DagRepository; dagLifecycle?: { deleteNode(id: string, cascade?: boolean): unknown }; turnsRepo: TurnsRepository; tasksRepo?: WorkspaceTasksRepository; usageRepo: UsageLedgerRepository; provRepo: ProvenanceRepository; keysRepo: ApiKeysRepository; enclave: VaultEnclave; dlpFirewall: DlpSecretFirewall; turnService: TurnExecutionService; scanner: CustomizationsScanner; skillsManager: SkillsManagerService; mcpRegistry: McpRegistryService; subagentManager?: SubAgentManager; backgroundTaskManager?: BackgroundTaskManager;
  swarmOrchestrator?: SwarmOrchestrator; swarmMailbox?: SwarmIpcMailbox; swarmArtifactStore?: SwarmArtifactStore; swarmWorktreeCoordinator?: SwarmWorktreeCoordinator;
  getWorkspaceSettings?: () => WorkspaceSettings; getSettings?: () => OrchestrationSettingsView & { sandboxMode: string; maxAgentSteps?: number; localRuntimeUrls?: Record<string, string> }; isTemporaryNode?: (nodeId: string) => boolean; getHandoffUpdatedAt?: (nodeId: string) => string | undefined;
}
export interface AgentTurnRunnerDeps { globalRegistry: GlobalRegistryService; getActiveWorkspace: () => ActiveWorkspaceRunnerView | null; getWorkspaceById?: (workspaceId?: string) => ActiveWorkspaceRunnerView | null; getAllWorkspaces?: () => ActiveWorkspaceRunnerView[]; approvalBroker?: ToolApprovalBroker; eventBus?: DaemonEventBus; fileLeaseGuard?: FileLeaseGuard; taskMutationTracker?: TaskMutationTracker; mcpRegistry?: McpRegistryService; scanner?: CustomizationsScanner; skillsManager?: SkillsManagerService; dlpFirewall?: DlpSecretFirewall; fetchFn?: FetchLike; ollamaBaseUrl?: string; getSubagentManager?: () => SubAgentManager | undefined; getBackgroundTaskManager?: () => BackgroundTaskManager | undefined; }
export type RunEventListener = (event: TurnStreamEvent) => void;
const MAX_STEPS = 25, FALLBACK_DLP = new DlpSecretFirewall();

/** Coordinates non-blocking SSE agent runs, tool execution loops, approvals, and sub-agent continuations. */
export class AgentTurnRunner {
  private readonly deps: AgentTurnRunnerDeps; private readonly approvalBroker: ToolApprovalBroker; private readonly fileLeaseGuard: FileLeaseGuard;
  private readonly runs = new Map<string, RunChannel>(); private readonly activeRunByScope = new Map<string, string>();
  private readonly nodeListeners = new Map<string, Set<(evt: Record<string, unknown>) => void>>();
  private readonly continuationQueue = new NodeContinuationQueue(); private readonly wiredManagers = new WeakSet<SubAgentManager>(); private readonly wiredSwarmWs = new WeakSet<object>(); private readonly subagentManagers = new Set<SubAgentManager>();
  private readonly runQueue = new RunQueueManager(); private readonly worktreeService = new ChatWorktreeService(); private readonly sessionEagerToolsByScope = new Map<string, SessionEagerMcpTools>(); private readonly sessionApprovedMcpToolsByScope = new Map<string, Set<string>>(); private readonly taskMutationTracker: TaskMutationTracker;
  constructor(deps: AgentTurnRunnerDeps) { this.deps = deps; this.approvalBroker = deps.approvalBroker ?? new ToolApprovalBroker(deps.eventBus); this.fileLeaseGuard = deps.fileLeaseGuard ?? new FileLeaseGuard(this.approvalBroker, deps.eventBus); this.taskMutationTracker = deps.taskMutationTracker ?? new TaskMutationTracker(); }
  subscribeNodeEvents(nodeId: string, listener: (evt: Record<string, unknown>) => void): () => void { const set = this.nodeListeners.get(nodeId) ?? new Set(); set.add(listener); this.nodeListeners.set(nodeId, set); return () => { set.delete(listener); if (set.size === 0) this.nodeListeners.delete(nodeId); }; }
  private emitNodeEvent(nodeId: string, evt: Record<string, unknown>): void { for (const fn of this.nodeListeners.get(nodeId) ?? []) fn(evt); }
  private ensureSwarmSubscription(ws: ActiveWorkspaceRunnerView | null): void { if (!ws?.swarmOrchestrator || !this.deps.eventBus || this.wiredSwarmWs.has(ws)) return; this.wiredSwarmWs.add(ws); subscribeSwarmContinuations({ ws, eventBus: this.deps.eventBus, queue: this.continuationQueue, createStore: createProjectTurnStore, startTurn: (i) => this.startTurn(i), awaitRun: (id) => this.runs.get(id)?.donePromise, getActiveRunId: (k) => this.getActiveRunId(k) }); }
  private ensureCompletionSubscription(ws: ActiveWorkspaceRunnerView | null): void {
    this.ensureSwarmSubscription(ws);
    const mgr = ws?.subagentManager; if (!mgr) return;
    this.subagentManagers.add(mgr); if (this.wiredManagers.has(mgr)) return;
    this.wiredManagers.add(mgr);
    mgr.onCompletion((evt: SubAgentCompletionEvent) => enqueueSubAgentContinuations({ evt, queue: this.continuationQueue, getWs: (wsId?: string) => (wsId && this.deps.getWorkspaceById ? this.deps.getWorkspaceById(wsId) : this.deps.getActiveWorkspace()), createStore: createProjectTurnStore, startTurn: (i) => this.startTurn(i), awaitRun: (id) => this.runs.get(id)?.donePromise, getActiveRunId: (k) => this.getActiveRunId(k), emitNodeEvent: (nid, p) => this.emitNodeEvent(nid, p) }));
  }
  /** Validates input/attachments, persists turns, and starts async streaming. */
  async startTurn(rawInput: StartTurnInput & { thinkingLevel?: ThinkingLevel }): Promise<StartTurnResult & { userTurnId?: string; userTurnIndex?: number; assistantTurnId?: string }> {
    const input = { ...rawInput, mode: normalizeChatMode(rawInput.mode) };
    const prompt = input.prompt?.trim() ?? ''; if (!prompt) throw new Error('Prompt must be a non-empty string.');
    validateHarnessAttachments(input.attachments);
    const target = resolveTurnTarget(this.deps, input), wsSettings = target.ws?.getWorkspaceSettings?.();
    const activeRunId = this.getActiveRunId(target.scopeKey);
    if (activeRunId) return handleBusyScopeStart({ activeRunId, scopeKey: target.scopeKey, input, prompt, runQueue: this.runQueue });
    this.ensureCompletionSubscription(target.ws);
    const scopeId = input.mode === 'project' ? (target.node?.id ?? input.nodeId ?? 'node') : (input.conversationId ?? 'quick_chat');
    const persisted = persistTurnAttachments({ mode: input.mode, workspaceDir: target.ws?.workspaceDir, globalDbPath: this.deps.globalRegistry.dbPath, scopeId, attachments: input.attachments });
    const runInput = persisted.hydrated.length ? { ...input, attachments: persisted.hydrated } : input;
    const attMeta = buildTurnAttachmentMeta(runInput, persisted.meta);
    const runId = randomUUID(), ckptId = input.mode === 'project' ? `ckpt-${randomUUID().slice(0, 12)}` : undefined, history = target.turnStore.getTranscript();
    const userTurn = target.turnStore.createTurn({ role: 'user', status: 'COMPLETED', provider: target.provider, modelId: target.modelId, content: prompt, attachments: attMeta, skills: input.skillNames, mcpTools: input.mcpServerIds });
    const assistantTurn = target.turnStore.createTurn({ role: 'assistant', status: 'STREAMING', provider: target.provider, modelId: target.modelId, content: '', reasoningText: '', skills: input.skillNames, mcpTools: input.mcpServerIds, checkpointId: ckptId });
    if (target.node && target.ws && !target.isTemporary) target.ws.dagRepo.updateNodeStatus(target.node.id, 'RUNNING', { activeProvider: target.provider, activeModelId: target.modelId });
    let resolveDone!: () => void;
    const channel: RunChannel = { controller: new AbortController(), replay: [], subscribers: new Set(), done: false, donePromise: new Promise<void>((r) => { resolveDone = r; }), resolveDone, ws: target.ws };
    this.runs.set(runId, channel); this.activeRunByScope.set(target.scopeKey, runId);
    void this.executeAsync(runId, assistantTurn.id, ckptId, runInput, target, history, channel, wsSettings ?? null);
    return { status: 'STARTED', runId, turnId: assistantTurn.id, userTurnId: userTurn.id, userTurnIndex: userTurn.turnIndex, assistantTurnId: assistantTurn.id, ...(ckptId ? { checkpointId: ckptId } : {}) };
  }
  subscribe(runId: string, listener: RunEventListener): (() => void) | null { const ch = this.runs.get(runId); if (!ch) return null; for (const evt of ch.replay) listener(evt); if (ch.done) return () => undefined; ch.subscribers.add(listener); return () => { ch.subscribers.delete(listener); }; }
  getActiveRunId(scopeKey: string): string | undefined { const key = resolveActiveScopeKey(this.activeRunByScope, scopeKey); const id = key ? this.activeRunByScope.get(key) : undefined, ch = id ? this.runs.get(id) : undefined; return ch && !ch.done ? id : undefined; }
  private resolveScopeKey(req: Pick<UpdatePendingMessageInput, 'mode' | 'nodeId' | 'conversationId' | 'workspaceId'>): string {
    const base = normalizeChatMode(req.mode) === 'project'
      ? `project:${req.workspaceId || this.deps.getActiveWorkspace()?.workspaceId || ''}:${req.nodeId ?? ''}`
      : `quick_chat:${req.conversationId ?? ''}`;
    return resolveActiveScopeKey(this.activeRunByScope, base) ?? base;
  }
  /** Updates a still-pending queued or steered message before the agent consumes it. */
  updatePendingMessage(req: UpdatePendingMessageInput): boolean {
    if (req.kind === 'steered') {
      const runId = req.runId || this.getActiveRunId(this.resolveScopeKey(req));
      return runId ? this.runQueue.updateSteer(runId, req.itemId, req.prompt) : false;
    }
    return this.runQueue.updateQueued(this.resolveScopeKey(req), req.itemId, req.prompt);
  }
  /** Deletes a still-pending queued or steered message before the agent consumes it. */
  deletePendingMessage(req: DeletePendingMessageInput): boolean {
    if (req.kind === 'steered') {
      const runId = req.runId || this.getActiveRunId(this.resolveScopeKey(req));
      return runId ? this.runQueue.removeSteer(runId, req.itemId) : false;
    }
    return this.runQueue.removeQueued(this.resolveScopeKey(req), req.itemId);
  }
  getActiveTurnCount(workspaceId?: string): number { let n = 0; for (const ch of this.runs.values()) if (!ch.done && (!workspaceId || ch.ws?.workspaceId === workspaceId)) n += 1; return n; }
  abortRun(runId: string): boolean { const ch = this.runs.get(runId); if (!ch || ch.done) return false; for (const [sk, id] of this.activeRunByScope) if (id === runId) { this.runQueue.clearScope(sk); if (sk.startsWith('project:')) { const nid = sk.indexOf(':', 8) >= 0 ? sk.slice(sk.lastIndexOf(':') + 1) : sk.slice(8); this.continuationQueue.clearNode(nid); const ws = ch.ws ?? this.deps.getActiveWorkspace(); void ws?.subagentManager?.cancelForParent(nid); ws?.backgroundTaskManager?.killForNode?.(nid); } } this.runQueue.drainSteers(runId); ch.controller.abort(Object.assign(new Error('Run aborted by user.'), { name: 'AbortError' })); return true; }
  async abortAndAwaitScope(scopeKey: string): Promise<boolean> { const key = resolveActiveScopeKey(this.activeRunByScope, scopeKey); const runId = key ? this.activeRunByScope.get(key) : undefined, ch = runId ? this.runs.get(runId) : undefined; if (!runId || !ch || ch.done) return false; this.abortRun(runId); await Promise.race([ch.donePromise, new Promise<void>((r) => setTimeout(r, 2500))]); return true; }
  abortAll(): void {
    this.approvalBroker.rejectAll();
    const mgrs = new Set<SubAgentManager>(this.subagentManagers);
    const actWs = this.deps.getActiveWorkspace();
    const fallbackMgr = this.deps.getSubagentManager?.();
    if (fallbackMgr) mgrs.add(fallbackMgr);
    if (actWs?.subagentManager) mgrs.add(actWs.subagentManager);
    actWs?.backgroundTaskManager?.killAll?.();
    for (const ws of this.deps.getAllWorkspaces?.() ?? []) { if (ws.subagentManager) mgrs.add(ws.subagentManager); ws.backgroundTaskManager?.killAll?.(); }
    for (const ch of this.runs.values()) { if (ch.ws?.subagentManager) mgrs.add(ch.ws.subagentManager); ch.ws?.backgroundTaskManager?.killAll?.(); }
    for (const mgr of mgrs) mgr.abortAll();
    for (const [id, ch] of this.runs.entries()) { if (ch.cleanupTimer) clearTimeout(ch.cleanupTimer); if (!ch.done) this.abortRun(id); }
  }
  async sendSubAgentMessage(subagentId: string, prompt: string) { const ws = this.deps.getActiveWorkspace(); if (!ws?.subagentManager) throw new Error('Sub-agent manager unavailable.'); return ws.subagentManager.sendMessage(subagentId, prompt, { projectId: ws.projectId, rt: ws, settings: ws.getSettings?.(), emitProgress: () => undefined, resolveAdapter: (p, k) => this.resolveAdapter(p, ws, k), executeTool: executeAgentTool }); }
  private resolveAdapter(provider: ProviderId, ws: ActiveWorkspaceRunnerView | null, activeApiKeyId?: string | null, modelId?: string) { return resolveRunnerAdapter({ provider, keysRepo: ws?.keysRepo ?? this.deps.globalRegistry.vault.keysRepo, enclave: ws?.enclave ?? this.deps.globalRegistry.vault.enclave, localRuntimeUrls: (ws?.getSettings?.() ?? this.deps.globalRegistry.settings.getGlobalSettings()).localRuntimeUrls, ollamaBaseUrl: this.deps.ollamaBaseUrl, fetchFn: this.deps.fetchFn, activeApiKeyId, modelId }); }

  private async executeAsync(runId: string, turnId: string, ckptId: string | undefined, input: StartTurnInput & { thinkingLevel?: ThinkingLevel }, target: TargetBinding, history: PersistedTurnView[], ch: RunChannel, workspaceSettings: WorkspaceSettings | null): Promise<void> {
    const dlp = target.ws?.dlpFirewall ?? this.deps.dlpFirewall ?? this.deps.globalRegistry.vault.dlpFirewall ?? FALLBACK_DLP, scanner = target.ws?.scanner ?? this.deps.scanner, mcpRegistry = target.ws?.mcpRegistry ?? this.deps.mcpRegistry;
    let fullContent = '', fullReasoning = '', pausedGate = false, resolvedApiKeyId: string | null = null, resolvedIsFreeTier = false, succeeded = false, reconciled = false, turnErrorMsg = ''; let execTarget: TargetBinding = target; const usageAcc = createUsageAccumulator(target.modelId);
    const { emit, flush: flushStream } = createTurnStreamEmitter({ runId, turnId, turnStore: target.turnStore, replay: ch.replay, subscribers: ch.subscribers }), t0 = Date.now(), sig = ch.controller.signal;
    const publishTurnBus = (topic: 'turn.started' | 'turn.completed' | 'turn.failed') => this.deps.eventBus?.publish({ topic, source: 'agent-turn-runner', ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}), payload: { runId, turnId, mode: input.mode, nodeId: target.node?.id, conversationId: target.conversationId, title: target.title, scopeKey: target.scopeKey, ...(topic === 'turn.failed' && turnErrorMsg ? { error: dlp.scrub(turnErrorMsg).sanitizedText.slice(0, 300) } : {}) } });
    const reconcileNow = () => { if (reconciled) return; reconciled = true; try { reconcileTurnTasksOnEnd({ mode: input.mode, ws: target.ws, workspaceId: target.workspaceId, quickChatTasks: this.deps.globalRegistry.quickChats.tasks, projectId: target.ws?.projectId, nodeId: target.node?.id, conversationId: target.conversationId, scopeKey: target.scopeKey, eventBus: this.deps.eventBus, emit }); } catch { /* best-effort task reconcile */ } };
    try {
      const settings = target.ws?.getSettings?.() ?? this.deps.globalRegistry.settings.getGlobalSettings();
      const keysRepo = target.ws?.keysRepo ?? this.deps.globalRegistry.vault.keysRepo;
      const impConv = target.conversationId ? this.deps.globalRegistry.quickChats.get(target.conversationId) : undefined;
      const chatOrch = input.mode === 'project' ? target.node?.orchestrationOverride : impConv?.orchestrationOverride;
      const effectiveSettings = chatOrch && (chatOrch.orchestrator || chatOrch.subAgent) ? { ...settings, orchestration: { ...(settings?.orchestration || {}), ...(chatOrch.orchestrator ? { orchestrator: chatOrch.orchestrator } : {}), ...(chatOrch.subAgent ? { subAgent: chatOrch.subAgent } : {}) } } : settings;
      const baseDisc = keysRepo.listDiscoveredModels({ provider: target.provider }).find((m) => m.modelId === target.modelId)?.defaultThinkingLevel;
      const baseThinking: ThinkingLevel = input.thinkingLevel ?? (baseDisc && baseDisc !== 'auto' ? baseDisc : undefined) ?? settings?.modelThinkingDefaults?.[`${target.provider}::${target.modelId}`] ?? settings?.orchestration?.orchestrator?.thinkingLevel ?? baseDisc ?? 'auto';
      const coord = resolveCoordinatorTurnConfig({ input, target, settings: effectiveSettings, quickChatOrchestrateEnabled: Boolean((impConv as { orchestrateEnabled?: boolean } | undefined)?.orchestrateEnabled), quickChatActiveApiKeyId: impConv?.activeApiKeyId ?? null, fallbackThinkingLevel: baseThinking });
      execTarget = coord.isStrictCoordinator ? { ...target, provider: coord.activeProvider, modelId: coord.activeModelId, role: 'planner' } : target;
      const thinkingLevel: ThinkingLevel = coord.isStrictCoordinator ? coord.activeThinkingLevel : baseThinking;
      usageAcc.resolvedModel = execTarget.modelId;
      if (coord.isStrictCoordinator) target.turnStore.updateTurnOutcome(turnId, { provider: execTarget.provider, modelId: execTarget.modelId });
      emit('turn_started', { runId, turnId, mode: input.mode, provider: execTarget.provider, modelId: execTarget.modelId, ...(coord.isStrictCoordinator ? { isStrictCoordinator: true } : {}), ...(ckptId ? { checkpointId: ckptId } : {}) });
      publishTurnBus('turn.started');
      if (sig.aborted) throw sig.reason ?? new Error('AbortError');
      let { adapter, apiKeyId, isFreeTier, fallbackReason } = await this.resolveAdapter(execTarget.provider, target.ws, coord.activeApiKeyId, execTarget.modelId);
      resolvedApiKeyId = apiKeyId; resolvedIsFreeTier = Boolean(isFreeTier);
      const rawMaxSteps = Number(settings?.maxAgentSteps ?? 50);
      const maxSteps = rawMaxSteps === 0 ? 1000 : Math.max(1, Math.min(500, Math.round(rawMaxSteps)));
      const discModel = keysRepo.listDiscoveredModels({ provider: execTarget.provider }).find((m) => m.modelId === execTarget.modelId);
      let warningCode: string | undefined;
      if (adapter?.chatStream && !fallbackReason) {
        const toolsEnabled = discModel?.supportsTools !== false;
        const includeBuiltinMemory = (settings?.memoryBackend ?? 'builtin') === 'builtin';
        let eager = this.sessionEagerToolsByScope.get(target.scopeKey);
        if (toolsEnabled && !eager) { eager = buildSessionEagerMcpTools(mcpRegistry, workspaceSettings); this.sessionEagerToolsByScope.set(target.scopeKey, eager); }
        let activeTools: NormalizedToolDefinition[] | undefined = toolsEnabled ? [...getModeToolDefinitions(input.mode, { includeBuiltinMemory }), ...(eager?.tools ?? [])] : undefined;
        if (coord.isStrictCoordinator) activeTools = filterStrictCoordinatorTools(activeTools);
        const quickChatDir = input.mode === 'quick_chat' && target.conversationId ? (this.deps.globalRegistry.quickChats.get(target.conversationId)?.workingDir || this.deps.globalRegistry.quickChats.getDefaultTempDir(target.conversationId)) : undefined;
        const execDirs = target.ws?.workspaceDir ? this.worktreeService.resolveExecutionDirs(target.ws.workspaceDir, input.mode === 'project' ? target.node?.isolatedWorkspacePath : undefined) : { fsWorkingDir: undefined, memoryWorkspaceDir: undefined };
        let scratchDir: string | undefined = input.mode === 'quick_chat' ? quickChatDir : undefined;
        if (input.mode === 'project' && execDirs.fsWorkingDir && target.node?.id) {
          try { scratchDir = resolveProjectScratchDir(execDirs.fsWorkingDir, target.node.id); } catch { scratchDir = undefined; }
        }
        const effectiveWsId = target.workspaceId ?? target.ws?.workspaceId;
        const readTasks = () => loadScopeTasks({ mode: input.mode, ws: target.ws, quickChatTasks: this.deps.globalRegistry.quickChats.tasks, projectId: target.ws?.projectId, nodeId: target.node?.id, conversationId: target.conversationId });
        const activeTasks = readTasks(); this.taskMutationTracker.consumeUserEdits(target.scopeKey);
        const contextBudget = computeEffectiveContextBudget({ provider: execTarget.provider, modelId: execTarget.modelId, contextWindow: discModel?.contextWindow, maxOutputTokens: settings?.maxOutputTokens, thinkingLevel, isFreeTier: resolvedIsFreeTier, sweetSpotCapTokens: resolveSweetSpotCapTokens(settings, `${execTarget.provider}::${execTarget.modelId}`), compactTriggerPct: settings?.autoCompactTriggerPct, customPricingCatalog: settings?.customPricingCatalog });
        const emitStatus = (p: Record<string, unknown>) => emit('status', p);
        const ledgerPrep = await prepareTurnLedger({ mode: input.mode, workspaceDir: target.ws?.workspaceDir, globalDbPath: this.deps.globalRegistry.dbPath, scopeKey: target.scopeKey, history, prompt: input.prompt, nextProvider: execTarget.provider, nextModelId: execTarget.modelId, nextApiKeyId: resolvedApiKeyId, nextIsStrictCoordinator: coord.isStrictCoordinator, settings, emitStatus, signal: sig, confirmColdResume: createColdResumeConfirmer({ approvalBroker: this.approvalBroker, runId, nodeId: target.node?.id ?? target.scopeKey, workspaceId: effectiveWsId, mode: input.mode, conversationId: target.conversationId, emitStatus, signal: sig }), resolveClassifier: async () => { const cfg = effectiveSettings?.compactionModel ?? effectiveSettings?.orchestration?.subAgent ?? { provider: execTarget.provider, modelId: execTarget.modelId, apiKeyId: resolvedApiKeyId ?? undefined }; const res = await this.resolveAdapter(cfg.provider, target.ws, cfg.apiKeyId ?? undefined, cfg.modelId); return res.adapter?.chatStream && !res.fallbackReason ? { adapter: res.adapter, modelId: cfg.modelId, apiKeyId: res.apiKeyId } : null; } });
        let nextFrozenEpoch: FrozenCompactionEpoch | null | undefined;
        const msgDeps = { workspaceDir: execDirs.fsWorkingDir, scanner, skillsManager: target.ws?.skillsManager ?? this.deps.skillsManager, mcpRegistry, toolsEnabled: Boolean(activeTools?.length), includeBuiltinMemory, workspaceSettings, quickChatWorkingDir: quickChatDir, scratchDir, priorBranchContext: target.node?.cognitiveHandoffMd && !(target.node.source && target.node.source !== 'matrix' && history.length > 0 && !target.node.cognitiveHandoffMd.includes('### Upstream Source:')) ? target.node.cognitiveHandoffMd : undefined, priorBranchUpdatedAt: target.node?.id ? target.ws?.getHandoffUpdatedAt?.(target.node.id) : undefined, contextBudget, activeTasks, thinkingVerbosity: settings?.thinkingVerbosity, isStrictCoordinator: coord.isStrictCoordinator, ...(ledgerPrep.ledger.frozenEpoch ? { frozenEpoch: ledgerPrep.ledger.frozenEpoch } : {}), onEpochComputed: (ep: FrozenCompactionEpoch | null) => { nextFrozenEpoch = ep; }, ...(ledgerPrep.coldResumeMessages ? { coldResumeMessages: ledgerPrep.coldResumeMessages } : {}), ...(ledgerPrep.modelSwapNotice ? { modelSwapNotice: ledgerPrep.modelSwapNotice } : {}) };
        const messages = applySmallWindowCompaction(buildAgentMessages(input, history, msgDeps), { contextWindow: discModel?.contextWindow, modelId: execTarget.modelId, title: target.title, prompt: input.prompt });
        const fileFreshnessGuard = new FileFreshnessGuard(); if (input.mode === 'project') fileFreshnessGuard.seedMentionedFiles(execDirs.fsWorkingDir, input.filePaths, workspaceSettings?.folders); const reminderTracker = new StepReminderTracker();
        let approvedMcpTools = this.sessionApprovedMcpToolsByScope.get(target.scopeKey);
        if (!approvedMcpTools) { approvedMcpTools = new Set<string>(); this.sessionApprovedMcpToolsByScope.set(target.scopeKey, approvedMcpTools); }
        const authorizeTool = input.mode === 'quick_chat' && target.conversationId ? createQuickChatToolAuthorizer({ runId, conversationId: target.conversationId, workspaceId: effectiveWsId, quickChatStore: this.deps.globalRegistry.quickChats, approvalBroker: this.approvalBroker, signal: sig, emitStatus, approvedMcpTools }) : createToolAuthorizer({ runId, nodeId: target.node?.id ?? target.scopeKey, workspaceId: effectiveWsId, workspaceDir: execDirs.fsWorkingDir, scratchDir, getWorkspaceSettings: () => target.ws?.getWorkspaceSettings?.() ?? workspaceSettings, workspaceSettings, approvalBroker: this.approvalBroker, signal: sig, emitStatus, approvedMcpTools });
        const budgetHooks = buildTurnBudgetHooks({ mode: input.mode, provider: execTarget.provider, modelId: execTarget.modelId, apiKeyId: resolvedApiKeyId, isFreeTier: resolvedIsFreeTier, nodeId: target.node?.id, conversationId: target.conversationId, projectId: target.ws?.projectId, usageAcc, getStep: () => currentStep, maxSteps, effectiveContextTokens: contextBudget.effectiveInputTokens, settings: effectiveSettings, usageRepo: target.ws?.usageRepo, globalRegistry: this.deps.globalRegistry, subagentManager: target.ws?.subagentManager ?? this.deps.getSubagentManager?.(), swarmOrchestrator: input.mode === 'project' ? target.ws?.swarmOrchestrator : undefined }); let currentStep = 0;
        const toolCtx: ToolExecContext = { mode: input.mode, ...budgetHooks, askUser: createAskUserHook({ approvalBroker: this.approvalBroker, runId, nodeId: target.node?.id ?? target.scopeKey, workspaceId: effectiveWsId, mode: input.mode, conversationId: target.conversationId, emitStatus, signal: sig }), workspaceDir: execDirs.fsWorkingDir, memoryWorkspaceDir: execDirs.memoryWorkspaceDir, scratchDir, workspaceId: effectiveWsId, projectId: target.ws?.projectId, nodeId: target.node?.id, conversationId: target.conversationId, runId, turnId, checkpointId: ckptId, provider: execTarget.provider, modelId: execTarget.modelId, apiKeyId, memoryNodeIds: target.node?.memoryNodeIds, attachments: input.attachments, dlpFirewall: dlp, turnService: target.ws?.turnService, backgroundTaskManager: target.ws?.backgroundTaskManager ?? this.deps.getBackgroundTaskManager?.(), swarmOrchestrator: input.mode === 'project' ? target.ws?.swarmOrchestrator : undefined, swarmMailbox: input.mode === 'project' ? target.ws?.swarmMailbox : undefined, swarmArtifactStore: input.mode === 'project' ? target.ws?.swarmArtifactStore : undefined, provRepo: target.isTemporary ? undefined : target.ws?.provRepo, dagRepo: target.ws?.dagRepo, turnsRepo: target.ws?.turnsRepo, turnStore: target.turnStore, tasksRepo: target.ws?.tasksRepo, quickChatTasks: this.deps.globalRegistry.quickChats.tasks, eventBus: this.deps.eventBus, scanner, skillsManager: target.ws?.skillsManager ?? this.deps.skillsManager, mcpRegistry, eagerMcpToolMap: eager?.nameMap, fileLeaseGuard: this.fileLeaseGuard, fileFreshnessGuard, isSharedTree: input.mode === 'project' && !target.node?.isolatedWorkspacePath, getWorkspaceSettings: () => target.ws?.getWorkspaceSettings?.() ?? workspaceSettings, workspaceSettings, browserSafety: effectiveSettings?.browserSafety, sandboxMode: effectiveSettings?.sandboxMode, sandboxContainerImage: effectiveSettings?.sandboxContainerImage, emitStatus, authorizeTool, signal: sig, checkpointedShell: new Set<string>(), ...(coord.isStrictCoordinator ? { coordinatorEditGuard: createCoordinatorEditGuard() } : {}), workerDefaultModel: { provider: coord.workerDefaultProvider, modelId: coord.workerDefaultModelId, apiKeyId: coord.workerDefaultApiKeyId }, ...buildSubAgentToolHooks({ ws: input.mode === 'project' ? target.ws : null, subagentManager: target.ws?.subagentManager ?? this.deps.getSubagentManager?.(), fsWorkingDir: input.mode === 'quick_chat' ? quickChatDir : execDirs.fsWorkingDir, memoryWorkspaceDir: execDirs.memoryWorkspaceDir, parentTarget: { mode: input.mode, workspaceId: effectiveWsId, projectId: input.mode === 'project' ? target.ws?.projectId : undefined, nodeId: input.mode === 'project' ? target.node?.id : target.conversationId, provider: coord.workerDefaultProvider, modelId: coord.workerDefaultModelId, apiKeyId: coord.workerDefaultApiKeyId, isTemporary: target.isTemporary }, turnId, settings: effectiveSettings, sig, ckptId, workspaceSettings, authorizeTool, scanner, skillsManager: target.ws?.skillsManager ?? this.deps.skillsManager, mcpRegistry, eventBus: this.deps.eventBus, getBudgetCeiling: budgetHooks.getBudgetCeiling, emitProgress: (message, meta) => emit('status', { state: String(meta?.state || 'SUBAGENT_PROGRESS'), message, ...meta }), resolveAdapter: (p, k) => this.resolveAdapter(p, target.ws, k), executeTool: executeAgentTool }) };
        let stickyOrProvider = resolveInitialStickyUpstream(execTarget.provider, ledgerPrep); let usedSubagent = false, postSubagentText = '', hitStepLimit = false, consecutiveErrorSteps = 0, truncationResumes = 0, failureGateNudged = false, taskExitNudged = false; const MAX_TRUNCATION_RESUMES = 2; const receipts: SubAgentCompletionReceipt[] = []; const turnFailures: FailedApproachRecord[] = []; const loopDetector = new ToolLoopDetector({ onFailedApproach: (rec) => turnFailures.push(rec) });
        const effectiveMaxOutputTokens = resolveEffectiveMaxOutputTokens(settings?.maxOutputTokens, thinkingLevel); let workStep = 0; const maxIter = Math.max(maxSteps + 10, Math.ceil(maxSteps * 1.5));
        for (let iter = 0; iter < maxIter && workStep < maxSteps; iter++) { const step = workStep; currentStep = workStep + 1;
          if (sig.aborted) throw sig.reason ?? new Error('AbortError');
          drainSteersIntoMessages(this.runQueue, runId, messages, emit);
          injectMidTurnTaskEdits({ tracker: this.taskMutationTracker, scopeKey: target.scopeKey, messages, tasks: readTasks, emit });
          if (step > 0) { fullContent += ensureStepSeparator(fullContent, (t, p) => emit(t, p), 'assistant_delta'); fullReasoning += ensureStepSeparator(fullReasoning, (t, p) => emit(t, p), 'thought_delta'); }
          let stepText = '', stepReasoning = '', pendingThinking = '', stepFinishReason = ''; const tagFilter = createTurnStreamTagFilter(); const stepReasoningDetails: unknown[] = [];
          const calls: NormalizedToolCall[] = [];
          const thinkingBlocks: Array<{ type: 'thinking'; thinking: string; signature: string } | { type: 'redacted_thinking'; data: string }> = [];
          const maxTransientRetries = settings?.apiRetryEnabled === false ? 0 : Math.max(0, Math.min(10, Math.round(settings?.apiMaxRetries ?? 2)));
          for (let attempt = 0; attempt <= Math.max(1, maxTransientRetries); attempt++) {
            try {
              const stepCache = resolveStepCacheOptions({ provider: execTarget.provider, settings, stickyUpstreamProvider: stickyOrProvider });
              for await (const c of adapter.chatStream({ modelId: execTarget.modelId, role: execTarget.role, messages: buildStepWireMessages(messages, resolveStepWireOptions(discModel?.contextWindow)), tools: activeTools, temperature: settings?.defaultTemperature, maxOutputTokens: effectiveMaxOutputTokens, thinkingLevel, ...(settings?.nativeWebSearchEnabled && (execTarget.provider !== 'openrouter' || (discModel?.supportsTools !== false && !resolvedIsFreeTier && !/:free$/i.test(execTarget.modelId) && execTarget.modelId !== 'openrouter/free')) ? { nativeWebSearch: true } : {}), cacheKey: target.scopeKey, ...stepCache }, apiKeyId, sig)) {
                if (c.type === 'thought') {
                  const rawThought = c.text ?? c.reasoningContent; if (c.reasoningDetails?.length) stepReasoningDetails.push(...c.reasoningDetails);
                  if (rawThought) { const t = dlp.scrub(rawThought).sanitizedText; if (c.text) pendingThinking += c.text; stepReasoning += t; fullReasoning += t; emit('thought_delta', { text: t }); }
                  if (c.redactedData) thinkingBlocks.push({ type: 'redacted_thinking', data: c.redactedData });
                  else if (c.signature) {
                    const prev = thinkingBlocks.at(-1);
                    if (!c.text && !pendingThinking && prev?.type === 'thinking') prev.signature += c.signature;
                    else { thinkingBlocks.push({ type: 'thinking', thinking: pendingThinking, signature: c.signature }); pendingThinking = ''; }
                  }
                } else if (c.type === 'text' && c.text) {
                  const res = tagFilter.push(dlp.scrub(c.text).sanitizedText);
                  for (const ph of res.phases) emit('status', { state: 'PHASE_UPDATE', title: ph });
                  for (const th of res.thoughts) { stepReasoning += th; fullReasoning += th; emit('thought_delta', { text: th }); }
                  if (res.text) { stepText += res.text; if (usedSubagent) postSubagentText += res.text; emit('assistant_delta', { text: res.text }); }
                }
                else if (c.type === 'tool_call' && c.toolCall) calls.push(c.toolCall);
                else if (c.type === 'usage' && c.usage) {
                  addUsageSample(usageAcc, c.usage);
                  if (execTarget.provider === 'openrouter' && c.usage.upstreamProviderName && c.usage.upstreamProviderName !== 'OpenRouter') stickyOrProvider = c.usage.upstreamProviderName;
                  const stepPrompt = (c.usage.inputTokens ?? 0) + (c.usage.cachedReadTokens ?? 0) + (c.usage.cachedWriteTokens ?? 0);
                  const runUsage = computeTurnUsageSummary(usageAcc, { provider: execTarget.provider, apiKeyId: resolvedApiKeyId, isFreeTier: resolvedIsFreeTier, customCatalog: settings?.customPricingCatalog });
                  if (stepPrompt > 0 || runUsage.costUsd > 0 || runUsage.totalTokens > 0) emit('status', { state: 'CONTEXT_USAGE', promptTokens: stepPrompt, costUsd: runUsage.costUsd, totalTokens: runUsage.totalTokens, inputTokens: runUsage.promptTokens, outputTokens: runUsage.completionTokens, cachedReadTokens: usageAcc.cRead, cachedWriteTokens: usageAcc.cWrite, inputCostUsd: runUsage.inputCostUsd, outputCostUsd: runUsage.outputCostUsd });
                } else if (c.type === 'done' && c.finishReason) {
                  stepFinishReason = c.finishReason;
                }
              }
              const tail = tagFilter.flush();
              for (const ph of tail.phases) emit('status', { state: 'PHASE_UPDATE', title: ph });
              for (const th of tail.thoughts) { stepReasoning += th; fullReasoning += th; emit('thought_delta', { text: th }); }
              if (tail.text) { stepText += tail.text; if (usedSubagent) postSubagentText += tail.text; emit('assistant_delta', { text: tail.text }); }
              break;
            } catch (streamErr) {
              const rec = tryRecoverStreamError({ err: streamErr, attempt, hasOutput: Boolean(stepText || calls.length), maxTransientRetries, apiKeyId, provider: execTarget.provider, keysRepo, input, history, messages, activeTools, msgDeps, emit });
              if (!rec.retry) throw streamErr;
              if (rec.nextApiKeyId) { apiKeyId = rec.nextApiKeyId; resolvedApiKeyId = rec.nextApiKeyId; }
              if (rec.delayMs) await new Promise<void>((r, rej) => { const t = setTimeout(r, rec.delayMs); sig.addEventListener('abort', () => { clearTimeout(t); rej(sig.reason ?? new Error('AbortError')); }, { once: true }); });
              activeTools = rec.activeTools; stepReasoning = ''; pendingThinking = ''; thinkingBlocks.length = 0; stepReasoningDetails.length = 0;
            }
          }
          if (calls.length === 0) {
            if (stepText) fullContent += stepText;
            const isLengthTruncated = /^(length|max_tokens)$/i.test(stepFinishReason) || (!stepText.trim() && stepReasoning.length > 0);
            if (isLengthTruncated && truncationResumes < MAX_TRUNCATION_RESUMES && step < maxSteps - 1) {
              truncationResumes += 1;
              emit('status', { state: 'OUTPUT_TRUNCATED_RESUME', attempt: truncationResumes, finishReason: stepFinishReason || 'empty_after_reasoning', message: `Response hit output token limit mid-thought; auto-resuming (${truncationResumes}/${MAX_TRUNCATION_RESUMES})...` });
              if (stepText || thinkingBlocks.length || stepReasoning || stepReasoningDetails.length) {
                messages.push({ role: 'assistant', content: stepText || '', ...(thinkingBlocks.length ? { thinkingBlocks } : {}), ...(stepReasoning ? { reasoningContent: stepReasoning } : {}), ...(stepReasoningDetails.length ? { reasoningDetails: stepReasoningDetails } : {}) });
              }
              messages.push({ role: 'user', content: '<system_reminder>[OUTPUT TRUNCATED]: Your previous step hit the output token limit before emitting a tool call or final response. Keep reasoning brief and immediately emit the next tool call or final response.</system_reminder>' });
              continue;
            }
            if (isLengthTruncated && !fullContent.trim()) {
              const note = '[Stopped: model exhausted Max Output Tokens during reasoning before emitting a response. Raise Max Output Tokens or lower Thinking level, then reply "continue".]';
              fullContent += note;
              emit('assistant_delta', { text: note });
            }
            const fg = evaluatePrematureFailure({ stepText, loopDetector, remainingSteps: maxSteps - step - 1, alreadyNudged: failureGateNudged }); if (fg.shouldNudge && fg.nudgeMessage) { failureGateNudged = true; messages.push({ role: 'assistant', content: stepText }, { role: 'user', content: fg.nudgeMessage }); continue; }
            if (!taskExitNudged && workStep < maxSteps - 1) { const tn = buildPreExitTaskUpdateNudge(readTasks()); if (tn) { taskExitNudged = true; messages.push({ role: 'assistant', content: stepText }, { role: 'user', content: tn }); continue; } }
            if (maybeInjectMidTurnSteers({ runQueue: this.runQueue, runId, step, maxSteps, stepText, messages, emit })) continue;
            break;
          }
          else { if (stepText.trim()) emit('status', { state: 'STEP_NARRATION', text: stepText.trim() }); if (!isBookkeepingOnlyStep(calls) && workStep === maxSteps - 1) hitStepLimit = true; }
          messages.push({ role: 'assistant', content: stepText || '', toolCalls: calls, ...(thinkingBlocks.length ? { thinkingBlocks } : {}), ...(stepReasoning ? { reasoningContent: stepReasoning } : {}), ...(stepReasoningDetails.length ? { reasoningDetails: stepReasoningDetails } : {}) });
          const preToolMsgCount = messages.length;
          if (await executeTurnToolCalls({ calls, toolCtx, target, messages, receipts, dlp, sig, emit, loopDetector })) { usedSubagent = true; postSubagentText = ''; }
          const esc = loopDetector.consumePendingEscalation();
          if (esc?.level === 'block_report' && esc.blockReport) { fullContent += ensureStepSeparator(fullContent, (t, p) => emit(t, p), 'assistant_delta') + esc.blockReport; emit('assistant_delta', { text: esc.blockReport }); break; }
          if ((esc?.level === 'nudge' || esc?.level === 'reflect') && esc.message) appendReminderToLastToolMessage(messages, formatSystemReminder([esc.message]));
          const stepToolMsgs = messages.slice(preToolMsgCount).filter((m) => m.role === 'tool');
          const allFailed = stepToolMsgs.length > 0 && stepToolMsgs.every((m) => /^Error(?:\s*\[|:)/i.test(m.content) || /"ok"\s*:\s*false/.test(m.content));
          consecutiveErrorSteps = allFailed ? consecutiveErrorSteps + 1 : 0;
          const plannerEscalated = false;
          reminderTracker.applyAfterToolStep({ step, maxSteps, calls, stepToolMsgs, messages, consecutiveErrorSteps, plannerEscalated, activeTasks: readTasks(), emit }); if (!isBookkeepingOnlyStep(calls)) workStep += 1;
        }
        fullContent += await runTurnPostLoopWrapUp({ hitStepLimit, usedSubagent, postSubagentText, pausedGate, fullContent, maxSteps, adapter, apiKeyId, target: execTarget, messages, receipts, sig, dlp, emit, usageAcc });
        persistShadowLedgerAfterTurn({ prepared: ledgerPrep, transcript: target.turnStore.getTranscript(), provider: execTarget.provider, modelId: execTarget.modelId, apiKeyId: resolvedApiKeyId, ...(stickyOrProvider ? { stickyUpstreamProvider: stickyOrProvider } : {}), ...(nextFrozenEpoch !== undefined ? { frozenEpoch: nextFrozenEpoch } : {}), isStrictCoordinator: coord.isStrictCoordinator, failedApproaches: turnFailures, activeTasks: readTasks() });
      } else {
        const fb = await runFallbackTurnStream({ mode: input.mode, provider: execTarget.provider, modelId: execTarget.modelId, prompt: input.prompt.trim(), reason: fallbackReason ?? 'no active vault key', targetTitle: target.title, isTemporary: target.isTemporary, attachments: input.attachments, skills: input.skillNames, mcpServerIds: input.mcpServerIds, mcpRegistry, signal: sig }, (t, p, tn) => { const clean = scrubObj(dlp, p); if (t === 'thought_delta' && typeof clean.text === 'string') fullReasoning += clean.text; else if (t === 'assistant_delta' && typeof clean.text === 'string') fullContent += clean.text; emit(t, clean, tn); });
        usageAcc.inTok = fb.inputTokens; usageAcc.outTok = fb.outputTokens; warningCode = fb.warningCode; fullContent ||= dlp.scrub(fb.content).sanitizedText; fullReasoning ||= dlp.scrub(fb.reasoningText).sanitizedText;
      }
      reconcileNow();
      finalizeTurnSuccess({ mode: input.mode, turnId, ckptId, target: execTarget, nodeModel: { provider: target.provider, modelId: target.modelId }, usageAcc, resolvedApiKeyId, resolvedIsFreeTier, warningCode, pausedGate, fullContent, fullReasoning, t0, customCatalog: settings?.customPricingCatalog, globalRegistry: this.deps.globalRegistry, eventBus: this.deps.eventBus, emit });
      succeeded = true;
    } catch (err) { turnErrorMsg = err instanceof Error ? err.message : String(err); reconcileNow(); finalizeTurnFailure({ err, sig, mode: input.mode, turnId, target: execTarget, usageAcc, resolvedApiKeyId, resolvedIsFreeTier, fullContent, fullReasoning, t0, dlp, globalRegistry: this.deps.globalRegistry, eventBus: this.deps.eventBus, emit }); }
    finally { reconcileNow(); this.taskMutationTracker.clearScope(target.scopeKey); flushStream(); this.approvalBroker.rejectForRun(runId); this.fileLeaseGuard.releaseRun(runId); const unconsumedSteers = this.runQueue.drainSteers(runId); if (unconsumedSteers.length > 0 && !sig.aborted) { this.runQueue.unshift(target.scopeKey, { ...input, prompt: unconsumedSteers.join('\n\n'), concurrencyMode: 'queue' }); } ch.done = true; ch.subscribers.clear(); if (this.activeRunByScope.get(target.scopeKey) === runId) this.activeRunByScope.delete(target.scopeKey); try { publishTurnBus(succeeded ? 'turn.completed' : 'turn.failed'); } catch (busErr) { console.error('[AgentTurnRunner] eventBus publish error:', busErr); } ch.resolveDone(); ch.cleanupTimer = setTimeout(() => this.runs.delete(runId), 300_000); ch.cleanupTimer.unref(); const next = this.runQueue.shiftNext(target.scopeKey); if (next) void this.startTurn(next).catch((qErr) => { console.error('[AgentTurnRunner] queued turn start failed:', qErr); }); }
  }
}
